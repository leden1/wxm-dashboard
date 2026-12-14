# wxm worker

Cloudflare Worker (free plan): WeatherXM Pro ingestion + JSON API + static assets.

## Files
- `wrangler.jsonc` — D1 binding (`DB`), cron trigger, routes/custom domains, vars.
  Keep this file **alone**: a `wrangler.toml` next to it makes `wrangler deploy` fail.
  `396004.xyz/*` is a Worker route (so it works even though the apex has a legacy
  proxied DNS record), `www.396004.xyz` is a custom domain, and
  `WXM_CANONICAL_HOST` makes both `www` and `*.workers.dev` 308-redirect to the apex.
- `schema.sql` — `observations` (UTC timestamps, PK = `ts`) + `settings`
  (ingestion bookkeeping: `history_next_day`, `last_ingest*`).
- `src/ingest.ts` — Pro API fetch, mapping of the two different response shapes,
  upsert dedupe, day-by-day backfill pointer.
- `src/queries.ts` — 5 min / hourly / daily aggregation, station-timezone bucketing.
- `src/live.ts` — `/api/live` snapshot from the public, keyless explorer API,
  edge-cached for 60 s with a one-day last-good fallback; filters out the device
  ID, coordinates and address.
- `src/http.ts` — shared `json()` response and security-header helpers.
- `src/index.ts` — `/api/*` routes, `/api/health`, admin routes, cron handler, SPA fallback.
- `scripts/admin-call.mjs` — CLI for the admin endpoints (`npm run ingest`, `npm run backfill`).
- `scripts/gen-fixture.mjs` — deterministic demo data (no API calls).

## Local dev
```bash
npm install
npm run dev                                   # http://localhost:8787 (uses local D1 + .dev.vars)
```
`.dev.vars` (gitignored) needs `WXM_API_KEY`, `WXM_STATION_ID`, `ADMIN_TOKEN`
(see `.dev.vars.example`); `WXM_STATION_LAT`/`WXM_STATION_LON` are optional and
only enable the derived cloud-cover metric, and `WXM_CELL_INDEX` is optional and
enables `/api/live` (public explorer snapshot; no Pro quota used). Create the
local database with `npm run db:apply:local` (`--local`, not `db:apply` which
targets production).

Trigger the cron handler against the **real** API:
```bash
npx wrangler dev --test-scheduled --ip 127.0.0.1 --port 8787
curl -X POST http://127.0.0.1:8787/__scheduled
```
Wrangler's own `POST /cdn-cgi/local/scheduled` returns 400 — use `/__scheduled`.
**Each hit costs 2 real Pro API calls** (1 `/latest` + 1 history day), so stop the
dev server when you are done. `wrangler dev` does not reliably hot-reload `src/`,
restart it after edits.

Demo data without touching the API:
```bash
npm run seed        # scripts/gen-fixture.mjs -> fixtures/sample.sql -> local D1
```

## Deploy
```bash
npx wrangler d1 create wxm                    # copy database_id into wrangler.jsonc
npm run db:apply:remote                       # schema on production D1
npx wrangler secret put WXM_API_KEY
npx wrangler secret put ADMIN_TOKEN           # admin routes answer 401 while unset
# Private values stay out of the repo:
npx wrangler secret put WXM_STATION_ID        # Pro API deviceId (UUID v1)
npx wrangler secret put WXM_STATION_LAT       # exact coordinates, for cloud cover
npx wrangler secret put WXM_STATION_LON
npx wrangler secret put WXM_CELL_INDEX        # optional: H3 cell for /api/live
npm run build                                 # ../web -> ./dist (served as assets)
npx wrangler deploy > /tmp/deploy.log 2>&1    # do not pipe this into head/tail: SIGPIPE aborts it
```
Verify:
```bash
curl -s https://<worker>/api/health | jq
npm run ingest                                # one run now (latest + next history day)
npm run backfill                              # one history day per call; repeat to resume
```
`wrangler deploy` prints `schedule: 0 * * * *` — confirm it.

## Notes (all verified against the live API, Dec 2026)
- Quota: **1000 calls / station / 30 days** (seen once as `x-ratelimit-limit: 1000` /
  `x-ratelimit-reset: 2592000`; later responses omit those headers, so budget from the plan,
  not from the headers).
  Cron is hourly (`0 * * * *`): 1 `/latest` + 1 history day per run ≈ 750 calls/month.
  A 5-minute cron would exhaust the month in days — do not "improve" the cadence.
- History window is rolling: `today-6 … today-1`. `today` returns 404 `Data not found`
  (a day is published once complete), older days return 400 `Requested day is over limit`.
  `runIngest` keeps the oldest unfilled day in `settings.history_next_day` and skips ahead
  with a warning if an outage pushed it out of the window.
- `/latest` and `/history` differ: snake_case + ISO-UTC timestamps vs camelCase +
  station-local timestamps with `utcOffset`. `toIsoUtc()` handles both; rows are upserted
  with `COALESCE` so the sparse `/latest` row never freezes out the 1-minute history row.
- D1 rejects statements with more than ~100 bound parameters, so inserts use
  5 rows/statement (`MAX_BIND_PARAMS`) grouped 10 statements per `DB.batch()`.
- `WXM_STATION_ID` must be the Pro API **deviceId (UUID v1)** from `GET /api/stations`;
  the friendly name (`WXM_STATION_NAME`) is display only. Store the deviceId and
  the exact `WXM_STATION_LAT`/`LON` as Worker secrets, not `wrangler.jsonc` vars.
- Timestamps are stored UTC; `WXM_TZ_OFFSET` (or `settings.tz_offset`) sets chart day
  boundaries.
