import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveCloudCover, sampleSkyWindow, stationPos } from '../worker/src/solar';

const POS = stationPos('45.0', '18.0');

test('station position parsing rejects missing or out-of-range values', () => {
  assert.deepEqual(POS, { lat: 45.0, lon: 18.0 });
  assert.equal(stationPos(undefined, '18.6'), null);
  assert.equal(stationPos('91', '18.6'), null);
  assert.equal(stationPos('45', '181'), null);
  assert.equal(stationPos('north', 'east'), null);
});

test('clear-sky window is plausible at the station', () => {
  assert.ok(POS);
  const summer = sampleSkyWindow(Date.parse('2026-06-21T00:00:00Z'), 1440, POS);
  assert.ok(summer.peakElevation > 50, `peak ${summer.peakElevation}`);
  assert.ok(summer.clearAverage > 150, `mean ${summer.clearAverage}`);

  const winter = sampleSkyWindow(Date.parse('2026-12-21T00:00:00Z'), 1440, POS);
  assert.ok(winter.peakElevation > 10 && winter.peakElevation < 30, `peak ${winter.peakElevation}`);
  assert.ok(winter.clearAverage > 20 && winter.clearAverage < 150, `mean ${winter.clearAverage}`);
});

test('cloud cover maps clearness to 0..100 %', () => {
  assert.ok(POS);
  const sky = sampleSkyWindow(Date.parse('2026-06-21T00:00:00Z'), 1440, POS);

  assert.equal(deriveCloudCover(0, sky), 100);
  assert.equal(deriveCloudCover(sky.clearAverage * 0.75, sky), 33.3);
  assert.equal(deriveCloudCover(sky.clearAverage, sky), 0);
  // A measurement brighter than the model cannot produce a negative percentage.
  assert.equal(deriveCloudCover(sky.clearAverage * 2, sky), 0);
  assert.equal(deriveCloudCover(null, sky), null);
  assert.equal(deriveCloudCover(-1, sky), null);
});

test('night and twilight report no cloud cover', () => {
  assert.ok(POS);
  const night = sampleSkyWindow(Date.parse('2026-06-21T01:00:00Z'), 30, POS);
  assert.ok(night.peakElevation < 10);
  assert.equal(deriveCloudCover(0, night), null);
});
