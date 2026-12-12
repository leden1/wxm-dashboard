import { AVG_METRICS } from './metricColumns';
import { offsetMinutesAt, type StationTime } from './timeZone';

export type Range = 'day' | 'week' | 'month' | 'year';

export const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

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
  return hm;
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

function finalize(acc: Acc, ts: number, label: string, widthMs: number): SeriesBucket {
  const point: SeriesBucket = { ts, label, n: acc.n || null };
  for (const m of AVG_METRICS) {
    const s = acc.sums.get(m);
    point[m] = s && s.count > 0 ? round3(s.sum / s.count) : null;
  }
  // Prefer the stored per-row mm; otherwise integrate the mean rate over the
  // bucket (same fallback as the old SQL).
  point.precip_mm = acc.precipMmAny
    ? round3(acc.precipMm ?? 0)
    : acc.precipRateN > 0
      ? round3((acc.precipRateSum / acc.precipRateN) * (widthMs / HOUR_MS))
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
 */
export function aggregateRollups(
  rows: RollupRow[],
  station: StationTime,
  bucket: 'hour' | 'day',
  range: Range,
): SeriesBucket[] {
  const width = bucket === 'hour' ? HOUR_MS : DAY_MS;
  const groups = new Map<string, Acc>();
  for (const row of rows) {
    const hourMs = parseUtc(row.hour);
    if (hourMs === null) continue;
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
    const mm = num(row.precip_mm_sum);
    if (mm !== null) {
      acc.precipMmAny = true;
      acc.precipMm = (acc.precipMm ?? 0) + mm;
    }
    const rateSum = num(row.precip_rate_sum);
    const rateN = num(row.precip_rate_n);
    if (rateSum !== null && rateN !== null) addPrecipRate(acc, rateSum, rateN);
    bumpRateMax(acc, num(row.precip_rate_max));
    const accumMax = num(row.precip_accum_max);
    if (accumMax !== null) addPrecipAccum(acc, accumMax);
  }
  return [...groups.values()]
    .sort((a, b) => a.firstTs - b.firstTs)
    .map((acc) => {
      // Place daily points at local midnight even when the first stored hour is
      // later (the sparse-history case); the offset is the one in effect then.
      const offset = offsetMinutesAt(station, acc.firstTs);
      const ts = acc.localStart - offset * MINUTE_MS;
      return finalize(acc, ts, wallLabel(acc.localStart, width / MINUTE_MS, range), width);
    });
}

/**
 * Aggregate raw 1-minute rows into local buckets (used for the 5-minute `day`
 * range). Each row is placed with the offset at its own instant, so a DST
 * transition inside the window is handled exactly.
 */
export function aggregateRaw(
  rows: RawSeriesRow[],
  station: StationTime,
  bucketMinutes: number,
  range: Range,
): SeriesBucket[] {
  const width = bucketMinutes * MINUTE_MS;
  const groups = new Map<string, Acc>();
  for (const row of rows) {
    const ts = typeof row.ts === 'string' ? row.ts : '';
    const tsMs = parseUtc(ts);
    if (tsMs === null) continue;
    const offset = offsetMinutesAt(station, tsMs);
    const localMs = tsMs + offset * MINUTE_MS;
    const localBucket = Math.floor(localMs / width) * width;
    const bucketTs = localBucket - offset * MINUTE_MS;
    const key = String(bucketTs);
    let acc = groups.get(key);
    if (!acc) {
      acc = newAcc(bucketTs, localBucket);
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
    const mm = num(row.precip_mm);
    if (mm !== null) {
      acc.precipMmAny = true;
      acc.precipMm = (acc.precipMm ?? 0) + mm;
    }
    const rate = num(row.precip_rate);
    if (rate !== null) {
      addPrecipRate(acc, rate, 1);
      bumpRateMax(acc, rate);
    }
    const accum = num(row.precip_accum);
    if (accum !== null) addPrecipAccum(acc, accum);
  }
  return [...groups.values()]
    .sort((a, b) => a.firstTs - b.firstTs)
    .map((acc) => {
      const offset = offsetMinutesAt(station, acc.firstTs);
      const ts = acc.localStart - offset * MINUTE_MS;
      return finalize(acc, ts, wallLabel(acc.localStart, bucketMinutes, range), width);
    });
}
