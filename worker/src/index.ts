import { getLatest, getSeries, isRange } from './queries';
import type { Range } from './queries';
import { runIngest, getSettings, setSetting } from './ingest';
import { stationPos } from './solar';
import type { Env } from './types';

/** Cron runs hourly, so anything older than this means ingestion is broken. */
const CRON_STALE_MINUTES = 75;
/** The newest stored observation should be within the plan's reporting lag. */
const DATA_STALE_MINUTES = 120;

/**
 * Headers applied to every response, including static assets. The CSP allows
 * inline styles because ECharts writes style attributes; scripts stay same-origin.
 */
const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; " +
    "img-src 'self' data:; font-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self'; connect-src 'self'; form-action 'self'",
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

function withSecurityHeaders(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) out.headers.set(name, value);
  return out;
}

function json(data: unknown, status = 200): Response {
  return withSecurityHeaders(
    new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    }),
  );
}

/** Accepts both D1 datetime strings (UTC) and ISO timestamps from settings. */
function minutesAgo(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const iso = ts.length === 19 ? `${ts.replace(' ', 'T')}Z` : ts;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? (Date.now() - ms) / 60_000 : null;
}

async function healthData(env: Env) {
  const s = await getSettings(env, [
    'last_ingest',
    'last_ingest_trigger',
    'last_ingest_ok',
    'last_ingest_error',
    'history_next_day',
  ]);
  const data = await getLatest(env);
  const ingestAge = minutesAgo(s.last_ingest);
  // Data age is measured against the newest *stored row*: a cron that keeps
  // firing but fails to fetch anything must look unhealthy, not healthy.
  const dataAge = minutesAgo(data.latest?.ts ?? null);
  const errors: string[] = [];

  if (ingestAge === null) errors.push('ingestion has never run');
  else if (ingestAge > CRON_STALE_MINUTES) {
    errors.push(`last ingest ${Math.round(ingestAge)} min ago (cron interval is 60 min)`);
  }
  if (s.last_ingest_ok === '0') errors.push(`last ingest failed: ${s.last_ingest_error || 'unknown error'}`);
  if (data.latest === null) errors.push('no observations stored');
  else if (dataAge !== null && dataAge > DATA_STALE_MINUTES) {
    errors.push(`newest observation is ${Math.round(dataAge)} min old`);
  }

  return {
    ok: errors.length === 0,
    now: new Date().toISOString(),
    station: env.WXM_STATION_NAME ?? null,
    location: env.WXM_STATION_LOCATION ?? null,
    // Cloud cover is modelled from solar irradiance, which needs the station
    // position: report the mode so a missing var is visible instead of showing up
    // as an inexplicably empty chart.
    cloudCover: stationPos(env.WXM_STATION_LAT, env.WXM_STATION_LON)
      ? 'derived from solar irradiance'
      : 'unavailable: set WXM_STATION_LAT and WXM_STATION_LON',
    rows: data.count,
    lastObs: data.latest?.ts ?? null,
    lastObsAgeMinutes: dataAge === null ? null : Math.round(dataAge),
    lastIngestAt: s.last_ingest,
    lastIngestAgeMinutes: ingestAge === null ? null : Math.round(ingestAge),
    lastIngestTrigger: s.last_ingest_trigger,
    lastIngestOk: s.last_ingest_ok,
    historyNextDay: s.history_next_day,
    errors,
  };
}

