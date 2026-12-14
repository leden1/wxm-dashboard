import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractLive, fetchLiveSnapshot, getLive } from '../worker/src/live';

const STATION_ID = '00000000-0000-1000-8000-000000000001';

const device = {
  id: STATION_ID,
  cellIndex: '8a2a1072b59ffff',
  cellCenter: { lat: 45.48861, lon: 18.63015 },
  address: 'Ivanovac, HR',
  name: 'Beautiful Stone Water',
  photos: [{ url: 'https://example.test/photo.jpg' }],
  hasWallet: true,
  current_weather: {
    timestamp: '2026-12-14T17:57:00+01:00',
    temperature: 6.6,
    feels_like: 6.6,
    dew_point: 4.42,
    humidity: 86,
    wind_speed: 0.5,
    wind_gust: 1.02,
    wind_direction: 264,
    solar_irradiance: 0,
    uv_index: 0,
    precipitation: 0,
    pressure: 1009.76,
    icon: 'partly-cloudy-night',
    precipitation_accumulated: 0.25,
  },
};

test('extractLive maps weather fields for the configured station', () => {
  const live = extractLive([device], STATION_ID);
  assert.ok(live);
  assert.equal(live.tsEpoch, Date.parse('2026-12-14T16:57:00Z'));
  assert.equal(live.temp, 6.6);
  assert.equal(live.feels_like, 6.6);
  assert.equal(live.dew_point, 4.42);
  assert.equal(live.humidity, 86);
  assert.equal(live.wind_speed, 0.5);
  assert.equal(live.wind_gust, 1.02);
  assert.equal(live.wind_dir, 264);
  assert.equal(live.pressure, 1009.76);
  assert.equal(live.uv_index, 0);
  assert.equal(live.solar_irradiance, 0);
  assert.equal(live.precip_rate, 0);
  assert.equal(live.rain_today, 0.25);
  assert.equal(live.condition, 'partly-cloudy-night');
});

test('extractLive never includes the device UUID, coordinates or address', () => {
  const text = JSON.stringify(extractLive([device], STATION_ID));
  for (const secret of [STATION_ID, 'cellIndex', 'cellCenter', '45.48861', '18.63015', 'address', 'Ivanovac', 'photos', 'hasWallet']) {
    assert.ok(!text.includes(secret), `leaked ${secret}`);
  }
});

test('extractLive selects the matching station out of several devices', () => {
  const other = { ...device, id: 'other-station', current_weather: { ...device.current_weather, temperature: 99 } };
  const live = extractLive([other, device], STATION_ID);
  assert.ok(live);
  assert.equal(live.temp, 6.6);

  // With an id that matches nothing and multiple devices there is no safe guess.
  assert.equal(extractLive([other, device], 'missing-id'), null);
});

test('extractLive accepts a single-device cell when no id is configured', () => {
  const live = extractLive([device]);
  assert.ok(live);
  assert.equal(live.temp, 6.6);
});

test('extractLive tolerates missing fields and a missing current_weather', () => {
  const live = extractLive([{ id: STATION_ID, current_weather: { timestamp: 'not-a-date' } }], STATION_ID);
  assert.ok(live);
  assert.equal(live.tsEpoch, null);
  assert.equal(live.temp, null);
  assert.equal(live.rain_today, null);
  assert.equal(extractLive([{ id: STATION_ID, current_weather: null }], STATION_ID), null);
  assert.equal(extractLive(null, STATION_ID), null);
});

test('fetchLiveSnapshot calls the cell endpoint and returns ok', async () => {
  let requested = '';
  const fakeFetch = (async (input: RequestInfo | URL) => {
    requested = String(input);
    return new Response(JSON.stringify([device]), { status: 200 });
  }) as typeof fetch;

  const res = await fetchLiveSnapshot({ WXM_CELL_INDEX: '8a2a1072b59ffff', WXM_STATION_ID: STATION_ID }, fakeFetch);
  assert.equal(res.ok, true);
  assert.equal(res.stale, false);
  assert.equal(res.weather?.rain_today, 0.25);
  assert.equal(requested, 'https://api.weatherxm.com/api/v1/cells/8a2a1072b59ffff/devices');
});

