import { deriveCloudCover, sampleSkyWindow, stationPos } from './solar';
import { AVG_METRICS } from './metricColumns';
import {
  aggregateRaw,
  aggregateRollups,
  type AccumSample,
  type Range,
  type RawSeriesRow,
  type RollupRow,
  type SeriesBucket,
} from './series';
import { offsetMinutesAt, resolveStationTime, startOfLocalDayUtc, type StationTime } from './timeZone';
import type { Env, ObsRow } from './types';

export type { Range };

type Bucket = '5min' | 'hour' | 'day';

// WeatherXM Pro serves 1-minute observations, so every range must aggregate:
// returning raw rows for `day` would send ~2900 points and, with a LIMIT, would
// silently truncate the window it claims to cover.
const RANGES: Record<Range, { days: number; bucket: Bucket; bucketMinutes: number }> = {
  // Hourly buckets match the coarsest source cadence and still give 24 points
  // for a full day. "Today" starts at station-local midnight, not 24 hours ago;
  // once the current day is archived at 1-minute resolution it is still
  // averaged into the same hourly buckets.
  day: { days: 1, bucket: 'hour', bucketMinutes: 60 },
  week: { days: 7, bucket: 'hour', bucketMinutes: 60 },
  month: { days: 31, bucket: 'hour', bucketMinutes: 60 },
  year: { days: 366, bucket: 'day', bucketMinutes: 1440 },
};

export function isRange(value: string | null): value is Range {
  return value === 'day' || value === 'week' || value === 'month' || value === 'year';
}

async function getFixedOffset(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'tz_offset'").first<{
    value: string;
  }>();
  const raw = row?.value ?? env.WXM_TZ_OFFSET ?? '0';
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : 0;
}

async function getStationTime(env: Env): Promise<StationTime> {
  return resolveStationTime(env, await getFixedOffset(env));
}

