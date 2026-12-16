# Handoff — 2026-12-16 (Today chart starts at local midnight)

## This round: Today chart from midnight (deployed)

Worker version **`a8c8d7ab-181f-41e2-a465-7e211411a32d`**. `npm test` 48/48, both
typechecks clean, web build clean.

- `range=day` now returns the current **station-local calendar day** (local
  midnight → now) instead of a trailing 24-hour window. The tab is labelled
  **Today** (was **Day**); all other ranges stay trailing windows.
- Added `startOfLocalDayUtc()` in `worker/src/timeZone.ts`, resolving the UTC
  offset at the candidate midnight so DST transition days start at the correct
  local 00:00 boundary. `getSeries()` uses that cutoff for the day raw rows and
  the rainfall accumulator baseline, and reports it as `periodStart`.
- The raw SQL fallback now takes an explicit window start too, so an empty day
  cannot fall back to returning yesterday's 24 hours.
- Day buckets stay hourly (the current day is sampled hourly by `/latest`; an
  archived day is averaged from its 1-minute rows). Chart dimensions, dark mode
  and the 3-column layout are unchanged.
- Tests: added `startOfLocalDayUtc` coverage (winter/summer, spring/fall DST,
  fixed offset) and `test/queries.test.ts` pinning the day cutoff/baseline and
  exclusion of the previous local day.

## Earlier round: on-demand live cards (deployed)

Worker version **`cbe01869-d07c-4419-bb28-2e720f32afad`**. `npm test` 45/45, both
typechecks clean, web build clean.

- New `GET /api/live` fetches a snapshot from the **public, keyless** WeatherXM
  explorer API (`/api/v1/cells/<cell>/devices`) and returns only weather fields:
  no device UUID, cell centre, address, photos or wallet. It is not the Pro API,
  so it does not touch the 1,000 calls/station/month quota and writes nothing to
  D1.
- The cell is the secret `WXM_CELL_INDEX` (set on `wxm-worker`); the existing
  `WXM_STATION_ID` secret selects the station from the cell's device list. A
  single-device cell is accepted when the id is absent, for local dev.
- Caching: 60 s fresh entry, one-day last-good entry, 15 s failure throttle.
  An upstream outage serves the last good snapshot with `stale:true`; with no
  snapshot at all the client silently falls back to the hourly `/api/latest`
  row. Fixed cache keys, so `?cb=...` cannot force an upstream call.
- Frontend fetches live **on mount and on `visibilitychange` only** (no polling
  timer). A local 1-minute tick only re-renders the relative timestamp.
  Header reads `Updated 5 minutes ago`; badge is `live`, `cached`, `hourly` or
  `station offline`. The rain card is labelled **Rain today** and uses
  `precipitation_accumulated` (mm since local midnight); when live is
  unavailable it falls back to the hourly precipitation-rate card.
- `fmtAgo()` in `web/src/chartData.ts` formats minutes/hours/days.
- Exactly **two timestamps** are shown: the header's `Updated X minutes ago`
  (live snapshot) and the status line's `Charts updated X minutes ago` (server
  `lastIngest`, refreshed hourly). The old `Charts updated 20:46` tracked the
  client-side fetch time, so every refresh reset it; that state and the
  duplicate `pulled …` label were removed.

Verified in production and in `wrangler dev`:

```
GET /api/live  → 200, first call x-cache: MISS, next x-cache: HIT
payload        → temp/rain_today/… only; no id, cellCenter, address
320 px + 1200 px → cards render, "Rain today", "Updated 5 minutes ago"
```

Container-cache note: Cloudflare's zone layer serves a 60 s edge HIT and
rewrites the browser TTL to the zone's 4 h Browser Cache TTL. That is harmless
because the client uses `fetch(..., { cache: 'no-store' })`; the edge entry
itself expires after 60 s (confirmed by watching `last-modified` roll over).

## This round: `396004.xyz` custom domain (deployed)

Worker version **`04ad3a36-fe92-405f-ba46-f3e36577ffe9`**. `npm test` 36/36, both
typechecks clean, web build clean.

