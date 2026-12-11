import type { Env } from './types';
import { AVG_METRICS } from './metricColumns';

/**
 * Per-metric rollup columns: `SUM(metric)` and `COUNT(metric)` (non-null), so
 * hours can be recombined into larger buckets with the correct weight.
 */
const METRIC_ROLLUP_COLS = AVG_METRICS.flatMap((m) => [`${m}_sum`, `${m}_n`]);

const TAIL_COLS = [
  'wind_sin_sum',
  'wind_cos_sum',
  'precip_mm_sum',
  'precip_rate_sum',
  'precip_rate_n',
  'precip_rate_max',
  'precip_accum_max',
];

const ALL_ROLLUP_COLS = ['n', ...METRIC_ROLLUP_COLS, ...TAIL_COLS];

/** UTC hour key used as the rollup primary key, from a stored `ts`. */
export function hourOf(ts: string): string {
  return `${ts.slice(0, 13)}:00:00`;
}

/**
 * Recompute one UTC hour from the raw rows. `ON CONFLICT` makes it idempotent:
 * re-running after an upsert replaces the hour instead of double-counting, and
 * rebuilding from `observations` (rather than from the fetched batch) keeps the
 * rollup correct when history rows fill in metrics on an existing `/latest` row.
 */
const REBUILD_HOUR_SQL = `
  INSERT INTO hourly_rollups (
    hour, n,
    ${METRIC_ROLLUP_COLS.join(', ')},
    ${TAIL_COLS.join(', ')}
  )
  SELECT
    ?, COUNT(*),
    ${AVG_METRICS.map((m) => `SUM(${m}), COUNT(${m})`).join(', ')},
    SUM(sin(radians(wind_dir))), SUM(cos(radians(wind_dir))),
    SUM(precip_mm), SUM(precip_rate), COUNT(precip_rate), MAX(precip_rate), MAX(precip_accum)
  FROM observations
  WHERE ts >= ? AND ts < datetime(?, '+1 hour')
  ON CONFLICT(hour) DO UPDATE SET
    ${ALL_ROLLUP_COLS.map((c) => `${c} = excluded.${c}`).join(', ')}`;

const STATEMENTS_PER_BATCH = 10;

/**
 * Recompute the rollups for the given UTC hours. Ingest touches at most ~one
 * day of hours per run, so this reads only a few hundred raw rows; the year
 * chart is then a scan of ~8.8k one-row-per-hour aggregates instead of ~525k
 * 1-minute observations.
 */
export async function rebuildRollups(env: Env, hours: Iterable<string>): Promise<number> {
  const unique = [...new Set(hours)];
  if (unique.length === 0) return 0;
  const statements = unique.map((hour) => env.DB.prepare(REBUILD_HOUR_SQL).bind(hour, hour, hour));
  for (let i = 0; i < statements.length; i += STATEMENTS_PER_BATCH) {
    await env.DB.batch(statements.slice(i, i + STATEMENTS_PER_BATCH));
  }
  return unique.length;
}

/**
 * Local-wall-clock bucket expression over the UTC-hour rollups. Exact when the
 * station offset is a whole number of hours (the query only uses this path
 * then); a non-whole-hour offset falls back to the raw 1-minute rows.
 */
function localBucket(bucket: 'hour' | 'day', mod: string): string {
  const expr = `datetime(hour, '${mod}')`;
  return bucket === 'hour'
    ? `strftime('%Y-%m-%dT%H:00:00', ${expr})`
    : `strftime('%Y-%m-%dT00:00:00', ${expr})`;
}

/**
 * Same result shape as the raw `/api/series` aggregation, served from rollups.
 * `hours` is the bucket width in hours (1 for hourly, 24 for daily) and is only
 * used by the precipitation fallback (rate x duration).
 */
export function rollupSeriesSql(bucket: 'hour' | 'day', mod: string, hours: number): string {
  const avg = AVG_METRICS.map(
    (m) => `ROUND(SUM(${m}_sum) / NULLIF(SUM(${m}_n), 0), 3) AS ${m}`,
  ).join(', ');
  return `
    SELECT ${localBucket(bucket, mod)} AS bucket,
      ${avg},
      ROUND(COALESCE(SUM(precip_mm_sum), SUM(precip_rate_sum) / NULLIF(SUM(precip_rate_n), 0) * ${hours}), 3) AS precip_mm,
      ROUND(MAX(precip_rate_max), 3) AS precip_rate,
      ROUND(MAX(precip_accum_max), 3) AS precip_accum,
      ROUND((degrees(atan2(SUM(wind_sin_sum), SUM(wind_cos_sum))) + 360) % 360, 1) AS wind_dir,
      SUM(n) AS n
    FROM hourly_rollups
    WHERE hour >= datetime('now', ?)
    GROUP BY bucket
    ORDER BY bucket ASC
    LIMIT 4000`;
}