function tzMod(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  return `${sign}${Math.abs(offsetMinutes)} minutes`;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Stored `observations.ts` timestamps are UTC `YYYY-MM-DD HH:MM:SS`. */
function sqlUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

export interface SeriesPoint extends SeriesBucket {
  [metric: string]: number | string | null;
}

export interface SeriesResult {
  range: Range;
  bucketMinutes: number;
  /** True UTC instant at which the requested window starts. */
  periodStart: number;
  /** Offset (minutes) currently in effect; the fallback when `timeZone` is null. */
  tzOffset: number;
  /** IANA zone, so the client can render local time across DST. */
  timeZone: string | null;
  points: SeriesPoint[];
}

/**
 * The Pro API does not currently report cloud cover, so `cloud_cover` above is
 * usually null in every bucket. `cloud_cover_derived` is what the UI plots: the
 * bucket's measured mean solar irradiance compared with the clear-sky mean for
 * the *same* window, so the comparison stays honest for 5-minute, hourly and
 * daily buckets alike. A real measurement, if the API ever sends one, always
 * wins over the model.
 */
function withDerivedCloud(
  points: SeriesPoint[],
  cfg: { bucketMinutes: number },
  env: Env,
): void {
  const pos = stationPos(env.WXM_STATION_LAT, env.WXM_STATION_LON);
  for (const p of points) {
    const measured = num(p.cloud_cover);
    if (measured !== null) {
      p.cloud_cover_derived = measured;
      continue;
    }
    if (!pos) {
      p.cloud_cover_derived = null;
      continue;
    }
    p.cloud_cover_derived = deriveCloudCover(
      num(p.solar_irradiance),
      sampleSkyWindow(p.ts, cfg.bucketMinutes, pos),
    );
  }
}

// ---------------------------------------------------------------------------
// Raw SQL fallback
//
// Used for zones whose UTC offset is not a whole number of hours (a UTC-hour
// rollup can straddle local midnight there) and while the rollup table is empty
// or missing. Buckets use one fixed offset, which is the pre-rollup behaviour.
// ---------------------------------------------------------------------------

type RawSqlRow = Record<string, number | string | null>;

function bucketExpr(bucket: Bucket, mod: string): string {
  const local = `datetime(ts, '${mod}')`;
  if (bucket === '5min') {
    return `(strftime('%Y-%m-%dT%H:', ${local}) || printf('%02d', (CAST(strftime('%M', ${local}) AS INTEGER) / 5) * 5) || ':00')`;
  }
  if (bucket === 'hour') return `strftime('%Y-%m-%dT%H:00:00', ${local})`;
  return `strftime('%Y-%m-%dT00:00:00', ${local})`;
}

function labelFor(bucket: string, cfg: { bucket: Bucket }, range: Range): string {
  const hm = bucket.slice(11, 16);
  if (cfg.bucket === '5min') return hm;
  if (cfg.bucket === 'hour') {
    return range === 'week' ? `${bucket.slice(8, 10)} ${hm}` : `${bucket.slice(5, 10)} ${hm}`;
  }
  return `${bucket.slice(5, 7)}-${bucket.slice(8, 10)}`;
}

const AVG_METRICS_SELECT = AVG_METRICS.map((m) => `ROUND(AVG(${m}), 3) AS ${m}`).join(', ');

async function rawSeriesSql(
  env: Env,
  cfg: { bucket: Bucket },
  mod: string,
  sinceMs: number,
): Promise<RawSqlRow[]> {
  // Only the averaged values are plotted. MIN/MAX used to be computed for every
  // metric but nothing consumed them, so they are gone.
  const sql = `
    SELECT ${bucketExpr(cfg.bucket, mod)} AS bucket,
      ${AVG_METRICS_SELECT},
      -- Rainfall amount is the rise of the station accumulator inside the
      -- bucket. This raw SQL path is only a fallback (non-whole-hour zones or an
      -- unseeded rollup table); the primary paths use exact row/rollup deltas.
      ROUND(MAX(precip_accum) - MIN(precip_accum), 3) AS precip_mm,
      ROUND(MAX(precip_rate), 3) AS precip_rate,
      ROUND(MAX(precip_accum), 3) AS precip_accum,
      ROUND(((degrees(atan2(AVG(sin(radians(wind_dir))), AVG(cos(radians(wind_dir)))))) + 360) % 360, 1) AS wind_dir,
      COUNT(*) AS n
    FROM observations
    WHERE ts >= ?
    GROUP BY bucket
    ORDER BY bucket ASC
    LIMIT 4000`;
  const { results } = await env.DB.prepare(sql).bind(sqlUtc(sinceMs)).all<RawSqlRow>();
  return results ?? [];
}

function seriesFromSqlRows(
  rows: RawSqlRow[],
  cfg: { bucket: Bucket },
  range: Range,
  tzOffset: number,
): SeriesPoint[] {
  return rows
    .filter((r) => typeof r.bucket === 'string')
    .map((r) => {
      const bucket = r.bucket as string;
      const point: SeriesPoint = {
        ts: Date.parse(`${bucket}Z`) - tzOffset * 60_000,
        label: labelFor(bucket, cfg, range),
        n: num(r.n),
      };
      for (const m of AVG_METRICS) {
        point[m] = num(r[m]);
      }
      point.precip_mm = num(r.precip_mm);
      point.precip_rate = num(r.precip_rate);
      point.precip_accum = num(r.precip_accum);
      point.wind_dir = num(r.wind_dir);
      return point;
    });
}

async function fetchRollups(env: Env, days: number): Promise<RollupRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM hourly_rollups WHERE hour >= datetime('now', ?) ORDER BY hour ASC LIMIT 9000`,
  )
    .bind(`-${days} days`)
    .all<RollupRow>();
  return results ?? [];
}

/**
 * The last rollup before the requested window. Its accumulator value is the
 * baseline for the first in-window hour, so rainfall at the window edge is not
 * lost (and not mistaken for a gap).
 */
async function fetchRollupBaseline(env: Env, days: number): Promise<RollupRow | null> {
  return (
    (await env.DB.prepare(
      `SELECT * FROM hourly_rollups WHERE hour < datetime('now', ?) ORDER BY hour DESC LIMIT 1`,
    )
      .bind(`-${days} days`)
      .first<RollupRow>()) ?? null
  );
}

async function fetchRawObservations(env: Env, sinceMs: number): Promise<RawSeriesRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM observations WHERE ts >= ? ORDER BY ts ASC`,
  )
    .bind(sqlUtc(sinceMs))
    .all<RawSeriesRow>();
  return results ?? [];
}

/** Last accumulator reading before the window, used to seed the first delta. */
async function fetchRawBaseline(env: Env, sinceMs: number): Promise<AccumSample | null> {
  const row = await env.DB.prepare(
    `SELECT ts, precip_accum FROM observations WHERE ts < ? AND precip_accum IS NOT NULL ORDER BY ts DESC LIMIT 1`,
  )
    .bind(sqlUtc(sinceMs))
    .first<{ ts: string; precip_accum: number }>();
  if (!row) return null;
  const tsMs = Date.parse(`${row.ts.replace(' ', 'T')}Z`);
  return Number.isFinite(tsMs) ? { tsMs, accum: row.precip_accum } : null;
}

/**
 * Whole-hour offsets let the hour rollups be regrouped into local buckets
 * exactly. Non-whole-hour zones use the raw SQL path.
 */
function hasWholeHourOffsets(station: StationTime, days: number): boolean {
  const now = Date.now();
  return (
    offsetMinutesAt(station, now) % 60 === 0 &&
    offsetMinutesAt(station, now - days * 86_400_000) % 60 === 0
  );
}

