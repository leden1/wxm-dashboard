import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aggregateRaw, aggregateRollups } from '../worker/src/series';
import { hourOf } from '../worker/src/rollups';
import { offsetMinutesAt, resolveStationTime, startOfLocalDayUtc, validTimeZone } from '../worker/src/timeZone';

const station = resolveStationTime({ WXM_TZ: 'Europe/Zagreb', WXM_TZ_OFFSET: '60' } as never, 60);

/** Parse `YYYY-MM-DDTHH:MM:SSZ`. */
function utc(iso: string): number {
  return Date.parse(`${iso}Z`);
}

/** Synthetic UTC-hour rollups, one row per hour, each with 60 observations. */
function hourRows(startIso: string, hours: number, nPerHour = 60) {
  const start = utc(startIso);
  return Array.from({ length: hours }, (_, i) => {
    const d = new Date(start + i * 3_600_000);
    return {
      hour: `${d.toISOString().slice(0, 13)}:00:00`,
      n: nPerHour,
      temp_sum: 10 * nPerHour,
      temp_n: nPerHour,
    };
  });
}

test('IANA zone is preferred and invalid zones are rejected', () => {
  assert.equal(station.timeZone, 'Europe/Zagreb');
  assert.equal(validTimeZone('Not/AZone'), null);
  assert.equal(validTimeZone('Europe/Zagreb'), 'Europe/Zagreb');
});

test('offsets follow EU DST transitions', () => {
  assert.equal(offsetMinutesAt(station, utc('2026-01-15T12:00:00')), 60);
  assert.equal(offsetMinutesAt(station, utc('2026-07-15T12:00:00')), 120);
  // 2026-03-29: 01:00 UTC is the jump from 02:00 CET to 03:00 CEST.
  assert.equal(offsetMinutesAt(station, utc('2026-03-29T00:30:00')), 60);
  assert.equal(offsetMinutesAt(station, utc('2026-03-29T01:30:00')), 120);
  // 2026-10-25: 01:00 UTC is the fall back from 03:00 CEST to 02:00 CET.
  assert.equal(offsetMinutesAt(station, utc('2026-10-25T00:30:00')), 120);
  assert.equal(offsetMinutesAt(station, utc('2026-10-25T01:30:00')), 60);
});

test('station-local day starts at local midnight, including DST days', () => {
  // Winter (UTC+1): 19:56 local on Dec 16 starts at 23:00Z Dec 15.
  assert.equal(startOfLocalDayUtc(station, utc('2026-12-16T18:56:00')), utc('2026-12-15T23:00:00'));
  // Just before local midnight still resolves the previous local day.
  assert.equal(startOfLocalDayUtc(station, utc('2026-12-15T22:59:00')), utc('2026-12-14T23:00:00'));
  // Summer (UTC+2): local midnight is 22:00Z the day before.
  assert.equal(startOfLocalDayUtc(station, utc('2026-07-15T12:00:00')), utc('2026-07-14T22:00:00'));
  // Spring-forward day starts at 23:00Z; fall-back day starts at 22:00Z.
  assert.equal(startOfLocalDayUtc(station, utc('2026-03-29T12:00:00')), utc('2026-03-28T23:00:00'));
  assert.equal(startOfLocalDayUtc(station, utc('2026-10-25T12:00:00')), utc('2026-10-24T22:00:00'));
  // Fixed-offset fallback without an IANA zone.
  assert.equal(
    startOfLocalDayUtc({ timeZone: null, fixedOffset: -300 }, utc('2026-12-16T03:00:00')),
    utc('2026-12-15T05:00:00'),
  );
});

test('daily rollups use local midnight across spring forward', () => {
  // Local 2026-03-29 is 23 hours long and starts at 2026-03-28T23:00Z.
  const rows = hourRows('2026-03-27T23:00:00', 24 * 4);
  const days = new Map(aggregateRollups(rows, station, 'day', 'year').map((p) => [p.label, p]));

  assert.equal(days.get('03-28')?.n, 24 * 60);
  assert.equal(days.get('03-29')?.n, 23 * 60);
  assert.equal(days.get('03-30')?.n, 24 * 60);
  assert.equal(days.get('03-29')?.ts, utc('2026-03-28T23:00:00'));
  assert.equal(days.get('03-30')?.ts, utc('2026-03-29T22:00:00'));
  assert.equal(days.get('03-29')?.temp, 10);
});

