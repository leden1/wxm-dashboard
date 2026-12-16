# wxm — WeatherXM station dashboard

[![CI](https://github.com/leden1/wxm-dashboard/actions/workflows/ci.yml/badge.svg)](https://github.com/leden1/wxm-dashboard/actions/workflows/ci.yml)

Self-contained weather dashboard on the Cloudflare **free tier**: a Worker
pulls the WeatherXM **Pro API** on an hourly cron into a D1 (SQLite) database,
and serves a React + ECharts site with day/week/month/year charts of every
logged value. The cards at the top add an on-demand **live snapshot** from the
public explorer feed (fetched on page open, 60 s edge cache, no D1 and no Pro
quota), while the charts stay on the hourly archive.

**Live:** <https://396004.xyz> — the Worker is attached to the apex through a
Worker route, `www.396004.xyz` is a custom domain, and the old
`wxm-worker.wxm-worker.workers.dev` address 308-redirects to it.

```
wxm/
├── worker/   Cloudflare Worker: cron ingestion, JSON API, static assets
└── web/      React + Vite + ECharts dashboard (builds into worker/dist)
```

## How it works
- WeatherXM never pushes data to your server, so the Worker *pulls*. Each cron
  run does exactly two kinds of request:
  - `GET /api/stations/{deviceId}/latest` — the current reading, every run, so
    the dashboard is never more than an hour behind;
  - `GET /api/stations/{deviceId}/history?start=YYYY-MM-DD&end=YYYY-MM-DD` —
    at most **one day** per run, walking a `history_next_day` pointer stored in
    `settings`, so complete days are filled in at 1-minute resolution.
- Upsert (`ON CONFLICT(ts) DO UPDATE SET col = COALESCE(excluded.col, col)`)
  on the timestamp primary key makes re-pulls free of duplicates and lets a
  sparse `/latest` row be completed by the later 1-minute history row. This is
  what makes catch-up after an outage safe.
- After rows land, the run rebuilds the UTC-hour aggregates in `hourly_rollups`
  for every hour it touched. `range=week|month|year` reads those instead of
  scanning the 1-minute archive, then regroups the UTC hours into station-local
  buckets using the IANA zone in `WXM_TZ`, so day boundaries stay correct across
  DST. `range=day` is the current **station-local day** (local midnight to now)
  in hourly buckets, aggregated from raw rows with each row's own offset; zones
  whose offset is not a whole hour still use raw SQL. Hourly buckets match the
  current day's hourly sampling (complete history days are 1-minute, so they
  are averaged).
- Rainfall comes from the station's monotonic `precipitation_accumulated`
  counter: each bucket reports the rise between accumulator readings. The
  instantaneous `precipitation_rate` is stored but **never** multiplied by a
  bucket width (a sparse one-minute sample is not an hour of rain). When the
  accumulator is missing across an interval — or the counter resets — the
  rainfall for that interval is `null`, so the chart shows a gap rather than
  pretending it was dry. The first bucket of a window is also `null` when there
  is no reading just before it to use as a baseline.
- The Pro API key stays server-side (secret); the site only calls `/api/*`.
- WeatherXM only serves a **rolling ~7 day** history window, so this app is the
  archive: everything older than that lives in D1, and gaps left by a longer
  outage cannot be recovered (the run logs a warning and skips ahead).

### Verified Pro API behaviour (Dec 2026)
| Behaviour | Detail |
|---|---|
| Station address | `deviceId` = **UUID v1**, not the friendly name. Resolve it with `GET /api/stations` (returns `{id, name, ...}` for every station your account can see). |
| History params | `start` **and** `end` are both required and **inclusive**; `from`/`to` are rejected. |
| Response shape | Array of per-day wrappers: `{ date, health, location, observations: [...] }` (~400 KB and ~1440 observations per day). |
| Field naming | `/latest` was always snake_case (`precipitation_accumulated`, `wind_speed`, …). History used camelCase (`rainAccumulation`, `windSpeed`, …) until **2026-12-06**, then switched to snake_case. `mapHistory()` reads both spellings, so an API rename cannot silently blank the archive again. |
| Resolution | **1 minute** per observation on complete history days; the current day only has the hourly `/latest` samples until it is archived. |
| Same day | `start`/`end` in today's date answers `404 Data not found`; a day is only served once complete. The code only asks for days up to station-local *yesterday*. |
| Older than ~7 days | `400 Requested day is over limit` on the Pro Personal plan. |
| Quota | 1,000 calls/station per quota window (the API has advertised a 30-day reset via `x-ratelimit-reset: 2592000`). Steady state is one `/latest` per hourly run plus one history day per day (~775 in a 31-day month), inside the quota. A `404`/`5xx` history day is retried after 3 h instead of every hour, and `/api/health` exposes a calendar-month `apiCallsThisMonth` counter as an early warning. |

## Prerequisites
- A [WeatherXM Pro](https://weatherxm.com) account with your station claimed
  → generate an API key, then resolve the station `deviceId` as above.
- A free Cloudflare account, Node 20.19+, `npx wrangler`.
- D1 free-plan limits: 100k rows written/day, 500 MB per DB. One hour of cron
  writes ~1440 rows, so there is a lot of headroom.
- If npm blocks install scripts (esbuild/workerd): `npm install-scripts approve <pkg> && npm rebuild <pkg>` in each package.

## Local development
```bash
cd worker && npm install && cd ../web && npm install

cd ../worker
npx wrangler d1 create wxm          # put the database_id into wrangler.jsonc
npm run db:apply:local              # local schema
cp .dev.vars.example .dev.vars      # WXM_API_KEY, WXM_STATION_ID (deviceId), ADMIN_TOKEN
npx wrangler dev --test-scheduled   # http://localhost:8787
curl -X POST localhost:8787/__scheduled   # fire the cron by hand
```
Run the web UI against it: `cd ../web && npm run dev` (proxies `/api`).
No key yet? `npm run seed` generates demo data into the **local** D1.

## Tests
```bash
npm test            # from the repo root, or `npm test` in worker/ or web/
npm run typecheck    # both packages
```
The suite uses Node's built-in test runner; `scripts/test.mjs` bundles the
TypeScript tests with the esbuild already installed in `worker/`, so there are no
extra dependencies. It covers DST bucketing (spring-forward and fall-back days),
station-time chart labels, accumulator rainfall (including gaps and resets), the
camelCase/snake_case history mapping, the clear-sky/cloud-cover model, the
per-hour UTC-offset cache (including a fractional-offset zone whose DST
transition falls inside a UTC hour), the canonical edge-cache keys, and the
history retry backoff. CI runs the same commands plus a web build and
`wrangler deploy --dry-run`.

## Deploy

Run Wrangler **from `worker/`**. Never from the repo root: without a root
`wrangler.jsonc`, Wrangler scaffolds one and deploys `web/` as a separate
assets-only Worker named `wxm`.

```bash
cd worker
npm run db:apply                    # schema against the remote D1
npx wrangler secret put WXM_API_KEY
npx wrangler secret put ADMIN_TOKEN
# Private station details are secrets too, so they never land in the repo:
npx wrangler secret put WXM_STATION_ID   # Pro API deviceId (UUID v1)
npx wrangler secret put WXM_STATION_LAT  # exact coordinates, for cloud cover
npx wrangler secret put WXM_STATION_LON
npx wrangler secret put WXM_CELL_INDEX   # H3 cell of the public explorer page
npx wrangler secret list            # confirm all six are actually there
# wrangler.jsonc: database_id, WXM_STATION_NAME + WXM_STATION_LOCATION (public
#   display; use a broad region such as "Croatia", never a street address),
#   WXM_TZ (IANA zone, e.g. Europe/Zagreb), WXM_TZ_OFFSET (fallback minutes),
#   WXM_CANONICAL_HOST (public hostname), and the route/custom-domain entries
npx wrangler deploy                 # must print: schedule: 0 * * * *
npm run backfill                    # one day per call; repeat to fill the window
npx wrangler tail                   # watch the hourly ingest log lines
```

`WXM_CELL_INDEX` is optional: without it `/api/live` answers `ok:false` and the
page keeps using the hourly row. It is a secret because the cell narrows the
location to roughly 5 km²; the device ID and exact coordinates never travel to
the browser.

### Custom domain

`396004.xyz` must be an active zone in the **same Cloudflare account** as the
Worker. Two entries in `wrangler.jsonc` attach it:

- `396004.xyz/*` — a **Worker route**. Use this when the apex already has
  (legacy) proxied DNS records; a Workers *custom domain* refuses to overwrite
  them. The route wins over the old origin, so no DNS deletion is required.
- `www.396004.xyz` — a **custom domain**; Cloudflare creates its DNS record and
  certificate automatically.

`WXM_CANONICAL_HOST` makes `www.396004.xyz` and every `*.workers.dev` request
308-redirect to the apex (308 preserves admin POST bodies). If the zone is still
behind a **Cloudflare Access** application, remove it first — Access is evaluated
before Worker routes and will serve its login page instead of the dashboard.

`npm run backfill` fills **one** history day per invocation (free-plan Workers
allow 50 D1 queries per request; one 1-minute day needs about 30), so repeat it
until `stoppedReason` is `null`. A non-null `stoppedReason` means more days
remain (`max-days`), the boundary day is not published yet (`not-published`), the
recorded backoff is still active (`backoff`), or a real error occurred. Manual
runs deliberately ignore the 3 h backoff.

## API
| Route | Purpose |
|---|---|
| `GET /api/series?range=day\|week\|month\|year` | chart-ready series: current station-local day from midnight to now (1 h buckets) / 7-day 1 h / 31-day 1 h / 366-day buckets; includes `periodStart`, `tzOffset` and `timeZone` for station-local labels; rainfall is `null` where unknown |
| `GET /api/latest` | newest observation, row count, `lastIngest`, `lastRowWritten`, plus public `station` and broad `location` names |
| `GET /api/live` | on-demand snapshot from the **public** WeatherXM explorer API: `weather` (station-time `ts`, `tsEpoch`, values, `rain_today` in mm since local midnight) plus `stale:true` when the feed is down. Reduced to weather fields — no device ID, coordinates or address |
| `GET /api/health` | `ok` is derived from data staleness (≤120 min), plus `lastObs`, `lastIngestAt`, `historyNextDay`, `historyRetryAfter`, `apiCallsThisMonth`/`apiCallMonthlyLimit`, and the same public `station`/`location` (no device ID) |
| `POST /api/admin/ingest` | one cron run now (Bearer `ADMIN_TOKEN`) |
| `POST /api/admin/backfill` | fill **one** whole day, oldest-first; call repeatedly to resume |

`/api/health` deliberately reports `ok:false` while the station feed is stale —
a Worker that keeps firing its cron but cannot reach WeatherXM is not healthy.

Edge caching is keyed only by the parameters that change a response (for
`/api/series`, just `range`), so a crawler cannot force a D1 scan with `?cb=...`.
TTLs follow how often the data moves: `day`/`week` 300 s, `month` 900 s, `year`
3600 s, `/api/latest` and `/api/health` 60 s. The web client also pauses its
5-minute refresh while the tab is hidden, and `web/public/robots.txt` disallows
crawlers entirely. `range=year` never falls back to scanning a year of raw rows
if `hourly_rollups` is empty; it returns an empty chart until the cron seeds it.

### Live cards

The eight cards at the top are a **display-only** snapshot fetched when the page
opens (and again when the tab becomes visible) — there is no polling timer. The
Worker proxies the **public, keyless** WeatherXM explorer API
(`/api/v1/cells/<cell>/devices`), keeps it at most 60 s in the edge cache, and
never writes it to D1. Consequences:

- The Pro API quota (1,000 calls/station/month) is untouched.
- Upstream traffic is capped at roughly one call per minute per active edge
  location, regardless of visitor count; the station itself publishes about
  every 5–6 minutes, so nothing is lost by the 60 s cache.
- Failures are cached for 15 s and the last good snapshot is kept for a day and
  served with `stale:true`; with no snapshot the page silently falls back to the
  hourly row and the header timestamp follows that row.
- The response is filtered to weather fields (`extractLive`), so the device ID,
  cell centre, address and photo/wallet metadata cannot reach the browser.
- Rain is labelled **Rain today** and comes from `precipitation_accumulated`
  (mm since local midnight), which is a different quantity from the hourly
  `precip_accum` deltas in the charts; the two are never mixed.

Every response (API and static assets) carries a CSP, HSTS, `nosniff`,
frame/referrer and permissions policy. The dashboard lazy-loads ECharts into a
separate chunk, labels each chart for screen readers, and has a skip link and
visible keyboard focus. It follows the OS light/dark preference on first visit;
the header toggle stores an explicit choice in `localStorage`, and charts redraw
with matching axis/tooltip colours. `web/public/theme-init.js` sets the theme
before first paint (an external script, so the `script-src 'self'` CSP holds).
`LICENSE` is MIT.

## Updating
- Pro API schema changes → fix `mapLatest()` / `mapHistory()` in
  `worker/src/ingest.ts`; `ingest.test.ts` pins both field spellings.
- Chart metrics → `web/src/metrics.ts` only.
