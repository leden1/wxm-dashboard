import type { Env, ObsRow } from './types';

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

const AVG_METRICS = [
  'temp', 'feels_like', 'dew_point', 'humidity', 'wind_speed', 'wind_gust',
  'wind_avg', 'pressure', 'uv_index', 'solar_irradiance', 'cloud_cover',
];

export async function getSeries(env: Env, range: Range): Promise<SeriesResult> {
  const tzOffset = await getTzOffsetMinutes(env);
  const cfg = RANGES[range];
  const mod = tzMod(tzOffset);
  const hours = cfg.bucketMinutes / 60;

  const selects = AVG_METRICS
    .map((m) => `ROUND(AVG(${m}), 3) AS ${m}, MIN(${m}) AS ${m}_min, MAX(${m}) AS ${m}_max`)
    .join(', ');
  const sql = `
    SELECT ${bucketExpr(cfg.bucket, mod)} AS bucket,
      ${selects},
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

  const { results } = await env.DB.prepare(sql).bind(`-${cfg.days} days`).all<Record<string, number | string | null>>();
  const points: SeriesPoint[] = (results ?? [])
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
        point[`${m}_min`] = num(r[`${m}_min`]);
        point[`${m}_max`] = num(r[`${m}_max`]);
      }
      point.precip_mm = num(r.precip_mm);
      point.precip_rate = num(r.precip_rate);
      point.precip_accum = num(r.precip_accum);
      point.wind_dir = num(r.wind_dir);
      return point;
    });

  return { range, bucketMinutes: cfg.bucketMinutes, tzOffset, points };
}

export interface LatestResult {
  latest: (ObsRow & { tsEpoch: number }) | null;
  firstTs: string | null;
  lastIngest: string | null;
  lastRowWritten: string | null;
  count: number;
  tzOffset: number;
  stationId: string;
}

export async function getLatest(env: Env): Promise<LatestResult> {
  const tzOffset = await getTzOffsetMinutes(env);
  const [latest, bounds, ingest] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM observations ORDER BY ts DESC LIMIT 1'),
    env.DB.prepare('SELECT MIN(ts) AS firstTs, MAX(created_at) AS lastRowWritten, COUNT(*) AS count FROM observations'),
    env.DB.prepare("SELECT value FROM settings WHERE key = 'last_ingest'"),
  ]);
  const l = latest.results[0] as ObsRow | undefined;
  const b = bounds.results[0] as
    | { firstTs: string | null; lastRowWritten: string | null; count: number }
    | undefined;
  return {
    latest: l ? { ...l, tsEpoch: Date.parse(`${l.ts.replace(' ', 'T')}Z`) } : null,
    firstTs: b?.firstTs ?? null,
    // settings.last_ingest is what runIngest writes, so it is the single source
    // of truth for "when did we last talk to WeatherXM". MAX(created_at) only
    // moves when a row actually lands, which is kept separately for debugging.
    lastIngest: (ingest.results[0] as { value?: string } | undefined)?.value ?? null,
    lastRowWritten: b?.lastRowWritten ?? null,
    count: b?.count ?? 0,
    tzOffset,
    stationId: env.WXM_STATION_ID,
  };
}
