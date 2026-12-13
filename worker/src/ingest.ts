import type { Env, ObsRow } from './types';
import { hourOf, rebuildRollups } from './rollups';

const DEFAULT_BASE = 'https://pro.weatherxm.com';

/**
 * Pro Personal serves a rolling history window of ~7 days. Verified live:
 * `today` answers 404 (a day is only published once complete), and any day
 * older than today-6 answers 400 "Requested day is over limit".
 */
const HISTORY_WINDOW_DAYS = 7;
/** Days to start from on the very first run, inside HISTORY_WINDOW_DAYS. */
const INITIAL_FILL_DAYS = 6;
/**
 * WeatherXM publishes a completed day some time after local midnight. Retrying
 * every hour until it appears burns the 1,000 calls/station/month Personal
 * quota; wait three hours between attempts instead.
 */
export const HISTORY_RETRY_BACKOFF_MS = 3 * 60 * 60_000;

export function historyBackoffActive(
  trigger: 'cron' | 'manual',
  retryAfter: string | null | undefined,
  nowMs: number,
): boolean {
  if (trigger !== 'cron' || !retryAfter) return false;
  const at = Date.parse(retryAfter);
  return Number.isFinite(at) && at > nowMs;
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number.parseFloat(String(v));
  return Number.isFinite(n) ? n : null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * WeatherXM uses two timestamp formats:
 *   - `/latest`  → absolute ISO UTC, e.g. `2026-12-06T20:42:33.000Z`
 *   - `/history` → station wall clock, e.g. `2026-11-30 12:00` plus `utcOffset` seconds
 * Both are normalised to a UTC `YYYY-MM-DD HH:MM:SS` string for storage.
 */
function toIsoUtc(utcOffsetSeconds: number | null, local: string | null | undefined): string {
  if (!local) throw new Error('observation has no timestamp');
  const s = local.trim();
  let ms: number;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    ms = Date.parse(s.includes('T') ? s : s.replace(' ', 'T'));
  } else {
    ms = Date.parse(`${s.replace(' ', 'T')}Z`) - (utcOffsetSeconds ?? 0) * 1000;
  }
  if (!Number.isFinite(ms)) throw new Error(`unparseable timestamp: ${s}`);
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

/** Partial row: every metric may be missing, which the upsert handles. */
type ObsFields = Partial<Omit<ObsRow, 'ts'>> & { ts: string };

/**
 * `GET /api/stations/{id}/latest` — snake_case fields, ISO-UTC timestamp,
 * no cloud cover / average wind / precipitation amount.
 * `qod` is the station's data-quality score from the response's `health` block.
 */
function mapLatest(raw: Record<string, unknown>, qod: number | null): ObsFields {
  return {
    ts: toIsoUtc(null, str(raw.timestamp)),
    temp: num(raw.temperature),
    feels_like: num(raw.feelsLike ?? raw.feels_like),
    humidity: num(raw.humidity),
    dew_point: num(raw.dewPoint ?? raw.dew_point),
    pressure: num(raw.pressure ?? raw.stationPressure),
    wind_dir: num(raw.windDirection ?? raw.wind_direction),
    wind_speed: num(raw.windSpeed ?? raw.wind_speed),
    wind_gust: num(raw.windGust ?? raw.wind_gust),
    uv_index: num(raw.uvIndex ?? raw.uv_index),
    solar_irradiance: num(raw.solarIrradiance ?? raw.solar_irradiance),
    precip_rate: num(raw.rainRate ?? raw.precipitationRate ?? raw.precipitation_rate),
    precip_accum: num(raw.rainAccumulation ?? raw.precipitationAccumulated ?? raw.precipitation_accumulated),
    condition: str(raw.icon),
    qod,
  };
}

/**
 * `GET /api/stations/{id}/history` — camelCase fields, station-local timestamp
 * plus `utcOffset`, and the widest set of metrics (1-minute resolution).
 *
 * `fallbackUtcOffset` is the per-day wrapper's offset, used when an individual
 * observation does not carry one.
 */
export function mapHistory(
  raw: Record<string, unknown>,
  qod: number | null,
  fallbackUtcOffset: number | null,
): ObsFields {
  // The Pro history payload changed from camelCase to snake_case (verified live
  // 2026-12-06+): `rainRate` became `precipitation_rate`, `rainAccumulation`
  // became `precipitation_accumulated`, and so on. Read both shapes so an API
  // rename cannot silently blank half the archive again.
  const rate = num(raw.rainRate ?? raw.precipitationRate ?? raw.precipitation_rate);
  const accum = num(
    raw.rainAccumulation ?? raw.precipitationAccumulated ?? raw.precipitation_accumulated,
  );
  return {
    ts: toIsoUtc(num(raw.utcOffset) ?? fallbackUtcOffset, str(raw.timestamp)),
    temp: num(raw.temperature),
    feels_like: num(raw.feelsLike ?? raw.feels_like),
    humidity: num(raw.humidity),
    dew_point: num(raw.dewPoint ?? raw.dew_point),
    pressure: num(raw.pressure ?? raw.stationPressure ?? raw.station_pressure),
    wind_dir: num(raw.windDirection ?? raw.wind_direction),
    wind_speed: num(raw.windSpeed ?? raw.wind_speed),
    wind_gust: num(raw.windGust ?? raw.wind_gust),
    wind_avg: num(raw.windAverage ?? raw.wind_average),
    uv_index: num(raw.uvLevel ?? raw.uvIndex ?? raw.uv_index),
    solar_irradiance: num(raw.solarIrradiance ?? raw.solar_irradiance),
    // `skyClearness` is not cloud cover (it is an inverse-ish clearness metric),
    // so only accept an explicitly named cloud-cover field.
    cloud_cover: num(raw.cloudCover ?? raw.cloud_cover),
    precip_rate: rate,
    precip_accum: accum,
    // Per-row precipitation, not the rolling `rainHourlyAccumulation` /
    // `rainDailyAccumulation` totals: summing those across 1-minute rows would
    // multiply rainfall ~60x/~1440x. History is 1-minute resolution, so the mm
    // in this row is rate (mm/h) / 60. `/latest` rows leave this null and the
    // query falls back to rate x bucket duration.
    precip_mm: rate === null ? null : rate / 60,
    condition: str(raw.icon ?? raw.condition),
    qod,
  };
}

/** Columns that exist in schema.sql. Anything the API sends beyond this is ignored. */
const METRIC_COLS = [
  'temp', 'feels_like', 'dew_point', 'humidity', 'precip_rate', 'precip_mm', 'precip_accum',
  'wind_speed', 'wind_gust', 'wind_dir', 'wind_avg', 'pressure', 'uv_index', 'solar_irradiance',
  'cloud_cover', 'condition', 'qod',
] as const;

const COLS = ['ts', ...METRIC_COLS].join(', ');
const VALUES = Array.from({ length: METRIC_COLS.length + 1 }, () => '?').join(', ');
const CONFLICT_CLAUSE = ` ON CONFLICT(ts) DO UPDATE SET ${METRIC_COLS.map(
  (c) => `${c} = COALESCE(excluded.${c}, observations.${c})`,
).join(', ')}`;

/**
 * Upsert, not INSERT OR IGNORE: the hourly `/latest` row lands before the
 * complete 1-minute history row for the same timestamp. Ignoring the history
 * row would freeze the sparse `/latest` values forever, so non-null incoming
 * values overwrite and missing ones keep what is already stored.
 */
function bindValues(row: ObsFields): (string | number | null)[] {
  return [row.ts, ...METRIC_COLS.map((c) => row[c] ?? null)];
}

/**
 * Rows are written as multi-row statements (one round-trip each) because D1
 * free-plan has a low statements-per-day budget. D1 rejects statements with
 * too many bound parameters; 18 columns x 50 rows (900 params) still fails,
 * so the chunk is kept small. Verified working value: see HANDOFF.md.
 */
/**
 * D1 rejects statements with more than ~100 bound parameters ("too many SQL
 * variables"), so rows-per-statement is derived from the column count
 * (18 columns -> 5 rows). Statements are then grouped with DB.batch() to keep
 * the number of D1 round-trips low (free plan caps a batch at 10 statements).
 */
const MAX_BIND_PARAMS = 99;
const ROWS_PER_STATEMENT = Math.max(1, Math.floor(MAX_BIND_PARAMS / (METRIC_COLS.length + 1)));
const STATEMENTS_PER_BATCH = 10;

async function insertRows(env: Env, rows: ObsFields[]): Promise<number> {
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) {
    const chunk = rows.slice(i, i + ROWS_PER_STATEMENT);
    const sql =
      `INSERT INTO observations (${COLS}) VALUES ` + chunk.map(() => `(${VALUES})`).join(', ') + CONFLICT_CLAUSE;
    statements.push(env.DB.prepare(sql).bind(...chunk.flatMap(bindValues)));
  }
  let written = 0;
  for (let i = 0; i < statements.length; i += STATEMENTS_PER_BATCH) {
    const results = await env.DB.batch(statements.slice(i, i + STATEMENTS_PER_BATCH));
    for (const r of results) written += Number(r.meta?.changes ?? 0) || 0;
  }
  return written;
}