- The apex `396004.xyz` is attached as a **Worker route** (`396004.xyz/*`, zone
  `396004.xyz`). The domain still has legacy proxied DNS records, which block a
  Workers *custom domain*; a route takes precedence over the old origin and needs
  no DNS deletion.
- `www.396004.xyz` is a **custom domain** — Cloudflare created its DNS record and
  certificate.
- `WXM_CANONICAL_HOST=396004.xyz` makes `www.396004.xyz` and every
  `*.workers.dev` host 308-redirect to the apex (308 keeps admin POST methods).
  `<link rel="canonical">` in `web/index.html` points at the apex.
- `workers_dev` stays enabled as a redirect entry point; preview URLs are off.
- `scripts/admin-call.mjs` now defaults to `https://396004.xyz`.
- `canonicalRedirect()` is unit-tested in `test/canonicalHost.test.ts`.

Verified:

```
GET https://www.396004.xyz/                          → 308 https://396004.xyz/
HEAD https://wxm-worker.wxm-worker.workers.dev/...   → 308 https://396004.xyz/...
```

**Resolved:** the apex used to be behind a leftover **Cloudflare Access**
application (`bijelicco.cloudflareaccess.com`, AUD
`78662d228b13c19ac3d118751ca4c73f5cf0ccb426464300f2e32aafd8d0e0fe`) from the
domain's previous use, which intercepted requests before the Worker and returned
a 302 login page. The user deleted it in the Zero Trust dashboard, and the apex
now serves the dashboard directly:

```
GET https://396004.xyz/            → 200 (dashboard HTML, canonical link present)
GET https://396004.xyz/api/health  → {"ok":true, ...}
GET www / workers.dev              → 308 https://396004.xyz/...
```

Access apps are account-scoped, so the Wrangler OAuth token's empty
`/accounts/:id/access/apps` listing was not evidence that no app existed — the
legacy app lived outside that view. Removal needs the dashboard or a token with
Access + DNS scopes; the current token answers 403 for zone-level Access.

Deploy trap from this round: running `npx wrangler deploy` at the **repo root**
(rather than in `worker/`) makes Wrangler scaffold a root config and publish
`web/` as a separate assets-only Worker named `wxm`. That happened once; the
Worker was deleted immediately and confirmed to contain no secrets (`.dev.vars`
lives under `worker/`, outside the `web/` asset directory). Always deploy from
`worker/`.

## This round: free-plan quota fixes (deployed)

Worker version **`5f2c8c38-2828-44c3-afee-88ca1ae46e4b`** (quota round plus the
mobile layout follow-up below). `npm test` 32/32, both typechecks clean, web
build clean.

What changed and why:

1. **UTC offset memoised per hour** (`timeZone.ts`). `Intl.formatToParts` ran
   once per raw 1-minute row, making `range=day` the CPU hotspot (9–21 ms). The
   cache stores an hour only when its first and last instants share an offset;
   transition hours are recomputed per timestamp, so even fractional-offset zones
   whose DST starts mid-UTC-hour stay exact (tested with `America/St_Johns`).
   Day now needs ~48 `formatToParts` calls instead of ~2,900.
2. **Canonical edge-cache keys** (`cacheKey.ts`). `/api/series` is keyed by
   `range` only, so `?cb=...` can no longer force a D1 scan. TTLs: day/week 300 s,
   month 900 s, year 3600 s (`/api/latest`, `/api/health` stay 60 s). The old
   300 s TTL equalled the client refresh, so nearly every request missed.
3. **Hidden tabs stop polling** (`App.tsx`). Both 5-minute timers skip while
   `document.hidden`, and refresh once on `visibilitychange`.
4. **WeatherXM call counter** (`ingest.ts`). Every dispatched `/latest` or
   `/history` call atomically increments `settings.wxm_calls_YYYY-MM`; failures
   count too. `/api/health` exposes `apiCallsThisMonth` and
   `apiCallMonthlyLimit: 1000`. It is a calendar-month indicator while
   WeatherXM's own limit has been advertised as a 30-day window
   (`x-ratelimit-reset: 2592000`), so treat it as an early warning rather than a
   precise ledger. The counter starts at this deploy (earlier December calls are
   not retroactive), so expect 0–1 right after.
