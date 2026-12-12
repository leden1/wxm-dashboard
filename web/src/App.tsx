import { lazy, ReactNode, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { fetchLatest, fetchSeries, LatestResult, Range, SeriesPoint, SeriesResult } from './api';
import { CHARTS } from './metrics';
import { fmtStamp } from './chartData';

// ECharts is most of the bundle, so keep it out of the initial download. The
// chart wrapper (and the library) load once, in parallel with the first API call.
const TimeChart = lazy(() => import('./TimeChart').then((m) => ({ default: m.TimeChart })));

const RANGES: { id: Range; label: string }[] = [
  { id: 'day', label: 'Day' },
  { id: 'week', label: 'Week' },
  { id: 'month', label: 'Month' },
  { id: 'year', label: 'Year' },
];

// The cron stores a `/latest` row hourly, so the newest row's age ramps from
// ~5 to ~65 minutes between runs. Flagging offline after 30 minutes made a
// healthy station show "offline" about half the time; match the server's
// 120-minute staleness window instead.
const OFFLINE_AFTER_MS = 120 * 60_000;

function n(v: number | string | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function decorate(points: SeriesPoint[], bucketMinutes: number): SeriesPoint[] {
  const hours = bucketMinutes / 60;
  let cum = 0;
  return points.map((p) => {
    const mm = n(p.precip_mm);
    const rate = n(p.precip_rate);
    if (mm === null && rate === null) {
      return { ...p, _precip_bar: null, _precip_cum: null };
    }
    const intervalMm = mm ?? (rate ?? 0) * hours;
    cum += intervalMm;
    return { ...p, _precip_bar: Number(intervalMm.toFixed(2)), _precip_cum: Number(cum.toFixed(2)) };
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
  const [latest, setLatest] = useState<LatestResult | null>(null);
  const [series, setSeries] = useState<SeriesResult | null>(null);
  const [loadingSeries, setLoadingSeries] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadLatest = useCallback(() => {
    fetchLatest()
      .then((r) => {
        setLatest(r);
        setError(null);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    loadLatest();
    const t = setInterval(loadLatest, 5 * 60_000);
    return () => clearInterval(t);
  }, [loadLatest]);

  useEffect(() => {
    let cancelled = false;
    setLoadingSeries(true);
    fetchSeries(range)
      .then((r) => {
        if (!cancelled) {
          setSeries(r);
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
  }, [range]);

  const points = useMemo(
    () => (series ? decorate(series.points, series.bucketMinutes) : []),
    [series],
  );

  const offline =
    latest?.latest !== null &&
    latest?.latest !== undefined &&
    Date.now() - latest.latest.tsEpoch > OFFLINE_AFTER_MS;
  const noData = latest !== null && latest.count === 0;

  return (
    <div className="page">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="header">
        <div>
          <h1>Weather Station</h1>
          {latest?.latest && (
            <div className="muted">
              Last reading {fmtStamp(latest.latest.tsEpoch, latest.timeZone ?? null, latest.tzOffset)}
              {latest.lastIngest ? ` · last pull ${latest.lastIngest.slice(5, 16).replace('T', ' ')}` : ''}
            </div>
          )}
        </div>
        <div className="header-right">
          {offline && <span className="badge badge-offline">station offline</span>}
          {!offline && latest?.latest && <span className="badge badge-ok">live</span>}
          <nav className="tabs" aria-label="Chart time range">
            {RANGES.map((r) => (
              <button
                key={r.id}
                className={`tab ${r.id === range ? 'tab-active' : ''}`}
                aria-pressed={r.id === range}
                onClick={() => setRange(r.id)}
              >
                {r.label}
              </button>
            ))}
          </nav>
        </div>
      </header>

      <main id="main">
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}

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

        {latest?.latest && (
          <section className="cards">
            <Card
              label="Temperature"
              value={`${fmt1(latest.latest.temp)} °C`}
              sub={`feels ${fmt1(latest.latest.feels_like)}° · dew ${fmt1(latest.latest.dew_point)}°`}
            />
            <Card label="Humidity" value={`${fmt0(latest.latest.humidity)} %`} />
            <Card
              label="Wind"
              value={`${fmt1(latest.latest.wind_speed)} m/s`}
              sub={`gusts ${fmt1(latest.latest.wind_gust)} m/s`}
              extra={<WindArrow deg={latest.latest.wind_dir} />}
            />
            <Card label="Pressure" value={`${fmt1(latest.latest.pressure)} hPa`} />
            <Card
              label="Precipitation"
              value={`${fmt2(latest.latest.precip_rate)} mm/h`}
              sub={latest.latest.condition ?? undefined}
            />
            <Card label="UV index" value={fmt1(latest.latest.uv_index)} />
            <Card label="Solar" value={`${fmt0(latest.latest.solar_irradiance)} W/m²`} />
            <Card
              label="Cloud cover"
              value={`${fmt0(latest.cloudCoverDerived)} %`}
              sub="derived from solar irradiance"
            />
          </section>
        )}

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
