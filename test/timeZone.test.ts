import assert from 'node:assert/strict';
import { test } from 'node:test';
import { offsetMinutesAt, zoneOffsetMinutes } from '../worker/src/timeZone';

test('zone offsets follow Europe/Zagreb DST', () => {
  assert.equal(zoneOffsetMinutes('Europe/Zagreb', Date.UTC(2026, 0, 15, 12)), 60);
  assert.equal(zoneOffsetMinutes('Europe/Zagreb', Date.UTC(2026, 6, 15, 12)), 120);
});

test('hour cache never hides a DST transition inside the hour', () => {
  // Zagreb springs forward at 01:00 UTC: 00:59 is +01:00, 01:00 is +02:00.
  const before = Date.UTC(2026, 2, 29, 0, 59);
  const after = Date.UTC(2026, 2, 29, 1, 0);
  assert.equal(zoneOffsetMinutes('Europe/Zagreb', before), 60);
  assert.equal(zoneOffsetMinutes('Europe/Zagreb', after), 120);
  // Repeated lookups in the same hours stay consistent.
  assert.equal(zoneOffsetMinutes('Europe/Zagreb', before + 30_000), 60);
  assert.equal(zoneOffsetMinutes('Europe/Zagreb', after + 30_000), 120);
});

test('fractional-offset transitions inside a UTC hour stay exact', () => {
  // America/St_Johns starts DST at 02:00 local, i.e. 05:30 UTC, so the 05:00
  // UTC hour contains two offsets and must not be cached as a single value.
  assert.equal(zoneOffsetMinutes('America/St_Johns', Date.UTC(2026, 2, 8, 5, 10)), -210);
  assert.equal(zoneOffsetMinutes('America/St_Johns', Date.UTC(2026, 2, 8, 5, 40)), -150);
  assert.equal(zoneOffsetMinutes('America/St_Johns', Date.UTC(2026, 2, 8, 5, 10)), -210);
});

test('offsetMinutesAt falls back to the fixed offset without an IANA zone', () => {
  assert.equal(offsetMinutesAt({ timeZone: null, fixedOffset: 330 }, Date.UTC(2026, 0, 1)), 330);
});