5. **History retry backoff** (`ingest.ts`). A `404` (day not published) or
   `0/5xx` (upstream down) records `history_retry_after = now + 3 h`; the hourly
   cron skips history until then (`stoppedReason: "backoff"`). Manual admin runs
   ignore it, and a caught-up/manual-successful run clears it. Steady state stays
   ~775 calls/month even when a day publishes late.
6. **Backfill capped at one day** (`index.ts`). Free-plan Workers allow 50 D1
   queries per invocation and a 1-minute day needs ~30; `?days=N` was removed.
   Repeat `POST /api/admin/backfill` to advance the pointer day by day.
7. **`robots.txt`** (`web/public/robots.txt`) disallows crawlers. `range=year`
   also refuses the raw-SQL fallback when `hourly_rollups` is empty, because that
   fallback would scan ~500k rows per miss.

Verified in production:

```
GET /api/series?range=day&cb=abc123   → x-cache: MISS
GET /api/series?range=day&cb=zzz999   → x-cache: HIT (different query, same entry)
GET /robots.txt                       → Disallow: /
POST /api/admin/ingest                → ok:true, latest 200, nextDay 2026-12-13
GET /api/health                       → ok:true, apiCallsThisMonth:1,
                                         historyRetryAfter:null, errors:[]
```

Deferred deliberately: `daily_rollups` (would cut year D1 reads/CPU), raw-data
retention (storage grows ~100 MB/year; 500 MB DB cap in ~5 years), and a
fail-closed rewrite of the raw fallback.

### Mobile layout (follow-up, deployed)

The header controls were originally a single 429 px row (badge 45 + gaps + tabs
322 + toggle 38), so on a 320–414 px phone the page widened to 453 px and the
browser zoomed everything out. Phones now use a dedicated layout
(`max-width: 640px`):

- live cards are **two per row** (`.cards` becomes `repeat(2, minmax(0,1fr))`;
  card padding and a `clamp(16px, 4.8vw, 20px)` value font keep “1004.0 hPa”
  inside a 131 px card at 320 px);
- the range tabs sit **below the live cards and directly above the charts**;
- the header keeps only the title/meta, live badge and theme toggle (toggle
  pinned right).

`RangeTabs` is rendered twice — in the header and above the charts — and CSS
hides one copy per breakpoint (`display:none`), so only the visible nav is
focusable/announced. Verified in emulated mobile Chromium at 320/360/390/414 px
against production: `innerWidth === scrollWidth`, two card columns, header tabs
hidden, inline tabs visible with `cardsBottom < tabsTop < chartsTop`, and no
overflowing values or tab labels. 768 px and desktop keep the original header
tabs, inline nav hidden, and the auto-fit card grid.


## Current state (after the 2026-12-13 deploy)

