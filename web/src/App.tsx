import { lazy, ReactNode, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { fetchLatest, fetchLive, fetchSeries, LatestResult, LiveResult, Range, SeriesPoint, SeriesResult } from './api';
import { CHARTS } from './metrics';
import { fmtAgo, fmtClock, fmtDay } from './chartData';
import { THEME_COLORS, THEME_STORAGE_KEY, Theme, resolveTheme, toggleTheme } from './theme';

// ECharts is most of the bundle, so keep it out of the initial download. The
// chart wrapper (and the library) load once, in parallel with the first API call.
const TimeChart = lazy(() => import('./TimeChart').then((m) => ({ default: m.TimeChart })));

const RANGES: { id: Range; label: string }[] = [
  { id: 'day', label: 'Day' },
  { id: 'week', label: 'Week' },
  { id: 'month', label: 'Month' },
  { id: 'year', label: 'Year' },
];

/**
 * The range switcher is rendered twice: in the header on desktop and between the
 * live cards and the charts on phones. CSS hides one of them at each breakpoint,
 * so only the visible copy is focusable or exposed to assistive tech.
 */
function RangeTabs({
  range,
  onSelect,
  className,
}: {
  range: Range;
  onSelect: (range: Range) => void;
  className?: string;
}) {
  return (
    <nav className={`tabs${className ? ` ${className}` : ''}`} aria-label="Chart time range">
      {RANGES.map((r) => (
        <button
          key={r.id}
          className={`tab ${r.id === range ? 'tab-active' : ''}`}
          aria-pressed={r.id === range}
          onClick={() => onSelect(r.id)}
        >
          {r.label}
        </button>
      ))}
    </nav>
  );
}

// The cron stores a `/latest` row hourly, so the newest row's age ramps from
// ~5 to ~65 minutes between runs. Flagging offline after 30 minutes made a
// healthy station show "offline" about half the time; match the server's
// 120-minute staleness window instead.
const OFFLINE_AFTER_MS = 120 * 60_000;

function n(v: number | string | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function storedTheme(): string | null {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY);
  } catch {
    return null;
  }
}

function SunIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11Z" />
    </svg>
  );
}

function decorate(points: SeriesPoint[]): SeriesPoint[] {
  let cum = 0;
  return points.map((p) => {
    const mm = n(p.precip_mm);
    // A missing bucket stays missing. Falling back to an instantaneous rate and
    // multiplying it by the bucket width invented rainfall that never fell.
    if (mm === null) {
      return { ...p, _precip_bar: null, _precip_cum: null };
    }
    cum += mm;
    return { ...p, _precip_bar: Number(mm.toFixed(2)), _precip_cum: Number(cum.toFixed(2)) };
  });
}

interface CardProps {
  label: string;
  value: string;
  sub?: string;
  extra?: ReactNode;
}

function Card({ label, value, sub, extra }: CardProps) {
  return (
    <div className="card">
      <div className="card-label">{label}</div>
      <div className="card-value">
        {value}
        {extra}
      </div>
      {sub && <div className="card-sub">{sub}</div>}
    </div>
  );
}

function WindArrow({ deg }: { deg: number | null }) {
  if (deg === null) return null;
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      style={{ transform: `rotate(${deg}deg)`, marginLeft: 6 }}
      role="img"
      aria-label={`wind direction ${Math.round(deg)}°`}
    >
      <path d="M12 3 L16 15 L12 12.5 L8 15 Z" fill="#3d7dd8" />
    </svg>
  );
}

