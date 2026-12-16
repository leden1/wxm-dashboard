import { AVG_METRICS } from './metricColumns';
import { offsetMinutesAt, type StationTime } from './timeZone';

export type Range = 'day' | 'week' | 'month' | 'year';

export const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/**
 * Maximum gap between accumulator readings that is still treated as a
 * continuous interval. The current-day feed only reports accumulation once an
 * hour, while archived days report it every minute; 65 minutes covers both
 * without treating a real outage as measurement.
 */
const COARSE_GAP_MS = 65 * MINUTE_MS;

export interface SeriesBucket {
  /** True UTC instant of the bucket start (used by the time axis). */
  ts: number;
  label: string;
  n: number | null;
  [metric: string]: number | string | null;
}

/** One `hourly_rollups` row; numeric columns are SUM/COUNT aggregates. */
export interface RollupRow {
  hour: string;
  n: number | null;
  [column: string]: number | string | null;
}

/** One raw observation row (only `ts` is guaranteed). */
export interface RawSeriesRow {
  ts: string;
  [column: string]: unknown;
}

/** Accumulator reading used as the baseline for the first in-window delta. */
export interface AccumSample {
  tsMs: number;
  accum: number;
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v !== '') {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/** Parses a stored `YYYY-MM-DD HH:MM:SS` (UTC) timestamp. */
function parseUtc(ts: string): number | null {
  const ms = Date.parse(`${ts.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms : null;
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * Formats wall-clock time encoded as UTC (`localMs`), so the label does not
 * depend on the Worker's own timezone.
 */
export function wallLabel(localMs: number, bucketMinutes: number, range: Range): string {
  const d = new Date(localMs);
  const md = `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const hm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  if (bucketMinutes >= 1440) return md;
  if (range === 'week') return `${pad(d.getUTCDate())} ${hm}`;
  if (bucketMinutes >= 60) return `${md} ${hm}`;
  // The day window crosses midnight, so an unqualified HH:MM would appear twice.
  return d.getUTCHours() === 0 ? `${md} ${hm}` : hm;
}

interface Acc {
  firstTs: number;
  /** Station wall-clock bucket start, encoded as UTC ms. */
  localStart: number;
  n: number;
  sums: Map<string, { sum: number; count: number }>;
  windSin: number;
  windCos: number;
  windAny: boolean;
  precipMm: number | null;
  precipMmAny: boolean;
  precipMmMissing: boolean;
  precipRateSum: number;
  precipRateN: number;
  precipRateMax: number | null;
  precipAccumMax: number | null;
}

function newAcc(firstTs: number, localStart: number): Acc {
  return {
    firstTs,
    localStart,
    n: 0,
    sums: new Map(),
    windSin: 0,
    windCos: 0,
    windAny: false,
    precipMm: null,
    precipMmAny: false,
    precipMmMissing: false,
    precipRateSum: 0,
    precipRateN: 0,
    precipRateMax: null,
    precipAccumMax: null,
  };
}

function addValue(acc: Acc, metric: string, sum: number, count: number): void {
  if (count <= 0) return;
  const current = acc.sums.get(metric);
  if (current) {
    current.sum += sum;
    current.count += count;
  } else {
    acc.sums.set(metric, { sum, count });
  }
}

function addWind(acc: Acc, sin: number, cos: number): void {
  acc.windAny = true;
  acc.windSin += sin;
  acc.windCos += cos;
}

function addPrecipRate(acc: Acc, rateSum: number, n: number): void {
  acc.precipRateSum += rateSum;
  acc.precipRateN += n;
}

function bumpRateMax(acc: Acc, rate: number | null): void {
  if (rate === null) return;
  acc.precipRateMax = acc.precipRateMax === null ? rate : Math.max(acc.precipRateMax, rate);
}

function addPrecipAccum(acc: Acc, accum: number): void {
  acc.precipAccumMax = acc.precipAccumMax === null ? accum : Math.max(acc.precipAccumMax, accum);
}

function finalize(acc: Acc, ts: number, label: string): SeriesBucket {
  const point: SeriesBucket = { ts, label, n: acc.n || null };
  for (const m of AVG_METRICS) {
    const s = acc.sums.get(m);
    point[m] = s && s.count > 0 ? round3(s.sum / s.count) : null;
  }
  // Rainfall comes only from the monotonic `precip_accum` counter. Never infer
  // an amount from an instantaneous rate: a single mm/h sample is not proof that
  // the same rate lasted for the whole bucket. An unknown interval is reported
  // as null so the chart shows a gap instead of inventing dry weather.
  point.precip_mm = acc.precipMmMissing
    ? null
    : acc.precipMmAny
      ? round3(acc.precipMm ?? 0)
      : null;
  point.precip_rate = acc.precipRateMax;
  point.precip_accum = acc.precipAccumMax;
  point.wind_dir = acc.windAny
    ? round1(((Math.atan2(acc.windSin, acc.windCos) * 180) / Math.PI + 360) % 360)
    : null;
  return point;
}

/**
 * Combine UTC-hour rollups into local hourly or daily buckets.
 *
 * Rollups are timezone-agnostic (UTC hours), so each hour is placed using the
 * station offset *at that instant*. That makes daily totals follow local
 * midnight across DST. Hourly buckets keep the offset in the key so the two
 * wall-clock occurrences of a fall-back hour stay separate.
 *
 * Callers must only use this for zones whose offsets are whole hours; otherwise
 * a UTC hour can straddle local midnight and cannot be split after aggregation.
 *
 * `prev` is the last rollup *before* the requested window. It is only used as the
 * baseline for the first accumulator delta, so the first in-window hour still
 * gets an exact rainfall amount.
 */
export function aggregateRollups(
  rows: RollupRow[],
  station: StationTime,
  bucket: 'hour' | 'day',
  range: Range,
  prev?: RollupRow | null,
): SeriesBucket[] {
  const width = bucket === 'hour' ? HOUR_MS : DAY_MS;
  const groups = new Map<string, Acc>();
  const ordered = rows
    .map((row) => ({ row, hourMs: parseUtc(row.hour) }))
    .filter((x): x is { row: RollupRow; hourMs: number } => x.hourMs !== null)
    .sort((a, b) => a.hourMs - b.hourMs);

  // Rainfall is the increase of the station's monotonic accumulator. `prev`
  // seeds the delta for the first row; without it that first interval is simply
  // unknown rather than assumed dry.
  let prevAccum = prev ? num(prev.precip_accum_max) : null;
  let prevHour = prev ? parseUtc(prev.hour) : null;

  for (const { row, hourMs } of ordered) {
    const offset = offsetMinutesAt(station, hourMs);
    const localMs = hourMs + offset * MINUTE_MS;
    const localBucket = Math.floor(localMs / width) * width;
    const key = bucket === 'hour' ? `${localBucket}|${offset}` : String(localBucket);
    let acc = groups.get(key);
    if (!acc) {
      acc = newAcc(hourMs, localBucket);
      groups.set(key, acc);
    }
    acc.n += num(row.n) ?? 0;
    if (hourMs < acc.firstTs) acc.firstTs = hourMs;
    for (const m of AVG_METRICS) {
      const sum = num(row[`${m}_sum`]);
      const count = num(row[`${m}_n`]);
      if (sum !== null && count !== null) addValue(acc, m, sum, count);
    }
    const windSin = num(row.wind_sin_sum);
    const windCos = num(row.wind_cos_sum);
    if (windSin !== null && windCos !== null) addWind(acc, windSin, windCos);
    const rateSum = num(row.precip_rate_sum);
    const rateN = num(row.precip_rate_n);
    if (rateSum !== null && rateN !== null) addPrecipRate(acc, rateSum, rateN);
    bumpRateMax(acc, num(row.precip_rate_max));
    const accumMax = num(row.precip_accum_max);
    if (accumMax !== null) addPrecipAccum(acc, accumMax);

    let rain: number | null = null;
    if (accumMax !== null) {
      if (prevAccum !== null && prevHour !== null) {
        const gap = hourMs - prevHour;
        if (gap > 0 && gap <= HOUR_MS * 1.5 && accumMax >= prevAccum) {
          rain = accumMax - prevAccum;
        } else {
          // A hole in the accumulator or a counter reset makes this interval's
          // rainfall unknown: show a gap instead of inventing an amount.
          acc.precipMmMissing = true;
        }
      }
      prevAccum = accumMax;
      prevHour = hourMs;
    } else {
      acc.precipMmMissing = true;
    }
    if (rain !== null) {
      acc.precipMmAny = true;
      acc.precipMm = (acc.precipMm ?? 0) + rain;
    }
  }
  return [...groups.values()]
    .sort((a, b) => a.firstTs - b.firstTs)
    .map((acc) => {
      // Place daily points at local midnight even when the first stored hour is
      // later (the sparse-history case); the offset is the one in effect then.
      const offset = offsetMinutesAt(station, acc.firstTs);
      const ts = acc.localStart - offset * MINUTE_MS;
      return finalize(acc, ts, wallLabel(acc.localStart, width / MINUTE_MS, range));
    });
}

/**
 * Aggregate raw rows into local buckets (used for the station-local `day` range,
 * midnight to now).
 * Each row is placed with the offset at its own instant, so a DST transition
 * inside the window is handled exactly.
 *
 * Rain is the increase between consecutive accumulator readings. Archived days
 * provide one reading per minute, but the current day reports it only hourly;
 * each delta is attributed to the bucket containing the later reading, and the
 * buckets in between are marked as covered (zero, not missing). A gap longer
 * than `COARSE_GAP_MS` is reported as missing so the chart breaks the line.
 */
export function aggregateRaw(
  rows: RawSeriesRow[],
  station: StationTime,
  bucketMinutes: number,
  range: Range,
  prev?: AccumSample | null,
): SeriesBucket[] {
  const width = bucketMinutes * MINUTE_MS;
  const groups = new Map<string, Acc>();
  const ordered = rows
    .map((row) => ({ row, tsMs: parseUtc(typeof row.ts === 'string' ? row.ts : '') }))
    .filter((x): x is { row: RawSeriesRow; tsMs: number } => x.tsMs !== null)
    .sort((a, b) => a.tsMs - b.tsMs);

  const bucketFor = (tsMs: number): { key: string; bucketTs: number; localStart: number } => {
    const offset = offsetMinutesAt(station, tsMs);
    const localMs = tsMs + offset * MINUTE_MS;
    const localBucket = Math.floor(localMs / width) * width;
    return { key: String(localBucket - offset * MINUTE_MS), bucketTs: localBucket - offset * MINUTE_MS, localStart: localBucket };
  };

  for (const { row, tsMs } of ordered) {
    const { key, bucketTs, localStart } = bucketFor(tsMs);
    let acc = groups.get(key);
    if (!acc) {
      acc = newAcc(bucketTs, localStart);
      groups.set(key, acc);
    }
    acc.n += 1;
    for (const m of AVG_METRICS) {
      const v = num(row[m]);
      if (v !== null) addValue(acc, m, v, 1);
    }
    const windDir = num(row.wind_dir);
    if (windDir !== null) {
      const rad = (windDir * Math.PI) / 180;
      addWind(acc, Math.sin(rad), Math.cos(rad));
    }
    const rate = num(row.precip_rate);
    if (rate !== null) {
      addPrecipRate(acc, rate, 1);
      bumpRateMax(acc, rate);
    }
    const accum = num(row.precip_accum);
    if (accum !== null) addPrecipAccum(acc, accum);
  }

  const orderedBuckets = [...groups.entries()].sort((a, b) => a[1].firstTs - b[1].firstTs);
  const indexByKey = new Map(orderedBuckets.map(([key], i) => [key, i]));
  const rainByBucket = new Map<number, number>();
  const covered = new Set<number>();
  const gaps = new Set<number>();

  let prevSample = prev ?? null;
  for (const { row, tsMs } of ordered) {
    const accum = num(row.precip_accum);
    if (accum === null) continue;
    if (prevSample !== null) {
      const endIdx = indexByKey.get(bucketFor(tsMs).key);
      if (endIdx !== undefined) {
        const startKey = bucketFor(prevSample.tsMs).key;
        const startIdx = indexByKey.get(startKey) ?? -1;
        const gapMs = tsMs - prevSample.tsMs;
        const from = Math.max(0, startIdx + 1);
        if (gapMs > 0 && gapMs <= COARSE_GAP_MS && accum >= prevSample.accum) {
          rainByBucket.set(endIdx, (rainByBucket.get(endIdx) ?? 0) + (accum - prevSample.accum));
          for (let i = from; i < endIdx; i++) covered.add(i);
        } else {
          for (let i = from; i <= endIdx; i++) gaps.add(i);
        }
      }
    }
    prevSample = { tsMs, accum };
  }

  return orderedBuckets.map(([, acc], i) => {
    const offset = offsetMinutesAt(station, acc.firstTs);
    const ts = acc.localStart - offset * MINUTE_MS;
    const point = finalize(acc, ts, wallLabel(acc.localStart, bucketMinutes, range));
    if (gaps.has(i)) point.precip_mm = null;
    else if (rainByBucket.has(i)) point.precip_mm = round3(rainByBucket.get(i) ?? 0);
    else if (covered.has(i)) point.precip_mm = 0;
    else point.precip_mm = null;
    return point;
  });
}