| Thing | State |
|---|---|
| Worker | Deployed `5f2c8c38-2828-44c3-afee-88ca1ae46e4b`. `npm test` 32/32, both typechecks clean, web build clean. |
| Production health | `ok:true`; **18,881 observation rows**; `station:"Beautiful Stone Water"`, `location:"Croatia"`; no `stationId` exposed. `apiCallsThisMonth` starts at the deploy (1 after the verification ingest). |
| Chart ranges | `day` = current **station-local day** (local midnight → now), hourly buckets (the current day is only sampled hourly until archived). `week|month|year` read `hourly_rollups` and regroup UTC hours into station-local buckets. |
| Rainfall | Derived only from accumulator deltas (`MAX(precip_accum) − MIN(...)` / adjacent readings). Missing intervals return `precip_mm:null`, which the chart renders as a gap. Production week/month now total **14.73 mm**, matching the accumulator rise; it used to show 35.57 mm from summing instantaneous rates. |
| Day labels | The Today window is hourly (`MM-DD HH:MM` ticks) and same-day; tooltips use full `YYYY-MM-DD HH:MM` station time. Week/Month/Year labels stay station-local across DST. |
| Charts refresh | `/api/series` is re-fetched every 5 minutes while the tab is visible (paused when `document.hidden`, one refresh on return), and the page shows “Charts updated HH:MM”. Edge TTLs are 300/900/3600 s for day-week/month/year. |
| Quota guards | WeatherXM calls are counted in `settings.wxm_calls_YYYY-MM` and surfaced by `/api/health` (calendar-month indicator; the API advertises a 30-day window); a 404/5xx history day backs off 3 h; admin backfill is one day per call; `robots.txt` disallows crawlers. |
| Partial history | Month/Year show “Partial …: archive starts YYYY-MM-DD” because collection began 2026-11-30, while the range starts earlier. |
| Privacy | Public payloads expose the friendly station name and broad country/region only. The station deviceId and exact coordinates are Worker **secrets** (`wrangler secret put`), never in the repo. |
| Tests / CI | 48 Node tests, including Today's local-midnight cutoff, accumulator gaps/resets, rollup baselines, the history camelCase → snake_case mapping, theme resolution, UTC-offset caching across DST, canonical cache keys, and retry backoff. CI runs on GitHub Actions for every push/PR. |
| Theme | Follows the OS preference on first visit; a header toggle persists light/dark in `localStorage`. `theme-init.js` sets the first paint (CSP-safe external script), and charts re-render with theme-aware axis, grid and tooltip colours. |
| Mobile layout | ≤640px: live cards two per row, range tabs between the live data and the charts, title/badge/theme toggle in the header; no horizontal overflow from 320px up. |
| Git remote | `https://github.com/leden1/wxm-dashboard` (public). |

## What the 2026-12-12 review round changed

1. **Day range**: `RANGES.day.days` 2 → 1, so the window is 24 h (was 47.7 h / 375 points with duplicate `HH:MM` labels). Buckets are hourly, because the current day only has hourly `/latest` samples; 5-minute buckets would have shown isolated dots after midnight and looked like an outage. Day now returns 25 points over exactly 24 h with every metric present.
2. **Rainfall audit**: `precipitation_rate` is an instantaneous mm/h sample, sparse (hourly `/latest` rows), and was multiplied by bucket width — inventing 35.57 mm. All totals now come from `precipitation_accumulated` deltas; `precip_mm` is `null` across gaps/resets. Added `fetchRawBaseline` / `fetchRollupBaseline` so the first in-window delta has a previous reading.
3. **Silent archive blanking**: WeatherXM history switched from camelCase to snake_case on 2026-12-06. `mapHistory()` read only camelCase, so temperature/wind/dew/UV/solar history went null for a week. It now reads both shapes; a regression test pins both. Days 2026-12-06…11 were re-backfilled (8,640 rows) and rollups rebuilt.
4. **Display**: dynamic station title, broad location, partial-history note, chart refresh + updated time, full local date/time in tooltips.
5. **Privacy**: removed `stationId` from `/api/latest` and `/api/health`; added `WXM_STATION_LOCATION` (`Croatia`).

## Dark mode (2026-12-12, after the review round)

- `:root` colours became CSS variables with a `[data-theme='dark']` override; badges, errors, code blocks and coverage notes all follow it.
- `web/public/theme-init.js` resolves saved choice → OS preference before first paint, so there is no flash. It is an external file because the CSP is `script-src 'self'`.
- The header toggle writes `wxm-theme` to `localStorage`; `resolveTheme()`/`toggleTheme()` are pure and covered by three tests.
- ECharts is canvas-based, so `TimeChart` takes a `theme` prop and redraws axis labels, split lines, legend text, tooltips, axis pointer and the data-zoom slider in matching colours.
- Verified headless with emulated `prefers-color-scheme: dark`: body `rgb(15,20,28)`, cards `rgb(22,29,41)`, eight charts, toggle and reload persistence both work. Screenshots checked in light and dark.

