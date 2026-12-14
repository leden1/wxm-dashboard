import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fmtAgo, fmtAxis, fmtDateTime, fmtDay, fmtStamp, seriesData } from '../web/src/chartData';

const ZONE = 'Europe/Zagreb';

function utc(iso: string): number {
  return Date.parse(`${iso}Z`);
}

test('axis labels follow the station zone across DST', () => {
  assert.equal(fmtAxis(utc('2026-12-11T12:00:00'), 60, ZONE, 60), '12-11 13:00');
  assert.equal(fmtAxis(utc('2026-07-11T12:00:00'), 60, ZONE, 60), '07-11 14:00');
  // Local midnight encoded as its true UTC instant.
  assert.equal(fmtAxis(utc('2026-03-28T23:00:00'), 1440, ZONE, 60), '03-29');
});

test('axis labels fall back to the fixed offset without a zone', () => {
  assert.equal(fmtAxis(utc('2026-06-01T00:00:00'), 60, null, 330), '06-01 05:30');
  // An invalid stored zone must not throw or blank the chart.
  assert.equal(fmtAxis(utc('2026-06-01T00:00:00'), 60, 'Not/AZone', 330), '06-01 05:30');
});

test('5-minute labels gain a date at midnight so the day window is unambiguous', () => {
  // 23:55Z is 00:55 local; 23:00Z is exactly local midnight on 12 December.
  assert.equal(fmtAxis(utc('2026-12-11T23:00:00'), 5, ZONE, 60), '12-12 00:00');
  assert.equal(fmtAxis(utc('2026-12-11T22:55:00'), 5, ZONE, 60), '23:55');
});

test('tooltips and coverage notes include the full local date', () => {
  assert.equal(fmtDateTime(utc('2026-12-11T12:00:00'), ZONE, 60), '2026-12-11 13:00');
  assert.equal(fmtDay(utc('2026-12-11T12:00:00'), ZONE, 60), '2026-12-11');
});

test('the repeated fall-back hour formats the same wall-clock time', () => {
  // 00:30Z is 02:30 CEST; 01:30Z is 02:30 CET after the change.
  assert.equal(fmtStamp(utc('2026-10-25T00:30:00'), ZONE, 120), '10-25 02:30');
  assert.equal(fmtStamp(utc('2026-10-25T01:30:00'), ZONE, 60), '10-25 02:30');
});

test('relative "updated" labels use minutes, hours and days', () => {
  const now = utc('2026-12-14T17:00:00');
  const ago = (ms: number) => now - ms;
  assert.equal(fmtAgo(ago(-60_000), now), 'just now'); // small clock skew
  assert.equal(fmtAgo(ago(30_000), now), 'just now');
  assert.equal(fmtAgo(ago(60_000), now), '1 minute ago');
  assert.equal(fmtAgo(ago(5 * 60_000), now), '5 minutes ago');
  assert.equal(fmtAgo(ago(60 * 60_000), now), '1 hour ago');
  assert.equal(fmtAgo(ago(5 * 60 * 60_000), now), '5 hours ago');
  assert.equal(fmtAgo(ago(24 * 60 * 60_000), now), '1 day ago');
  assert.equal(fmtAgo(ago(3 * 24 * 60 * 60_000), now), '3 days ago');
});

test('series data keeps true instants and breaks gaps with a null', () => {
  const points = [
    { ts: 0, label: 'a', temp: 1.2345 },
    { ts: 3_600_000, label: 'b', temp: 2 },
    { ts: 10_800_000, label: 'c', temp: Number.NaN },
  ];
  assert.deepEqual(seriesData(points, 'temp', 60), [
    [0, 1.23],
    [3_600_000, 2],
    [7_200_000, null],
    [10_800_000, null],
  ]);
});
