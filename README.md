# wxm — WeatherXM station dashboard

Self-contained weather dashboard on the Cloudflare **free tier**: a Worker
pulls the WeatherXM **Pro API** on an hourly cron into a D1 (SQLite) database,
and serves a React + ECharts site with day/week/month/year charts of every
logged value.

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
  DST. `range=day` (5-minute buckets) aggregates raw rows with each row's own
  offset; zones whose offset is not a whole hour still use raw SQL.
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
| Resolution | **1 minute** per observation. |
| Same day | `start`/`end` in today's date answers `404 Data not found`; a day is only served once complete. The code only asks for days up to station-local *yesterday*. |
| Older than ~7 days | `400 Requested day is over limit` on the Pro Personal plan. |
| Quota | ~1000 calls/station/month → an hourly cron (≤2 calls/run) fits at ~720/month; a 5-minute cron would exhaust the quota in days. |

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
station-time chart labels, and the clear-sky/cloud-cover model. CI runs the same
commands plus a web build and `wrangler deploy --dry-run`.

## Deploy
```bash
cd worker
npm run db:apply                    # schema against the remote D1
npx wrangler secret put WXM_API_KEY
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret list            # confirm both are actually there
# wrangler.jsonc: database_id, WXM_STATION_ID (deviceId),
#   WXM_TZ (IANA zone, e.g. Europe/Zagreb), WXM_TZ_OFFSET (fallback minutes)
cd ../web && npm run build && cd ../worker   # vite writes into worker/dist
npx wrangler deploy                 # must print: schedule: 0 * * * *
npm run backfill -- 6               # fill the available history window
npx wrangler tail                   # watch the hourly ingest log lines
```
`npm run backfill` fills at most 6 history days per invocation (default 3; each
history day is a ~400 KB fetch), so repeat it until `stoppedReason` is `null`.
A non-null `stoppedReason` means more days remain (`max-days`), the boundary day
is not published yet (`not-published`), or a real error occurred.

## API
| Route | Purpose |
|---|---|
| `GET /api/series?range=day\|week\|month\|year` | chart-ready series: 5 min / 1 h / 1 h / 1 day buckets; includes `tzOffset` and `timeZone` for station-local labels |
| `GET /api/latest` | newest observation, row count, `lastIngest`, `lastRowWritten` |
| `GET /api/health` | `ok` is derived from data staleness (≤120 min), plus `lastObs`, `lastIngestAt`, `historyNextDay` |
| `POST /api/admin/ingest` | one cron run now (Bearer `ADMIN_TOKEN`) |
| `POST /api/admin/backfill?days=N` | fill whole days, oldest-first; default 3, max 6 per call |

`/api/health` deliberately reports `ok:false` while the station feed is stale —
a Worker that keeps firing its cron but cannot reach WeatherXM is not healthy.

Every response (API and static assets) carries a CSP, HSTS, `nosniff`,
frame/referrer and permissions policy. The dashboard lazy-loads ECharts into a
separate chunk, labels each chart for screen readers, and has a skip link and
visible keyboard focus. `LICENSE` is MIT.

## Updating
- Pro API schema changes → fix `mapObservation()` in `worker/src/ingest.ts`.
- Chart metrics → `web/src/metrics.ts` only.