async function getSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = ?`).bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  )
    .bind(key, value)
    .run();
}

/** Reads several settings at once. */
export async function getSettings(env: Env, keys: string[]): Promise<Record<string, string | null>> {
  if (keys.length === 0) return {};
  const { results } = await env.DB.prepare(
    `SELECT key, value FROM settings WHERE key IN (${keys.map(() => '?').join(', ')})`,
  )
    .bind(...keys)
    .all<{ key: string; value: string }>();
  const out: Record<string, string | null> = {};
  for (const k of keys) out[k] = null;
  for (const r of results ?? []) out[r.key] = r.value;
  return out;
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * The history endpoint's day window is in *station-local* time, not UTC. Using
 * UTC here shifts the window by the offset: east of UTC the oldest allowed day
 * moves out of range near midnight (400 "Requested day is over limit"), west of
 * UTC the window is off by a whole day. `tz_offset` is the same value the query
 * layer uses to bucket timestamps.
 */
function stationDay(d: Date, offsetMinutes: number): string {
  return utcDay(new Date(d.getTime() + offsetMinutes * 60_000));
}

function shiftDay(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return utcDay(d);
}

/**
 * Fail fast on placeholder or malformed config — otherwise it looks exactly
 * like an API outage in the logs. The station must be the Pro API deviceId
 * (UUID v1); friendly names are NOT accepted by the API.
 */
function requireStation(env: Env): string {
  const id = env.WXM_STATION_ID ?? '';
  if (!id || id === 'beautiful-stone-water') {
    throw new Error(
      'WXM_STATION_ID must be the station deviceId (UUID v1) from GET /api/stations, got ' +
        JSON.stringify(id) +
        ' — run: curl -H "X-API-Key: $KEY" https://pro.weatherxm.com/api/stations',
    );
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-1[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error(`WXM_STATION_ID does not look like a Pro API deviceId UUID: ${id}`);
  }
  if (!env.WXM_API_KEY) throw new Error('WXM_API_KEY secret is not set');
  return id;
}

function apiBase(env: Env): string {
  return (env.WXM_API_BASE ?? DEFAULT_BASE).replace(/\/+$/, '');
}

interface ProResponse {
  status: number;
  ok: boolean;
  json: unknown;
  /** First line of the error body, safe to log: it never contains the key. */
  bodyHint: string;
}

/**
 * WeatherXM Pro Personal allows 1,000 calls per station per month, and failures
 * count too. Recording each dispatched request in `settings` makes the monthly
 * total visible in /api/health; a failed counter write must never break ingest.
 */
async function recordApiCall(env: Env): Promise<void> {
  const key = `wxm_calls_${new Date().toISOString().slice(0, 7)}`;
  try {
    await env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES (?, '1')
       ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
    )
      .bind(key)
      .run();
  } catch (e) {
    console.warn('could not record WeatherXM API call count', e);
  }
}

/**
 * Pro API GET. The key travels only in this server-side request, never in a
 * URL, so it cannot leak into access logs.
 */
async function proFetch(env: Env, path: string): Promise<ProResponse> {
  const key = env.WXM_API_KEY;
  if (!key) {
    return { status: 0, ok: false, json: null, bodyHint: 'WXM_API_KEY secret is not set' };
  }
  let res: Response;
  try {
    res = await fetch(`${apiBase(env)}${path}`, {
      headers: { 'X-API-Key': key, Accept: 'application/json' },
      // A hung upstream must not stall a cron run until the Worker is killed.
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    await recordApiCall(env);
    return { status: 0, ok: false, json: null, bodyHint: e instanceof Error ? e.message : String(e) };
  }
  await recordApiCall(env);
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  const hint =
    typeof json === 'object' && json !== null
      ? String((json as { message?: string; error?: string }).message ?? (json as { error?: string }).error ?? '')
      : text.slice(0, 120);
  return { status: res.status, ok: res.ok, json, bodyHint: hint.replace(/\s+/g, ' ').slice(0, 200) };
}

export interface DayFetch {
  day: string;
  status: number;
  fetched: number;
  rows: ObsFields[];
  error?: string;
}

/**
 * One whole day of history: WeatherXM answers
 * `[{ date, health, location, observations: [...] }]` with up to 1440
 * 1-minute observations (~400 KB), which is why days are fetched one at a time.
 */
async function fetchDay(env: Env, station: string, day: string): Promise<DayFetch> {
  const res = await proFetch(env, `/api/stations/${station}/history?start=${day}&end=${day}`);
  if (!res.ok) {
    return { day, status: res.status, fetched: 0, rows: [], error: res.bodyHint || `HTTP ${res.status}` };
  }
  const days = res.json;
  if (!Array.isArray(days)) {
    return { day, status: res.status, fetched: 0, rows: [], error: 'unexpected history shape' };
  }
  const rows: ObsFields[] = [];
  for (const wrapper of days as {
    observations?: Record<string, unknown>[];
    health?: { data_quality?: { score?: number } };
    utcOffset?: number | string;
  }[]) {
    const qod = num(wrapper.health?.data_quality?.score);
    const wrapperOffset = num(wrapper.utcOffset);
    for (const o of wrapper.observations ?? []) {
      try {
        rows.push(mapHistory(o, qod, wrapperOffset));
      } catch {
        // skip a malformed observation instead of losing the whole day
      }
    }
  }
  return { day, status: res.status, fetched: rows.length, rows };
}

async function fetchLatest(
  env: Env,
): Promise<{ row: ObsFields | null; status: number; error?: string }> {
  const res = await proFetch(env, `/api/stations/${env.WXM_STATION_ID}/latest`);
  if (!res.ok) {
    return { row: null, status: res.status, error: res.bodyHint || `HTTP ${res.status}` };
  }
  const body = res.json as { observation?: Record<string, unknown>; health?: { data_quality?: { score?: number } } } | null;
  const raw = body?.observation;
  if (!raw) return { row: null, status: res.status, error: 'latest response has no observation' };
  try {
    return { row: mapLatest(raw, num(body?.health?.data_quality?.score)), status: res.status };
  } catch (e) {
    return {
      row: null,
      status: res.status,
      error: `cannot map latest: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