test('daily rollups use local midnight across fall back', () => {
  // Local 2026-10-25 is 25 hours long and starts at 2026-10-24T22:00Z.
  const rows = hourRows('2026-10-24T22:00:00', 24 * 2 + 1);
  const days = new Map(aggregateRollups(rows, station, 'day', 'year').map((p) => [p.label, p]));

  assert.equal(days.get('10-25')?.n, 25 * 60);
  assert.equal(days.get('10-25')?.ts, utc('2026-10-24T22:00:00'));
  assert.equal(days.get('10-26')?.n, 24 * 60);
  assert.equal(days.get('10-26')?.ts, utc('2026-10-25T23:00:00'));
});

test('hourly rollups keep the repeated fall-back hour separate', () => {
  const rows = hourRows('2026-10-24T22:00:00', 25);
  const hours = aggregateRollups(rows, station, 'hour', 'week');
  const twoOClock = hours.filter((p) => p.label.endsWith('02:00'));

  assert.equal(hours.length, 25);
  assert.equal(twoOClock.length, 2);
  assert.deepEqual(
    twoOClock.map((p) => p.ts).sort((a, b) => a - b),
    [utc('2026-10-25T00:00:00'), utc('2026-10-25T01:00:00')],
  );
});

test('hourly buckets skip the nonexistent spring-forward hour', () => {
  const hours = aggregateRollups(hourRows('2026-03-28T23:00:00', 23), station, 'hour', 'week');
  assert.equal(hours.length, 23);
  assert.equal(hours.some((p) => p.label.endsWith('02:00')), false);
});

test('raw 5-minute buckets sum the station accumulator', () => {
  // One extra row at 00:49Z seeds the first delta; the 00:50-00:54Z rows form
  // the 01:50 local bucket and each contributes 0.1 mm.
  const rows = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(utc('2026-03-29T00:49:00') + i * 60_000);
    return {
      ts: d.toISOString().slice(0, 19).replace('T', ' '),
      temp: 5,
      precip_rate: 6,
      precip_accum: 1 + i * 0.1,
      wind_dir: 90,
    };
  });
  const points = aggregateRaw(rows, station, 5, 'day');
  const bucket = points.find((p) => p.label === '01:50');

  assert.ok(bucket);
  assert.equal(bucket.n, 5);
  assert.equal(bucket.precip_mm, 0.5);
  assert.equal(bucket.wind_dir, 90);
});

test('missing accumulator readings become a gap, not zero', () => {
  const rows = Array.from({ length: 5 }, (_, i) => {
    const d = new Date(utc('2026-12-12T10:00:00') + i * 60_000);
    return { ts: d.toISOString().slice(0, 19).replace('T', ' '), temp: 5 };
  });
  const points = aggregateRaw(rows, station, 5, 'day');

  assert.equal(points[0].precip_mm, null);
});

test('rollup rainfall is the accumulator delta, with gaps left unknown', () => {
  const rows = [
    { hour: '2026-12-11 10:00:00', n: 60, precip_accum_max: 100 },
    { hour: '2026-12-11 11:00:00', n: 60, precip_accum_max: 101.5 },
    // A three-hour hole: the rain in the gap cannot be attributed safely.
    { hour: '2026-12-11 14:00:00', n: 60, precip_accum_max: 104 },
  ];
  const baseline = { hour: '2026-12-11 09:00:00', n: 60, precip_accum_max: 99.5 };
  const points = aggregateRollups(rows, station, 'hour', 'week', baseline);

  assert.deepEqual(points.map((p) => p.precip_mm), [0.5, 1.5, null]);
});

test('rollup hour key is the UTC hour', () => {
  assert.equal(hourOf('2026-12-11 19:41:42'), '2026-12-11 19:00:00');
});
