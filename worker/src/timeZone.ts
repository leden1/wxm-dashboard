import type { Env } from './types';

export interface StationTime {
  /** IANA zone (e.g. `Europe/Belgrade`), or null when only a fixed offset is set. */
  timeZone: string | null;
  /** Fixed UTC offset in minutes, used when `timeZone` is null. */
  fixedOffset: number;
}

// Building an Intl formatter is relatively expensive, and the day query asks for
// the offset of every 1-minute row, so keep one formatter per zone.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(zone, f);
  }
  return f;
}

/** Returns the zone if the runtime accepts it, otherwise null. */
export function validTimeZone(zone: string | null | undefined): string | null {
  if (!zone) return null;
  try {
    formatterFor(zone);
    return zone;
  } catch {
    return null;
  }
}

/**
 * Offsets are cached per UTC hour: `formatToParts` is the dominant CPU cost in
 * the day range (one call per 1-minute row), and the offset can only change at
 * a transition. An hour is cached only when its first and last instants agree;
 * the rare transition hour is recomputed per timestamp, which keeps fractional
 * offsets (e.g. America/St_Johns, where DST starts at 05:30 UTC) exact. The cap
 * keeps a long-lived isolate from growing forever; clearing only costs a
 * recompute, never correctness.
 */
const offsetCache = new Map<string, Map<number, number>>();
const MAX_CACHED_HOURS_PER_ZONE = 10_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

function computeZoneOffsetMinutes(zone: string, utcMs: number): number {
  const parts = formatterFor(zone).formatToParts(new Date(utcMs));
  const get = (type: string): number =>
    Number.parseInt(parts.find((p) => p.type === type)?.value ?? '', 10);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  // formatToParts drops milliseconds, so compare against the truncated instant.
  const wholeSeconds = Math.floor(utcMs / 1000) * 1000;
  return Math.round((asUtc - wholeSeconds) / 60_000);
}

/** UTC offset of `zone` at `utcMs`, in minutes (positive east of UTC). */
export function zoneOffsetMinutes(zone: string, utcMs: number): number {
  const hourIndex = Math.floor(utcMs / HOUR_MS);
  let byHour = offsetCache.get(zone);
  if (!byHour) {
    byHour = new Map();
    offsetCache.set(zone, byHour);
  }
  const hit = byHour.get(hourIndex);
  if (hit !== undefined) return hit;

  const hourStart = hourIndex * HOUR_MS;
  const startOffset = computeZoneOffsetMinutes(zone, hourStart);
  const endOffset = computeZoneOffsetMinutes(zone, hourStart + HOUR_MS - 1);
  if (startOffset !== endOffset) {
    // A transition falls inside this hour, so the hour has no single offset.
    return computeZoneOffsetMinutes(zone, utcMs);
  }

  if (byHour.size >= MAX_CACHED_HOURS_PER_ZONE) byHour.clear();
  byHour.set(hourIndex, startOffset);
  return startOffset;
}

export function offsetMinutesAt(station: StationTime, utcMs: number): number {
  if (!station.timeZone) return station.fixedOffset;
  const offset = zoneOffsetMinutes(station.timeZone, utcMs);
  return Number.isFinite(offset) ? offset : station.fixedOffset;
}

/**
 * UTC instant of the start (00:00 station wall clock) of the local calendar day
 * containing `utcMs`. The offset is resolved at the candidate midnight too, so
 * DST-transition days start at the correct local boundary.
 */
export function startOfLocalDayUtc(station: StationTime, utcMs: number): number {
  const offsetAtNow = offsetMinutesAt(station, utcMs);
  const wall = new Date(utcMs + offsetAtNow * MINUTE_MS);
  const wallMidnightAsUtc = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate());
  let startMs = wallMidnightAsUtc - offsetAtNow * MINUTE_MS;
  for (let i = 0; i < 3; i++) {
    const next = wallMidnightAsUtc - offsetMinutesAt(station, startMs) * MINUTE_MS;
    if (next === startMs) break;
    startMs = next;
  }
  return startMs;
}

export function resolveStationTime(env: Env, fixedOffset: number): StationTime {
  // Prefer the IANA zone so DST is handled; fall back to the fixed offset for
  // deployments that only configure WXM_TZ_OFFSET.
  return { timeZone: validTimeZone(env.WXM_TZ), fixedOffset };
}