export async function getSeries(env: Env, range: Range): Promise<SeriesResult> {
  const station = await getStationTime(env);
  const cfg = RANGES[range];
  const nowMs = Date.now();
  const tzOffset = offsetMinutesAt(station, nowMs);
  // "Today" is the current station-local calendar day, midnight to now; the
  // other ranges are trailing windows ending now.
  const periodStart =
    range === 'day' ? startOfLocalDayUtc(station, nowMs) : nowMs - cfg.days * 86_400_000;
  let points: SeriesPoint[] = [];

  if (range === 'day') {
    // Aggregate the raw rows in JS with each row's own offset (DST-exact). The
    // baseline row just before local midnight makes the first accumulator delta
    // exact. Raw rows also let the day window work for any timezone.
    const [rows, baseline] = await Promise.all([
      fetchRawObservations(env, periodStart),
      fetchRawBaseline(env, periodStart),
    ]);
    points = aggregateRaw(rows, station, cfg.bucketMinutes, range, baseline);
  } else if (hasWholeHourOffsets(station, cfg.days)) {
    try {
      const rows = await fetchRollups(env, cfg.days);
      if (rows.length > 0) {
        const baseline = await fetchRollupBaseline(env, cfg.days);
        points = aggregateRollups(rows, station, cfg.bucket as 'hour' | 'day', range, baseline);
      }
    } catch (e) {
      // Missing rollup table (schema not applied yet): fall through to raw.
      console.warn(`rollup query failed for range=${range}; using raw observations`, e);
    }
  }

  if (points.length === 0 && range === 'year') {
    // Year normally comes from hourly_rollups. If that table is missing or
    // unseeded, the raw fallback would scan a year of 1-minute rows (~500k) per
    // cache miss, which can exhaust the free-plan daily row budget by itself.
    // Return an empty chart (the UI shows a gap) and let the cron seed rollups.
    console.warn('hourly_rollups is empty for range=year; skipping the raw SQL fallback');
  } else if (points.length === 0) {
    const rows = await rawSeriesSql(env, cfg, tzMod(station.fixedOffset), periodStart);
    points = seriesFromSqlRows(rows, cfg, range, station.fixedOffset);
  }

  withDerivedCloud(points, cfg, env);

  return {
    range,
    bucketMinutes: cfg.bucketMinutes,
    periodStart,
    tzOffset,
    timeZone: station.timeZone,
    points,
  };
}

export interface LatestResult {
  latest: (ObsRow & { tsEpoch: number }) | null;
  /**
   * Cloud cover for the newest observation, modelled from its solar irradiance
   * against the instantaneous clear-sky value (a single 1-minute sample needs no
   * window averaging). Null at night or when the irradiance reading is missing.
   */
  cloudCoverDerived: number | null;
  firstTs: string | null;
  lastIngest: string | null;
  lastRowWritten: string | null;
  count: number;
  tzOffset: number;
  timeZone: string | null;
  /** Friendly station name from config; null when unset. */
  station: string | null;
  /** Broad, non-identifying location from config; null when unset. */
  location: string | null;
}

export async function getLatest(env: Env): Promise<LatestResult> {
  const station = await getStationTime(env);
  // The row count and last-write timestamp are maintained by runIngest/triggers
  // instead of being recalculated here: /api/latest is polled every few minutes,
  // and COUNT(*)/MAX(created_at) scan the whole table, which dominates D1 reads.
  const [latest, first, bookkeeping] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM observations ORDER BY ts DESC LIMIT 1'),
    env.DB.prepare('SELECT ts FROM observations ORDER BY ts ASC LIMIT 1'),
    env.DB.prepare(
      "SELECT key, value FROM settings WHERE key IN ('last_ingest', 'last_row_written', 'obs_rows')",
    ),
  ]);
  const l = latest.results[0] as ObsRow | undefined;
  const firstRow = first.results[0] as { ts?: string } | undefined;
  const settings: Record<string, string> = {};
  for (const row of (bookkeeping.results ?? []) as { key: string; value: string }[]) {
    settings[row.key] = row.value;
  }
  let count = Number.parseInt(settings.obs_rows ?? '', 10);
  if (!Number.isFinite(count)) {
    // Database created before schema.sql gained the counter/triggers.
    console.warn('settings.obs_rows is missing; run worker/schema.sql to install the row-count triggers');
    const fallback = await env.DB.prepare('SELECT COUNT(*) AS count FROM observations').first<{ count?: number }>();
    count = fallback?.count ?? 0;
  }
  const tsEpoch = l ? Date.parse(`${l.ts.replace(' ', 'T')}Z`) : 0;
  const pos = stationPos(env.WXM_STATION_LAT, env.WXM_STATION_LON);
  // A real cloud-cover measurement wins over the clear-sky model.
  const cloudCoverDerived = l
    ? (l.cloud_cover ?? (pos ? deriveCloudCover(l.solar_irradiance, sampleSkyWindow(tsEpoch - 60_000, 2, pos)) : null))
    : null;
  return {
    latest: l ? { ...l, tsEpoch } : null,
    cloudCoverDerived,
    firstTs: firstRow?.ts ?? null,
    // settings.last_ingest is what runIngest writes, so it is the single source
    // of truth for "when did we last talk to WeatherXM". last_row_written only
    // moves when an ingest actually wrote rows, which is kept for debugging.
    lastIngest: settings.last_ingest ?? null,
    lastRowWritten: settings.last_row_written ?? null,
    count,
    tzOffset: l ? offsetMinutesAt(station, tsEpoch) : offsetMinutesAt(station, Date.now()),
    timeZone: station.timeZone,
    station: env.WXM_STATION_NAME ?? null,
    location: env.WXM_STATION_LOCATION ?? null,
  };
}