---

# Historical handoff — 2026-12-12 (P0 + P2 + hardening)

The sections below are the earlier handoff, kept as history. Some version numbers and
row counts are superseded by the table above.

## State at that point

| Thing | State |
|---|---|
| Worker | Deployed `d0a8da4e-d059-4b84-b4d4-b0589b39c5d7` from commit `a739dd7`. |
| Production health | `ok:true`; **17,419 observation rows**; last cron ran with `lastIngestTrigger:"cron"`, `lastIngestOk:"1"`. |
| Chart ranges | `day` = 5-minute buckets; `week|month|year` read `hourly_rollups` and regroup UTC hours into station-local buckets. `month`/`year` row sums match `observations` exactly. |
| DST | `WXM_TZ=Europe/Zagreb` (IANA) is used for bucket boundaries and axis labels. `WXM_TZ_OFFSET` remains only as a fallback; non-whole-hour zones and the 5-minute range use raw rows. |
| Web | Lazy-loads ECharts in a separate chunk (initial JS **153 kB**, gzip 50 kB; was 729 kB). 8 charts render headless with no console/CSP errors. |
| Hardening | CSP, HSTS, `nosniff`, frame and permissions headers on **every** response; chart aria summaries; skip link + focus styles; MIT `LICENSE`. |
| Tests / CI | `npm test` ran 16 Node tests (DST bucketing, chart labels/gaps, solar/cloud model). `.github/workflows/ci.yml` runs typecheck + tests + web build + `wrangler deploy --dry-run`. |
| Git remote | `https://github.com/leden1/wxm-dashboard` (public); CI runs on each push. |

## State right now

| Thing | State |
|---|---|
| Worker code (`worker/src/*`) | Refactored, `npx tsc --noEmit` clean, **deployed**. Current version `9097bc44-a490-475e-8a84-9d3d13ab1571` (earlier builds: `fabd59a6-246d-4403-aad6-246730d79e1e`, P0 `f71d75fc-7db0-4df2-9662-f071e4fdd17e`). Deploy log is warning-free. |
| Web UI (`web/`) | Built into `worker/dist`, served as Worker assets at `/`. **Renders** — see "Blank-page incident" below (a missing ECharts `GridComponent` used to blank the whole page). |
| Cron | Registered and confirmed in the deploy output: `schedule: 0 * * * *` (was `*/5 * * * *`). It really fires: `lastIngestTrigger: "cron"`, `lastIngestOk: "1"`. |
| Remote D1 `wxm` (`641c253d-d217-409d-9a7a-e35e87731a34`) | **14,497 real rows**, `2026-11-30 00:00:00` … today, ~1440/day for Nov 30 … Dec 09 plus hourly live rows. `settings.history_next_day = 2026-12-10`. Schema unchanged, no migration. |
| Secrets | `WXM_API_KEY`, `ADMIN_TOKEN` set on the Worker. Local copies in `worker/.dev.vars` (gitignored); template in `worker/.dev.vars.example`. |
| `worker/wrangler.jsonc` | Only config file (a `wrangler.toml` must never sit next to it). Dropped the invalid `observability.included_logs` key that made every wrangler run warn. |
| `seed` script | Resolved: `scripts/gen-fixture.mjs` writes `fixtures/sample.sql`, `npm run seed` applies it to the **local** D1. `src/seed.ts` is gone and no longer referenced. |
| Git | First commit made today (repo had 0 commits, still no remote). |

## Production proof (the two P0 acceptance criteria)

Healthy, after `npm run backfill -- 4` filled Dec 06–09 (1440 rows/day, `nextDay` advanced):

```
POST /api/admin/ingest  → ok:true fetched=4320 written=4320 nextDay=2026-12-10 errors=[]
GET  /api/health        → ok:true rows:14497 lastObsAgeMinutes:0 lastIngestTrigger:"cron"
                          lastIngestOk:"1" historyNextDay:"2026-12-10" errors:[]
```

Loud failure, with a deliberately bad `WXM_API_KEY` secret:

