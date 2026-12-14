import { json } from './http';
import type { Env } from './types';

/**
 * WeatherXM's explorer API is public and keyless, so a live snapshot does not
 * touch the Pro API quota (1,000 calls/station/month). It is unofficial: the
 * response shape and rate limits can change, so every caller must tolerate a
 * failure and fall back to the hourly D1 row.
 */
const EXPLORER_API = 'https://api.weatherxm.com/api/v1/cells';
const UPSTREAM_TIMEOUT_MS = 3_000;

/**
 * The station publishes roughly every 5–6 minutes. A 60 s shared cache means a
 * page open costs at most one upstream call per minute per edge location, while
 * still showing a reading that is at most one station interval old.
 */
const LIVE_FRESH_SECONDS = 60;
/** Last good snapshot, kept for a day so an upstream outage is not a blank UI. */
const LIVE_LAST_GOOD_SECONDS = 86_400;
/** Short throttle on retries while upstream is failing (avoids 3 s timeouts). */
const LIVE_RETRY_SECONDS = 15;

export interface LiveWeather {
  /** Observation time as reported by WeatherXM (ISO 8601 with offset). */
  ts: string;
  /** True UTC instant of `ts`, or null when it cannot be parsed. */
  tsEpoch: number | null;
  temp: number | null;
  feels_like: number | null;
  dew_point: number | null;
  humidity: number | null;
  wind_speed: number | null;
  wind_gust: number | null;
  wind_dir: number | null;
  pressure: number | null;
  uv_index: number | null;
  solar_irradiance: number | null;
  /** Instantaneous precipitation rate, mm/h. */
  precip_rate: number | null;
  /** Rainfall accumulated so far today (station-local day), mm. */
  rain_today: number | null;
  condition: string | null;
}

export interface LiveResult {
  ok: boolean;
  /** True when upstream failed and the last cached snapshot is being served. */
  stale?: boolean;
  weather: LiveWeather | null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

interface ExplorerDevice {
  id?: unknown;
  current_weather?: Record<string, unknown> | null;
}

/**
 * Pick our station out of the cell's device list and keep weather fields only.
 * The response contains the device UUID, the cell centre (coordinates), the
 * street-level address, photos and wallet metadata; `/api/live` is public, so
 * none of those may pass through. The device UUID stays a Worker secret and is
 * used here only to select the right entry.
 */
export function extractLive(devices: unknown, stationId?: string): LiveWeather | null {
  if (!Array.isArray(devices)) return null;
  const list = devices as ExplorerDevice[];
  let device = stationId ? list.find((d) => d && d.id === stationId) : undefined;
  // A one-device cell is unambiguous even when the secret is missing (local dev).
  if (!device && list.length === 1) device = list[0];
  const cw = device?.current_weather;
  if (!cw || typeof cw !== 'object') return null;

  const ts = str(cw.timestamp) ?? '';
  const epoch = Date.parse(ts);
  return {
    ts,
    tsEpoch: Number.isFinite(epoch) ? epoch : null,
    temp: num(cw.temperature),
    feels_like: num(cw.feels_like),
    dew_point: num(cw.dew_point),
    humidity: num(cw.humidity),
    wind_speed: num(cw.wind_speed),
    wind_gust: num(cw.wind_gust),
    wind_dir: num(cw.wind_direction),
    pressure: num(cw.pressure),
    uv_index: num(cw.uv_index),
    solar_irradiance: num(cw.solar_irradiance),
    precip_rate: num(cw.precipitation),
    rain_today: num(cw.precipitation_accumulated),
    condition: str(cw.icon),
  };
}

/** One uncached upstream call. Exported for tests (inject a fake `fetch`). */
export async function fetchLiveSnapshot(
  env: Pick<Env, 'WXM_CELL_INDEX' | 'WXM_STATION_ID'>,
  fetchImpl: typeof fetch = fetch,
): Promise<LiveResult> {
  const cell = env.WXM_CELL_INDEX;
  if (!cell) return { ok: false, weather: null };
  try {
    const res = await fetchImpl(`${EXPLORER_API}/${encodeURIComponent(cell)}/devices`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`explorer HTTP ${res.status}`);
    const weather = extractLive(await res.json(), env.WXM_STATION_ID);
    if (!weather) throw new Error('station not found in cell');
    return { ok: true, stale: false, weather };
  } catch (e) {
    // Never log the payload: it contains the private device UUID and position.
    console.error('live: upstream failed:', e instanceof Error ? e.message : String(e));
    return { ok: false, weather: null };
  }
}

function responseWithTtl(body: unknown, maxAgeSeconds: number, cache: string): Response {
  const res = json(body);
  res.headers.set('cache-control', `public, max-age=${maxAgeSeconds}`);
  res.headers.set('x-cache', cache);
  return res;
}

/**
 * Serve `/api/live` from the edge cache, refreshing at most once per minute.
 * Cache keys are fixed, so a caller cannot bust the cache with query strings.
 * On upstream failure the last good snapshot is served (marked `stale`), and
 * retries are throttled; if there is no snapshot the client falls back to the
 * hourly `/api/latest` row.
 */
export async function getLive(env: Env, ctx: ExecutionContext): Promise<Response> {
  const cell = env.WXM_CELL_INDEX;
  if (!cell) return json({ ok: false, weather: null });

  const cache = caches.default;
  const freshKey = new Request(`https://live.wxm.internal/${cell}/fresh`, { method: 'GET' });
  const lastGoodKey = new Request(`https://live.wxm.internal/${cell}/last-good`, { method: 'GET' });

  const hit = await cache.match(freshKey);
  if (hit) {
    const copy = new Response(hit.body, hit);
    copy.headers.set('x-cache', 'HIT');
    return copy;
  }

  const result = await fetchLiveSnapshot(env);
  if (result.ok && result.weather) {
    const res = responseWithTtl(result, LIVE_FRESH_SECONDS, 'MISS');
    const keep = responseWithTtl(result, LIVE_LAST_GOOD_SECONDS, 'MISS');
    ctx.waitUntil(Promise.all([cache.put(freshKey, res.clone()), cache.put(lastGoodKey, keep)]));
    return res;
  }

  let body: LiveResult = { ok: false, weather: null };
  const last = await cache.match(lastGoodKey);
  if (last) {
    try {
      const prev = (await last.json()) as LiveResult;
      if (prev.weather) body = { ok: true, stale: true, weather: prev.weather };
    } catch {
      // A corrupt cache entry is treated as no snapshot at all.
    }
  }
  // Cache the failure briefly so an outage cannot turn every page open into a
  // 3-second upstream timeout (and cannot hammer WeatherXM).
  const res = responseWithTtl(body, LIVE_RETRY_SECONDS, last ? 'STALE' : 'ERROR');
  ctx.waitUntil(cache.put(freshKey, res.clone()));
  return res;
}