/** Bearer-token check for the admin routes. */
async function authorized(req: Request, env: Env): Promise<boolean> {
  const token = env.ADMIN_TOKEN;
  if (!token) return false; // admin disabled until a token is configured
  const header = req.headers.get('authorization') ?? '';
  const candidate = header.startsWith('Bearer ') ? header.slice(7) : (req.headers.get('x-admin-token') ?? '');
  if (!candidate) return false;
  // Compare fixed-length digests in constant time so neither an early exit nor
  // a length mismatch reveals any information about the token.
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(candidate)),
    crypto.subtle.digest('SHA-256', enc.encode(token)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

/**
 * Record a crash in `settings` so /api/health reports it, then rethrow. Used by
 * both the cron and the admin routes; previously only the cron path recorded
 * failures, so a crash during a manual ingest left health looking healthy.
 */
async function runIngestSafe(
  env: Env,
  maxDays: number,
  trigger: 'cron' | 'manual',
): Promise<Awaited<ReturnType<typeof runIngest>>> {
  try {
    return await runIngest(env, maxDays, trigger);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[ingest:${trigger}] CRASHED: ${message}`, e instanceof Error ? e.stack : '');
    try {
      await setSetting(env, 'last_ingest', new Date().toISOString());
      await setSetting(env, 'last_ingest_trigger', trigger);
      await setSetting(env, 'last_ingest_ok', '0');
      await setSetting(env, 'last_ingest_error', `crash: ${message}`.slice(0, 500));
    } catch {
      console.error(`[ingest:${trigger}] could not record the failure in settings`);
    }
    throw e;
  }
}

/**
 * Shared response cache. `/api/series?range=year|month` aggregates a large slice
 * of the archive and `/api/latest` is polled continuously, so a short edge cache
 * removes most repeat work (and D1 rows read). Only GET responses are cached;
 * admin routes never come through here and stay uncached.
 */
const SERIES_CACHE_SECONDS = 300;
const LIVE_CACHE_SECONDS = 60;

async function cachedJson(
  req: Request,
  ctx: ExecutionContext,
  ttlSeconds: number,
  build: () => Promise<unknown>,
): Promise<Response> {
  if (req.method !== 'GET') return json(await build());
  const cache = caches.default;
  const key = new Request(req.url, { method: 'GET' });
  const hit = await cache.match(key);
  if (hit) {
    const copy = new Response(hit.body, hit);
    copy.headers.set('x-cache', 'HIT');
    return copy;
  }
  const res = json(await build());
  res.headers.set('cache-control', `public, max-age=${ttlSeconds}`);
  res.headers.set('x-cache', 'MISS');
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;

    if (p.startsWith('/api/')) {
      try {
        if (p === '/api/health') {
          return await cachedJson(req, ctx, LIVE_CACHE_SECONDS, () => healthData(env));
        }
        if (p === '/api/latest') {
          return await cachedJson(req, ctx, LIVE_CACHE_SECONDS, () => getLatest(env));
        }

        if (p === '/api/series') {
          const range = url.searchParams.get('range') ?? 'week';
          if (!isRange(range)) return json({ error: `invalid range: ${range}` }, 400);
          return await cachedJson(req, ctx, SERIES_CACHE_SECONDS, () => getSeries(env, range));
        }

        if (p.startsWith('/api/admin/')) {
          if (req.method !== 'POST') return json({ error: 'use POST' }, 405);
          if (!(await authorized(req, env))) return json({ error: 'unauthorized' }, 401);
          if (p === '/api/admin/ingest') return json(await runIngestSafe(env, 1, 'manual'));
          if (p === '/api/admin/backfill') {
            const days = Math.min(Math.max(Number.parseInt(url.searchParams.get('days') ?? '3', 10) || 3, 1), 6);
            return json(await runIngestSafe(env, days, 'manual'));
          }
          return json({ error: 'not found' }, 404);
        }

        return json({ error: 'not found' }, 404);
      } catch (e) {
        console.error(`/api error ${p}:`, e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e));
        return json({ error: 'internal error' }, 500);
      }
    }

    // SPA: hashed assets and index.html come from the static assets binding.
    return withSecurityHeaders(await env.ASSETS.fetch(req));
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runIngestSafe(env, 1, 'cron')
        .then((report) => {
          if (!report.ok) {
            console.error(`[cron] INGEST FAILED: ${report.errors.join('; ')}`);
            return;
          }
          console.log(
            `[cron] ok written=${report.written} days=${report.days.map((d) => `${d.day}:${d.written}`).join(',') || '-'}`,
          );
        })
        .catch(() => {
          // runIngestSafe already logged the crash and recorded it in settings.
        }),
    );
  },
};
