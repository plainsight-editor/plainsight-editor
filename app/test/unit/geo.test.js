// Unit tests for src/geo.js (track statistics and formatting).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  haversine, extractLines, countPoints, trackStats, elevationProfile,
  formatDistance, formatDuration, formatMeters, formatSpeed,
} from '../../src/geo.js';

const near = (actual, expected, tolerance, what) => assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} vs ${expected}`);

test('haversine: one degree of latitude is about 111.2 km', () => {
  near(haversine([8.5, 47], [8.5, 48]), 111195, 5, 'distance');
  assert.equal(haversine([8.5, 47.3], [8.5, 47.3]), 0);
});

test('extractLines: LineString, MultiLineString with per-segment times, GeometryCollection', () => {
  const geojson = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { coordinateProperties: { times: ['2026-01-01T10:00:00Z', '2026-01-01T10:01:00Z'] } }, geometry: { type: 'LineString', coordinates: [[8, 47], [8, 47.001]] } },
      { type: 'Feature', properties: { coordinateProperties: { times: [['a', 'b'], ['c', 'd']] } }, geometry: { type: 'MultiLineString', coordinates: [[[8, 47], [8, 47.1]], [[9, 47], [9, 47.1]]] } },
      { type: 'Feature', properties: {}, geometry: { type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [1, 2] }, { type: 'LineString', coordinates: [[1, 2], [1, 3]] }] } },
      { type: 'Feature', properties: { name: 'Hut' }, geometry: { type: 'Point', coordinates: [8, 47] } },
    ],
  };
  const lines = extractLines(geojson);
  assert.equal(lines.length, 4);
  assert.deepEqual(lines[0].times, ['2026-01-01T10:00:00Z', '2026-01-01T10:01:00Z']);
  assert.deepEqual(lines[2].times, ['c', 'd']);
  assert.equal(lines[3].times, null);
  assert.equal(countPoints(geojson), 1);
});

test('trackStats: distance, climb with hysteresis, duration and moving time', () => {
  // Due north in 0.001° steps (~111 m), one point a minute, with a 30 min break in the middle.
  const coords = [];
  const times = [];
  const eles = [500, 501, 499, 510, 520, 520, 515, 505];
  let t = Date.parse('2026-06-01T08:00:00Z');
  for (let i = 0; i < eles.length; i++) {
    coords.push([8.5, 47 + i * 0.001, eles[i]]);
    times.push(new Date(t).toISOString());
    t += i === 3 ? 30 * 60000 : 60000;
  }
  const s = trackStats([{ coords, times }]);
  near(s.distance, 7 * 111.195, 1, 'distance');
  // 500 → 501 → 499 are noise under 3 m; then up to 520 (+20) and down to 505 (-15).
  assert.equal(s.ascent, 20);
  assert.equal(s.descent, 15);
  assert.equal(s.minEle, 499);
  assert.equal(s.maxEle, 520);
  assert.equal(s.duration, (6 * 60 + 30 * 60));
  // Moving: the six one-minute segments (111 m/min = 1.85 m/s); the 30 min stop is a gap.
  assert.equal(s.moving, 6 * 60);
  assert.equal(s.points, 8);
});

test('trackStats without elevation or time', () => {
  const s = trackStats([{ coords: [[0, 0], [0, 1]], times: null }]);
  assert.equal(s.ascent, null);
  assert.equal(s.minEle, null);
  assert.equal(s.duration, null);
  assert.equal(s.moving, null);
  near(s.distance, 111195, 5, 'distance');
});

test('elevationProfile: cumulative distance, thinned to the limit', () => {
  const coords = Array.from({ length: 5000 }, (_, i) => [8, 47 + i * 0.0001, 400 + (i % 50)]);
  const profile = elevationProfile([{ coords, times: null }], 500);
  assert.ok(profile.length <= 501);
  assert.equal(profile[0].d, 0);
  near(profile[profile.length - 1].d, 4999 * 11.1195, 5, 'total');
  assert.ok(profile.every((p, i) => i === 0 || p.d >= profile[i - 1].d));
  assert.deepEqual(elevationProfile([{ coords: [[0, 0], [0, 1]], times: null }]), []);
});

test('formatting', () => {
  assert.equal(formatDistance(850.4), '850 m');
  assert.equal(formatDistance(12345), '12.3 km');
  assert.equal(formatDistance(234567), '235 km');
  assert.equal(formatDuration(25 * 60), '25 min');
  assert.equal(formatDuration(3 * 3600 + 10 * 60), '3 h 10 min');
  assert.equal(formatDuration(2 * 3600), '2 h');
  assert.equal(formatDuration(50 * 3600), '2 d 2 h');
  assert.equal(formatMeters(2310), '2 310 m');
  assert.equal(formatSpeed(10000, 3600), '10.0 km/h');
});