test('fetchLiveSnapshot fails closed without a cell index or on upstream errors', async () => {
  let calls = 0;
  const fakeFetch = (async () => {
    calls += 1;
    return new Response('nope', { status: 503 });
  }) as typeof fetch;

  const unconfigured = await fetchLiveSnapshot({ WXM_STATION_ID: STATION_ID }, fakeFetch);
  assert.deepEqual(unconfigured, { ok: false, weather: null });
  assert.equal(calls, 0);

  const failed = await fetchLiveSnapshot({ WXM_CELL_INDEX: '8a2a1072b59ffff', WXM_STATION_ID: STATION_ID }, fakeFetch);
  assert.deepEqual(failed, { ok: false, weather: null });
  assert.equal(calls, 1);

  const malformed = await fetchLiveSnapshot(
    { WXM_CELL_INDEX: '8a2a1072b59ffff', WXM_STATION_ID: STATION_ID },
    (async () => new Response(JSON.stringify({ unexpected: true }), { status: 200 })) as typeof fetch,
  );
  assert.deepEqual(malformed, { ok: false, weather: null });
});

/** Minimal stand-in for Cloudflare's Cache API, honouring Cache-Control max-age. */
class MemoryCache {
  private entries = new Map<string, { body: string; status: number; headers: Headers; expires: number }>();

  async match(req: Request): Promise<Response | undefined> {
    const entry = this.entries.get(req.url);
    if (!entry || entry.expires <= Date.now()) return undefined;
    return new Response(entry.body, { status: entry.status, headers: entry.headers });
  }

  async put(req: Request, res: Response): Promise<void> {
    const ttl = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1] ?? 0);
    const body = await res.clone().text();
    this.entries.set(req.url, {
      body,
      status: res.status,
      headers: new Headers(res.headers),
      expires: Date.now() + ttl * 1000,
    });
  }

  expire(url: string): void {
    const entry = this.entries.get(url);
    if (entry) entry.expires = 0;
  }
}

test('getLive shares one cached snapshot and serves the last good one on failure', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = (globalThis as { caches?: unknown }).caches;
  const cache = new MemoryCache();
  let upstreamCalls = 0;
  let fail = false;

  (globalThis as { caches?: unknown }).caches = { default: cache };
  globalThis.fetch = (async () => {
    upstreamCalls += 1;
    if (fail) return new Response('down', { status: 503 });
    return new Response(JSON.stringify([device]), { status: 200 });
  }) as typeof fetch;

  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext;
  const env = { WXM_CELL_INDEX: '8a2a1072b59ffff', WXM_STATION_ID: STATION_ID } as never;

  try {
    const first = await getLive(env, ctx);
    await Promise.all(pending);
    assert.equal(first.headers.get('x-cache'), 'MISS');
    assert.equal(((await first.json()) as { weather: { temp: number } }).weather.temp, 6.6);

    // Second visitor inside the TTL reuses the cache without calling upstream.
    const second = await getLive(env, ctx);
    assert.equal(second.headers.get('x-cache'), 'HIT');
    assert.equal(upstreamCalls, 1);

    // Fresh entry expires and upstream is down: last-good snapshot is served,
    // marked stale, and retries are throttled by the fresh entry's 15 s TTL.
    cache.expire('https://live.wxm.internal/8a2a1072b59ffff/fresh');
    fail = true;
    const third = await getLive(env, ctx);
    await Promise.all(pending);
    assert.equal(third.headers.get('x-cache'), 'STALE');
    const body = (await third.json()) as { ok: boolean; stale: boolean; weather: { temp: number } };
    assert.equal(body.ok, true);
    assert.equal(body.stale, true);
    assert.equal(body.weather.temp, 6.6);
    assert.equal(upstreamCalls, 2);

    const fourth = await getLive(env, ctx);
    assert.equal(fourth.headers.get('x-cache'), 'HIT');
    assert.equal(upstreamCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete (globalThis as { caches?: unknown }).caches;
    else (globalThis as { caches?: unknown }).caches = originalCaches;
  }
});
