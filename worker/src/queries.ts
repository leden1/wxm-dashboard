import { deriveCloudCover, sampleSkyWindow, stationPos } from './solar';
import { AVG_METRICS } from './metricColumns';
import { rollupSeriesSql } from './rollups';
import type { Env, ObsRow } from './types';

type RawSeriesRow = Record<string, number | string | null>;

export type Range = 'day' | 'week' | 'month' | 'year';

type Bucket = '5min' | 'hour' | 'day';

// WeatherXM Pro serves 1-minute observations, so every range must aggregate:
// returning raw rows for `day` would send ~2900 points and, with a LIMIT, would
// silently truncate the window it claims to cover.
const RANGES: Record<Range, { days: number; bucket: Bucket; bucketMinutes: number }> = {
  day: { days: 2, bucket: '5min', bucketMinutes: 5 },
  week: { days: 7, bucket: 'hour', bucketMinutes: 60 },
  month: { days: 31, bucket: 'hour', bucketMinutes: 60 },
  year: { days: 366, bucket: 'day', bucketMinutes: 1440 },
};

export function isRange(value: string | null): value is Range {
  return value === 'day' || value === 'week' || value === 'month' || value === 'year';
}

async function getTzOffsetMinutes(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'tz_offset'").first<{
    value: string;
  }>();
  const raw = row?.value ?? env.WXM_TZ_OFFSET ?? '0';
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : 0;
}

function tzMod(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  return `${sign}${Math.abs(offsetMinutes)} minutes`;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export interface SeriesPoint {
  ts: number;
  label: string;
  [metric: string]: number | string | null;
}

export interface SeriesResult {
  range: Range;
  bucketMinutes: number;
  tzOffset: number;
  points: SeriesPoint[];
}

function hourLabel(bucket: string, range: Range): string {
  const hm = bucket.slice(11, 16);
  if (range === 'week') return `${bucket.slice(8, 10)} ${hm}`;
  return `${bucket.slice(5, 10)} ${hm}`;
}

function dayLabel(bucket: string): string {
  return `${bucket.slice(5, 7)}-${bucket.slice(8, 10)}`;
}

function bucketToEpoch(bucket: string, tzOffset: number): number {
  return Date.parse(`${bucket}Z`) - tzOffset * 60_000;
}

/**
 * Bucket expression in *local* wall-clock time, so buckets line up with local
 * midnight and hour/5-minute boundaries regardless of the tz offset.
 */
function bucketExpr(bucket: Bucket, mod: string): string {
  const local = `datetime(ts, '${mod}')`;
  if (bucket === '5min') {
    return `(strftime('%Y-%m-%dT%H:', ${local}) || printf('%02d', (CAST(strftime('%M', ${local}) AS INTEGER) / 5) * 5) || ':00')`;
  }
  if (bucket === 'hour') return `strftime('%Y-%m-%dT%H:00:00', ${local})`;
  return `strftime('%Y-%m-%dT00:00:00', ${local})`;
}

function labelFor(bucket: string, cfg: { bucket: Bucket }, range: Range): string {
  if (cfg.bucket === '5min') return bucket.slice(11, 16);
  if (cfg.bucket === 'hour') return hourLabel(bucket, range);
  return dayLabel(bucket);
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

const AVG_METRICS_SELECT = AVG_METRICS.map((m) => `ROUND(AVG(${m}), 3) AS ${m}`).join(', ');

/**
 * Raw 1-minute aggregation. Still the only path for the 5-minute `day` range
 * and the fallback when a non-whole-hour offset makes UTC-hour rollups inexact.
 */
async function rawSeries(
  env: Env,
  cfg: { bucket: Bucket; bucketMinutes: number; days: number },
  mod: string,
): Promise<RawSeriesRow[]> {
  const hours = cfg.bucketMinutes / 60;
  // Only the averaged values are plotted. MIN/MAX used to be computed for every
  // metric but nothing consumed them, so they are gone.
  const sql = `
    SELECT ${bucketExpr(cfg.bucket, mod)} AS bucket,
      ${AVG_METRICS_SELECT},
      ROUND(COALESCE(SUM(precip_mm), AVG(precip_rate) * ${hours}), 3) AS precip_mm,
      ROUND(MAX(precip_rate), 3) AS precip_rate,
      ROUND(MAX(precip_accum), 3) AS precip_accum,
      ROUND(((degrees(atan2(AVG(sin(radians(wind_dir))), AVG(cos(radians(wind_dir)))))) + 360) % 360, 1) AS wind_dir,
      COUNT(*) AS n
    FROM observations
    WHERE ts >= datetime('now', ?)
    GROUP BY bucket
    ORDER BY bucket ASC
    LIMIT 4000`;
  const { results } = await env.DB.prepare(sql)
    .bind(`-${cfg.days} days`)
    .all<RawSeriesRow>();
  return results ?? [];
}

function seriesFromRows(
  rows: RawSeriesRow[],
  cfg: { bucket: Bucket },
  range: Range,
  tzOffset: number,
): SeriesPoint[] {
  return rows
    .filter((r) => typeof r.bucket === 'string')
    .map((r) => {
      const bucket = r.bucket as string;
      const point: SeriesPoint = {
        ts: bucketToEpoch(bucket, tzOffset),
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

export async function getSeries(env: Env, range: Range): Promise<SeriesResult> {
  const tzOffset = await getTzOffsetMinutes(env);
  const cfg = RANGES[range];
  const mod = tzMod(tzOffset);
  const hours = cfg.bucketMinutes / 60;

  // Week/month/year read the UTC-hour rollups; the 5-minute day range does not
  // fit that granularity and a non-whole-hour offset would split hours, so both
  // of those use the raw rows.
  let rows: RawSeriesRow[];
  if (cfg.bucket !== '5min' && tzOffset % 60 === 0) {
    try {
      const { results } = await env.DB.prepare(rollupSeriesSql(cfg.bucket, mod, hours))
        .bind(`-${cfg.days} days`)
        .all<RawSeriesRow>();
      rows = results ?? [];
      // An empty rollup table (schema applied but seed not yet run, or all rows
      // deleted) must not render a blank chart while the raw archive is intact.
      if (rows.length === 0) rows = await rawSeries(env, cfg, mod);
    } catch (e) {
      // Missing rollup table (e.g. schema not applied yet): charts still work,
      // at the old cost, until the next ingest rebuilds the hours.
      console.warn(`rollup query failed for range=${range}; using raw observations`, e);
      rows = await rawSeries(env, cfg, mod);
    }
  } else {
    rows = await rawSeries(env, cfg, mod);
  }

  const points = seriesFromRows(rows, cfg, range, tzOffset);
  withDerivedCloud(points, cfg, env);

  return { range, bucketMinutes: cfg.bucketMinutes, tzOffset, points };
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
  stationId: string;
}

export async function getLatest(env: Env): Promise<LatestResult> {
  const tzOffset = await getTzOffsetMinutes(env);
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
    tzOffset,
    stationId: env.WXM_STATION_ID,
  };
}