```
POST /api/admin/ingest  → ok:False latestStatus:401 written:0
                          errors:["latest: API key is invalid"]
GET  /api/health        → ok:false lastIngestOk:"0"
                          errors:["last ingest failed: latest: API key is invalid"]
```

Note the trap this catches: at that moment the newest stored row was only **1 minute old**,
so a staleness-only health check would have said `ok:true` while ingestion was dead.
The real key was restored from `worker/.dev.vars` and `ok:true` re-confirmed.
**Secret changes take ~2 minutes to reach the running Worker** — the first ingest after
`wrangler secret put` still used the old key.

## Verified against the live Pro API (not from docs)

* `GET /api/stations` → `[{id, name, …}]`; filters/`q` ignored. Stations are addressed by
  **deviceId (UUID v1)**: `00000000-0000-1000-8000-000000000000` ("Beautiful Stone Water").
  The friendly name in `WXM_STATION_NAME` is display-only.
* `GET /api/stations/{id}/latest` → `{observation, health, location}`; `observation.timestamp`
  is **ISO-UTC**, fields **snake_case** (`precipitation_accumulated`; this round found the
  old note saying `rainRate` was wrong for `/latest`), no `cloud_cover` /
  `wind_avg` / `sea_level`.
* `GET /api/stations/{id}/history?start=YYYY-MM-DD&end=YYYY-MM-DD` → array of
  `{date, health, location, observations:[≤1440]}` (≈400 KB/day). Timestamps are **station-local +
  `utcOffset`**, fields were **camelCase** until **2026-12-06**, then switched to
  **snake_case**; `mapHistory()` now accepts both. Inclusive range; **today → 404 `Data not found`**
  (a day is published only once complete), older than the window → **400 `Requested day is over limit`**.
  Window = `today-6 … today-1`, so an outage longer than a week loses days: `runIngest`
  skips ahead with a warning instead of looping.
* Quota: **1000 calls / station / 30 days** (observed once as `x-ratelimit-limit: 1000`,
  `x-ratelimit-reset: 2592000`; later responses omit those headers). Hourly cadence =
  1 `/latest`/run + 1 history day/run ≈ **750/month** ⇒ fits. This round's manual
  ingest/backfill/health work spent tens of calls.
* D1: statements with **> ~100 bound parameters** fail with `too many SQL variables`.
  Working shape: **5 rows/statement** (18 cols), **10 statements per `DB.batch()`**.

## What the code does

`worker/src/ingest.ts`
* `toIsoUtc()` handles **both** timestamp formats (the old single-format parser crashed on
  `/latest`: `unparseable timestamp: 2026-12-06T…Z`).
* `mapLatest()` / `mapHistory()` map the two field namings onto the columns that exist in
  `schema.sql`; `types.ts:ObsRow` is schema-exact; `qod` stores `health.data_quality.score`.
* Upsert, not `INSERT OR IGNORE`: `ON CONFLICT(ts) DO UPDATE SET col = COALESCE(excluded.col, col)`
  so the sparse hourly `/latest` row can never freeze out the richer 1-min history row.
* `runIngest(env, maxDays, trigger)` = 1 `/latest` + at most `maxDays` whole history days,
  oldest-first via `settings.history_next_day`; records `last_ingest{,_trigger,_ok,_error}`.

`worker/src/index.ts`
* `GET /api/health` answers from **data staleness** (120 min), the last-ingest outcome/error
  and the `history_next_day` pointer — never from "a cron ran".
* `POST /api/admin/ingest`, `POST /api/admin/backfill?days=N` (clamped 1–6), bearer
  `ADMIN_TOKEN` compared without an early exit; admin routes answer 401 while unset.
* `scheduled()` logs loudly and **persists crashes to `settings`** so `/api/health` turns red
  even when only the crash path ran.

## Blank-page incident (fixed and deployed 2026-12-10)

