import type { SeriesPoint } from './api';

export const MINUTE_MS = 60_000;

interface WallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

// Building an Intl formatter is relatively expensive, and every axis tick/tooltip
// formats a timestamp, so keep one per zone.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/**
 * Wall-clock parts for a true UTC instant. The IANA zone handles DST across the
 * chart window; `tzOffset` is only the fallback for older deployments that return
 * no zone. Deliberately independent of the viewer's own timezone.
 */
function wallParts(epochMs: number, timeZone: string | null, tzOffset: number): WallParts {
  if (timeZone) {
    try {
      const parts = formatterFor(timeZone).formatToParts(new Date(epochMs));
      const get = (type: string): number =>
        Number.parseInt(parts.find((p) => p.type === type)?.value ?? '', 10);
      return { month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), year: get('year') };
    } catch {
      // Invalid zone in stored config: fall back to the fixed offset below.
    }
  }
  const d = new Date(epochMs + tzOffset * MINUTE_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** Axis labels; `bucketMinutes` picks the coarsest useful part. */
export function fmtAxis(
  value: number,
  bucketMinutes: number,
  timeZone: string | null,
  tzOffset: number,
): string {
  const p = wallParts(value, timeZone, tzOffset);
  const md = `${pad(p.month)}-${pad(p.day)}`;
  const hm = `${pad(p.hour)}:${pad(p.minute)}`;
  if (bucketMinutes >= 1440) return md;
  if (bucketMinutes >= 60) return `${md} ${hm}`;
  // A Day/Today view with 5-minute buckets can cross local midnight, so the
  // date is needed at 00:00 to avoid duplicate HH:MM labels on different days.
  return p.hour === 0 ? `${md} ${hm}` : hm;
}

/** `HH:mm` in station time, for "charts updated at" labels. */
export function fmtClock(epochMs: number, timeZone: string | null, tzOffset: number): string {
  const p = wallParts(epochMs, timeZone, tzOffset);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** Full station-local date and time, used by chart tooltips. */
export function fmtDateTime(epochMs: number, timeZone: string | null, tzOffset: number): string {
  const p = wallParts(epochMs, timeZone, tzOffset);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/**
 * Relative age for the live reading: "Updated 2 minutes ago". A clock-skewed
 * future timestamp is clamped to "just now" rather than showing a negative age.
 */
export function fmtAgo(epochMs: number, nowMs: number = Date.now()): string {
  const minutes = Math.floor((nowMs - epochMs) / MINUTE_MS);
  if (!Number.isFinite(minutes) || minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

/** `YYYY-MM-DD` in station time, used for coverage notes. */
export function fmtDay(epochMs: number, timeZone: string | null, tzOffset: number): string {
  const p = wallParts(epochMs, timeZone, tzOffset);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** `MM-DD HH:mm` in station time, used by tooltips and the header. */
export function fmtStamp(epochMs: number, timeZone: string | null, tzOffset: number): string {
  const p = wallParts(epochMs, timeZone, tzOffset);
  return `${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/**
 * Build ECharts `[x, value]` pairs for one series. `p.ts` is the true UTC instant
 * of the bucket, so the time axis stays linear across DST. A missing bucket would
 * otherwise be joined by a straight line, hiding an outage, so an explicit null
 * is inserted a step after the previous point to break the line at the gap.
 */
export function seriesData(
  points: SeriesPoint[],
  key: string,
  bucketMinutes: number,
): [number, number | null][] {
  const step = bucketMinutes * MINUTE_MS;
  const data: [number, number | null][] = [];
  let prevX: number | null = null;
  for (const p of points) {
    const x = p.ts;
    if (prevX !== null && x - prevX > step * 1.5) data.push([prevX + step, null]);
    const v = p[key];
    data.push([x, typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(2)) : null]);
    prevX = x;
  }
  return data;
}