export default function App() {
  const [range, setRange] = useState<Range>('week');
  const [theme, setTheme] = useState<Theme>(() =>
    resolveTheme(storedTheme(), window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false),
  );
  const [latest, setLatest] = useState<LatestResult | null>(null);
  const [live, setLive] = useState<LiveResult | null>(null);
  const [series, setSeries] = useState<SeriesResult | null>(null);
  const [loadingSeries, setLoadingSeries] = useState(false);
  const [seriesUpdatedAt, setSeriesUpdatedAt] = useState<number | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // Incremented once a minute only to re-render the relative "updated" label.
  const [, setLiveAgeTick] = useState(0);

  const loadLatest = useCallback(() => {
    fetchLatest()
      .then((r) => {
        setLatest(r);
        setError(null);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  // Polling a hidden tab still costs D1 reads and WeatherXM-adjacent work, and
  // a forgotten tab on Year is the most expensive case. Skip while hidden and
  // refresh once when the tab becomes visible again.
  useEffect(() => {
    loadLatest();
    const t = setInterval(() => {
      if (!document.hidden) loadLatest();
    }, 5 * 60_000);
    const onVisible = () => {
      if (!document.hidden) loadLatest();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [loadLatest]);

  // Live snapshot: fetched when the page opens and when the tab becomes
  // visible again, never on a timer. The Worker caches it for 60 s, so this
  // costs at most one WeatherXM call per minute per edge location and no D1.
  const loadLive = useCallback(() => {
    fetchLive()
      .then((r) => setLive(r))
      .catch(() => setLive({ ok: false, weather: null }));
  }, []);

  useEffect(() => {
    loadLive();
    const onVisible = () => {
      if (!document.hidden) loadLive();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [loadLive]);

  // "Updated 2 minutes ago" has to keep counting while the page stays open, so
  // re-render once a minute. This is local state only, no network request.
  useEffect(() => {
    const t = setInterval(() => {
      if (!document.hidden) setLiveAgeTick((k) => k + 1);
    }, 60_000);
    return () => clearInterval(t);
  }, []);

  // The series endpoint caches for 5 minutes, so refresh the charts on the same
  // cadence. Without this the charts silently froze until the range changed.
  useEffect(() => {
    const t = setInterval(() => {
      if (!document.hidden) setRefreshTick((k) => k + 1);
    }, 5 * 60_000);
    const onVisible = () => {
      if (!document.hidden) setRefreshTick((k) => k + 1);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoadingSeries(true);
    fetchSeries(range)
      .then((r) => {
        if (!cancelled) {
          setSeries(r);
          setSeriesUpdatedAt(Date.now());
          setError(null);
        }
      })
      .catch((e: Error) => {
        if (!cancelled) setError(e.message);
      })
      .finally(() => {
        if (!cancelled) setLoadingSeries(false);
      });
    return () => {
      cancelled = true;
    };
  }, [range, refreshTick]);

  const points = useMemo(() => (series ? decorate(series.points) : []), [series]);

  const liveWeather = live?.ok && live.weather ? live.weather : null;
  // Live values replace the hourly row for the cards when available. The union
  // shares every field the cards read, so the JSX stays the same.
  const cur = liveWeather ?? latest?.latest ?? null;
  const lastReadingEpoch = liveWeather?.tsEpoch ?? latest?.latest?.tsEpoch ?? null;
  const offline = lastReadingEpoch !== null && Date.now() - lastReadingEpoch > OFFLINE_AFTER_MS;
  const noData = latest !== null && latest.count === 0 && !liveWeather;
  const lastPullEpoch = latest?.lastIngest ? Date.parse(latest.lastIngest) : NaN;

  // Month/Year cover a longer period than the archive does (the Worker only
  // started collecting around 2026-11-30). Say so instead of implying the
  // station measured nothing before that.
  const partial = useMemo(() => {
    if (!series || !latest?.firstTs) return null;
    const first = Date.parse(`${latest.firstTs.replace(' ', 'T')}Z`);
    if (!Number.isFinite(first)) return null;
    if (first <= series.periodStart + 86_400_000) return null;
    return `Partial ${range}: archive starts ${fmtDay(first, series.timeZone, series.tzOffset)}`;
  }, [series, latest, range]);

  const station = latest?.station ?? 'Weather Station';

  useEffect(() => {
    document.title = `${station} · Weather`;
  }, [station]);

  // `theme-init.js` already set the first paint; this keeps the document in
  // sync on toggle and updates the browser chrome colour.
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', THEME_COLORS[theme]);
  }, [theme]);

  const flipTheme = () => {
    const next = toggleTheme(theme);
    setTheme(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Storage disabled: the choice still applies for this page load.
    }
  };

  return (
    <div className="page">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="header">
        <div>
          <h1>{station}</h1>
          <div className="muted">
            {latest?.location ? `${latest.location} · ` : ''}
            {lastReadingEpoch !== null ? `Updated ${fmtAgo(lastReadingEpoch)}` : 'Waiting for the first reading'}
            {Number.isFinite(lastPullEpoch) ? ` · pulled ${fmtAgo(lastPullEpoch)}` : ''}
          </div>
        </div>
        <div className="header-right">
          {offline ? (
            <span className="badge badge-offline">station offline</span>
          ) : liveWeather ? (
            <span className={`badge ${live?.stale ? 'badge-offline' : 'badge-ok'}`}>
              {live?.stale ? 'cached' : 'live'}
            </span>
          ) : latest?.latest ? (
            <span className="badge badge-ok">hourly</span>
          ) : null}
          <RangeTabs range={range} onSelect={setRange} className="tabs-header" />
          <button
            type="button"
            className="theme-toggle"
            onClick={flipTheme}
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
          >
            {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
          </button>
        </div>
      </header>

      <main id="main">
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}

        <div className="statusline muted" aria-live="polite">
          {partial ? <span className="coverage">{partial}</span> : null}
          {seriesUpdatedAt
            ? `Charts updated ${fmtClock(seriesUpdatedAt, series?.timeZone ?? null, series?.tzOffset ?? 0)}`
            : ''}
          {loadingSeries && series ? ' · refreshing…' : ''}
        </div>

        {noData && (
          <div className="setup">
            <h2>No data yet</h2>
            <p>
              The Worker pulls from the WeatherXM Pro API once an hour. WeatherXM only exposes the last 7 days
              of history, so backfill at most 6 days and let the Worker accumulate the rest:
            </p>
            <pre>curl -X POST "https://YOUR-WORKER/api/admin/backfill?days=6" -H "Authorization: Bearer $ADMIN_TOKEN"</pre>
            <p className="muted">See README.md for the full setup.</p>
          </div>
        )}

        {cur && (
          <section className="cards">
            <Card
              label="Temperature"
              value={`${fmt1(cur.temp)} °C`}
              sub={`feels ${fmt1(cur.feels_like)}° · dew ${fmt1(cur.dew_point)}°`}
            />
            <Card label="Humidity" value={`${fmt0(cur.humidity)} %`} />
            <Card
              label="Wind"
              value={`${fmt1(cur.wind_speed)} m/s`}
              sub={`gusts ${fmt1(cur.wind_gust)} m/s`}
              extra={<WindArrow deg={cur.wind_dir} />}
            />
            <Card label="Pressure" value={`${fmt1(cur.pressure)} hPa`} />
            {liveWeather && liveWeather.rain_today !== null ? (
              <Card
                label="Rain today"
                value={`${fmt2(liveWeather.rain_today)} mm`}
                sub={liveWeather.condition ?? undefined}
              />
            ) : (
              <Card
                label="Precipitation"
                value={`${fmt2(cur.precip_rate)} mm/h`}
                sub={cur.condition ?? undefined}
              />
            )}
            <Card label="UV index" value={fmt1(cur.uv_index)} />
            <Card label="Solar" value={`${fmt0(cur.solar_irradiance)} W/m²`} />
            <Card
              label="Cloud cover"
              value={`${fmt0(latest?.cloudCoverDerived)} %`}
              sub="derived from solar irradiance"
            />
          </section>
        )}

        <RangeTabs range={range} onSelect={setRange} className="tabs-inline" />

        <section
          className={`charts ${loadingSeries ? 'loading' : ''}`}
          aria-label="Weather charts"
          aria-busy={loadingSeries}
        >
          <Suspense fallback={<div className="charts-loading">Loading charts…</div>}>
            {CHARTS.map((c) => (
              <div className="chart-box" key={c.id}>
                <h2 className="chart-title">
                  {c.title}
                  {c.unit ? <span className="muted"> ({c.unit})</span> : null}
                  {c.note ? <span className="chart-note">{c.note}</span> : null}
                </h2>
                <TimeChart
                  def={c}
                  points={points}
                  bucketMinutes={series?.bucketMinutes ?? 5}
                  timeZone={series?.timeZone ?? null}
                  tzOffset={series?.tzOffset ?? 0}
                  theme={theme}
                />
              </div>
            ))}
          </Suspense>
        </section>
      </main>
    </div>
  );
}

function fmt0(v: number | null | undefined): string {
  return v === null || v === undefined ? '–' : String(Math.round(v));
}

function fmt1(v: number | null | undefined): string {
  return v === null || v === undefined ? '–' : v.toFixed(1);
}

function fmt2(v: number | null | undefined): string {
  return v === null || v === undefined ? '–' : v.toFixed(2);
}