The site returned HTTP 200 for `/`, the JS and every API route, but Chromium showed a completely
empty page. Cause: `web/src/TimeChart.tsx` registered ECharts with
`echarts.use([BarChart, LineChart, DataZoomComponent, LegendComponent, TooltipComponent, CanvasRenderer])`
— **`GridComponent` was missing**, so `setOption` failed with

```
[ECharts] Component grid is used but not imported.
Error: xAxis "0" not found   (thrown inside setOption -> React unmounts the whole tree -> blank page)
```

Fix: import/`use` `GridComponent` (and add `GridComponentOption` to the `ComposeOption` union), plus an
`ErrorBoundary` in `web/src/main.tsx` so a render-time throw shows a message instead of a blank screen.
Deployed as version `9097bc44-a490-475e-8a84-9d3d13ab1571`; verified by driving headless Chromium over
CDP: 8 chart canvases at 695x240, cards `5.3 °C | 91 % | 2.0 m/s | 997.5 hPa | 0.00 mm/h | 0.0 | 0 W/m² | – %`.

How to reproduce/diagnose a blank SPA next time (`curl` proves nothing here):

```bash
chromium --headless=new --no-sandbox --disable-gpu --remote-debugging-port=9333 \
  --remote-debugging-address=127.0.0.1 --user-data-dir=/tmp/opencode/chrome-profile about:blank &
node /tmp/opencode/cdp.mjs https://wxm-worker.wxm-worker.workers.dev/   # exceptions + console errors + DOM summary
pkill -f 'remote-debugging-por[t]=9333'
```

The minified production bundle only reports `TypeError: Cannot read properties of undefined (reading 'get')`;
running `npx vite --port 5199` and pointing Chromium at it gives the real (unminified) stack.

## Next steps (in this order)

1. **Done since this handoff** — cloud cover is derived from `solar_irradiance`
   (`cloud_cover_derived`, with a real API value winning if one ever appears);
   unused `*_min`/`*_max` were dropped; precipitation is stored as per-row mm and
   accumulated client-side; `TimeChart` reuses one ECharts instance and uses a
   time axis with explicit gaps; `/api/latest` and `/api/series` are cached;
   history uses station-local dates and skips days the API reports as over-limit;
   `week|month|year` read maintained UTC-hour rollups (`hourly_rollups`).
2. **P2 remaining — done 2026-12-12**: bucket boundaries and chart labels use the
   IANA zone in `WXM_TZ`, so DST transitions no longer shift local days by an
   hour. The raw 5-minute range uses each row's own offset.
3. **Optional hardening — done 2026-12-12**: dependency-free test suite + CI,
   MIT `LICENSE`, security headers, lazy ECharts, accessibility pass.
   Remaining: add a git remote so CI actually runs; optionally add a D1
   integration test against a local database (current tests cover pure logic).
4. `wrangler` 4.166.0 → 4.173.1 is available; upgrade only if something is needed from it.

## Gotchas so we don't lose an hour again

* **Never** pipe `wrangler deploy` through `head` — SIGPIPE aborts the deploy and looks like a failure.
  Redirect to a file and `grep`/`tail` the file.
* `pkill -f '<pattern containing wrangler/dev/port>'` matches the harness's own shell.
  Use `pkill -f 'por[t] 8794'`.
* Local cron test recipe: `npx wrangler dev --test-scheduled --ip 127.0.0.1 --port 8794` then
  `curl -X POST http://127.0.0.1:8794/__scheduled` (wrangler's own `POST /cdn-cgi/local/scheduled` returns 400).
  `wrangler dev` does not reliably hot-reload edits — restart it after changing `src/`.
  **Stop local dev when not testing**: every `__scheduled` hit costs 2 real API calls.
* `wrangler d1 execute --remote` can take several minutes; run it in the background and redirect
  output to a file (its stdout is a JSON array stream, parse with `json.JSONDecoder().raw_decode`).
* Some files report stale (Nov 20) mtimes while their content is current — re-read before "fixing".
* Files that vanished from disk mid-session in earlier rounds: `worker/wrangler.toml`,
  `worker/src/seed.ts`. Re-read before deleting or rewriting anything.