export interface IngestReport {
  ok: boolean;
  stationId: string;
  latestStatus: number;
  latestWritten: number;
  days: { day: string; status: number; fetched: number; written: number; error?: string }[];
  fetched: number;
  written: number;
  historyNextDay: string;
  /**
   * null = caught up (nothing left inside the window); otherwise why filling
   * stopped: 'max-days' (day cap reached, more days remain — call again),
   * 'not-published' (404 at the boundary; retry next run) or 'error'.
   */
  stoppedReason: string | null;
  errors: string[];
}

/**
 * One run:
 *   1. `/latest` (1 call) keeps the dashboard current right now;
 *   2. up to `maxDays` whole history days (1 call each) fill 1-minute data.
 *
 * Missing days are tracked with the `history_next_day` pointer, oldest-first,
 * so nothing inside the rolling window is skipped. Steady state costs about
 * 1 call/hour + 1 call/day ≈ 750 calls/month, inside the ~1000/month quota.
 */
export async function runIngest(env: Env, maxDays = 1, trigger: 'cron' | 'manual' = 'cron'): Promise<IngestReport> {
  const station = requireStation(env);
  const now = new Date();
  // History days are station-local; the pointer stored in `history_next_day` is
  // therefore a local date, which is what the API expects in start=/end=.
  const tzRaw = (await getSetting(env, 'tz_offset')) ?? env.WXM_TZ_OFFSET ?? '0';
  const tzParsed = Number.parseInt(tzRaw, 10);
  const tzOffset = Number.isFinite(tzParsed) ? tzParsed : 0;
  const today = stationDay(now, tzOffset);
  const yesterday = shiftDay(today, -1);

  const latest = await fetchLatest(env);
  // Rollups are rebuilt from the raw rows for every UTC hour this run touches.
  // Marking fetched (not just newly written) rows repairs an hour whose history
  // row completed a sparse `/latest` row.
  const touchedHours = new Set<string>();
  if (latest.row) touchedHours.add(hourOf(latest.row.ts));
  const latestWritten = latest.row ? await insertRows(env, [latest.row]) : 0;

  const oldestAvailable = shiftDay(today, -(HISTORY_WINDOW_DAYS - 1));
  const [storedNextDay, retryAfterStored] = await Promise.all([
    getSetting(env, 'history_next_day'),
    getSetting(env, 'history_retry_after'),
  ]);
  // A 404 or 5xx means the day was not published / upstream was down; retrying
  // hourly would spend up to 24 calls on a day that cannot answer yet. Cron
  // respects the backoff, manual triggers ignore it (with a deliberate token).
  const nowMs = now.getTime();
  const backoffActive = historyBackoffActive(trigger, retryAfterStored, nowMs);
  let nextDay: string;
  if (!storedNextDay) {
    nextDay = shiftDay(today, -INITIAL_FILL_DAYS);
  } else if (storedNextDay < oldestAvailable) {
    // An outage longer than the plan's history window leaves an unrecoverable
    // gap: skip ahead instead of retrying days that can never answer.
    console.warn(`history gap: ${storedNextDay} is outside the ${HISTORY_WINDOW_DAYS} day window, skipping to ${oldestAvailable}`);
    nextDay = oldestAvailable;
  } else {
    nextDay = storedNextDay;
  }

  const days: IngestReport['days'] = [];
  const errors: string[] = [];
  if (latest.error) errors.push(`latest: ${latest.error}`);

  let fetched = latest.row ? 1 : 0;
  let written = latestWritten;
  let stoppedReason: string | null = null;
  let caughtUp = false;
  let retryAt: number | null = null;

  if (backoffActive) {
    stoppedReason = 'backoff';
  } else {
    for (let i = 0; i < maxDays; i++) {
      if (nextDay > yesterday) {
        caughtUp = true;
        break;
      }
      const d = await fetchDay(env, station, nextDay);
      for (const row of d.rows) touchedHours.add(hourOf(row.ts));
      const dayWritten = await insertRows(env, d.rows);
      days.push({ day: d.day, status: d.status, fetched: d.fetched, written: dayWritten, error: d.error });
      fetched += d.fetched;
      written += dayWritten;

      if (d.error) {
        // "Requested day is over limit" means the day has fallen outside the
        // rolling window, so retrying it every run can never succeed and would
        // burn the API quota while pinning health red. Skip past it instead.
        if (d.status === 400 && /over limit/i.test(d.error)) {
          const advanced = nextDay < oldestAvailable ? oldestAvailable : shiftDay(nextDay, 1);
          console.warn(`history ${nextDay} is outside the API window; skipping to ${advanced}`);
          nextDay = advanced;
          continue;
        }
        // 404 = the day is not published yet (usually today). This is the normal
        // boundary, so it is not an ingest failure: retry on the next run without
        // marking health red. 0/5xx = upstream unreachable or broken; both are
        // retried on a delay so a slow publication does not eat the quota.
        if (d.status === 404) {
          stoppedReason = 'not-published';
          retryAt = nowMs + HISTORY_RETRY_BACKOFF_MS;
          break;
        }
        if (d.status === 0 || d.status >= 500) retryAt = nowMs + HISTORY_RETRY_BACKOFF_MS;
        errors.push(`${d.day}: ${d.error}`);
        stoppedReason = 'error';
        break;
      }
      nextDay = shiftDay(nextDay, 1);
    }
  }

  // The loop can end without either catching up or setting a reason (e.g. the
  // day cap was reached with days still outstanding). That must not look the
  // same as "caught up", or operators stop a backfill too early. Also treat the
  // "fetched the last outstanding day" case as caught up, since the loop exits
  // on the day cap before it can re-check the pointer.
  if (nextDay > yesterday) caughtUp = true;
  if (!caughtUp && stoppedReason === null) stoppedReason = 'max-days';

  // Maintain the aggregate table that serves week/month/year. A failure here
  // must not discard the raw rows just written, but it has to be visible: stale
  // charts should not look like an API gap.
  try {
    await rebuildRollups(env, touchedHours);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[ingest:${trigger}] rollup rebuild failed: ${message}`);
    errors.push(`rollups: ${message}`);
  }

  await setSetting(env, 'history_next_day', nextDay);
  // Clear the hint as soon as the history path is no longer blocked (caught up,
  // or a manual run fetched the pending day); otherwise record the next attempt.
  if (!backoffActive) {
    await setSetting(
      env,
      'history_retry_after',
      retryAt === null ? '' : new Date(retryAt).toISOString(),
    );
  }
  await setSetting(env, 'last_ingest', now.toISOString());
  if (written > 0) await setSetting(env, 'last_row_written', now.toISOString());
  await setSetting(env, 'last_ingest_trigger', trigger);
  await setSetting(env, 'last_ingest_ok', errors.length === 0 ? '1' : '0');
  await setSetting(env, 'last_ingest_error', errors.join('; ').slice(0, 500));

  const report: IngestReport = {
    ok: errors.length === 0,
    stationId: station,
    latestStatus: latest.status,
    latestWritten,
    days,
    fetched,
    written,
    historyNextDay: nextDay,
    stoppedReason,
    errors,
  };
  console.log(
    `[ingest:${trigger}] station=${env.WXM_STATION_NAME ?? station} latest=${latest.status} fetched=${report.fetched} written=${report.written} nextDay=${nextDay}${errors.length ? ` errors=${JSON.stringify(errors)}` : ''}`,
  );
  return report;
}
