// Unit tests for src/geo.js (track statistics and formatting).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  haversine, extractLines, countPoints, trackStats, trackSeries, smoothSpeeds, autoRange, binOf,
  colourRuns, chartPoints, nearestIndex, quantile, PALETTES, DEFAULT_PALETTE, paletteColors,
  formatDistance, formatDuration, formatMeters, formatSpeed, formatKmh, formatClock, unitSystem,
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

test('trackSeries: cumulative distance across lines, elevation and time per point', () => {
  const series = trackSeries([
    { coords: [[8, 47, 400], [8, 47.001, 410]], times: ['2026-06-01T08:00:00Z', '2026-06-01T08:01:00Z'] },
    { coords: [[8, 47.01], [8, 47.011]], times: null },
  ]);
  assert.equal(series.length, 2);
  near(series[0][1].d, 111.195, 0.01, 'first line');
  near(series[1][1].d, 222.39, 0.02, 'distance continues into the second line');
  assert.equal(series[1][0].ele, null);
  assert.ok(Number.isNaN(series[1][0].t));
  assert.equal(series[1][0].speed, null);
  near(series[0][0].speed, 6.67, 0.01, 'speed of a sparse track from its neighbours');
});

test('smoothSpeeds: a 30 s window flattens GPS jitter', () => {
  // 1 fix per second, 10 km/h (2.78 m/s), but every other fix jumps 5 m ahead and back.
  const pts = [];
  for (let i = 0; i < 120; i++) pts.push({ t: i * 1000, d: i * (10 / 3.6) + (i % 2 ? 5 : 0) });
  smoothSpeeds(pts, 30);
  for (const p of pts.slice(20, 100)) near(p.speed, 10, 0.8, 'smoothed speed');
  // Fix-to-fix speeds of the same track swing between about 28 and -8 km/h.
  const naive = pts.slice(1).map((p, i) => ((p.d - pts[i].d) / ((p.t - pts[i].t) / 1000)) * 3.6);
  assert.ok(Math.max(...naive) > 20 && Math.min(...naive) < 0);
});

test('autoRange: elevation min-max to 10 m, speed 5th-95th percentile', () => {
  const series = [[...Array.from({ length: 100 }, (_, i) => ({ ele: 503 + i, speed: 4 + (i % 10) / 2 })), { ele: 650, speed: 90 }]];
  assert.deepEqual(autoRange(series, 'ele'), [500, 650]);
  const [lo, hi] = autoRange(series, 'speed');
  assert.ok(lo >= 4 && hi <= 9, `a 90 km/h spike doesn't stretch the range: ${lo}-${hi}`);
  assert.equal(autoRange([[{ ele: null, speed: null }]], 'ele'), null);
  assert.deepEqual(autoRange([[{ ele: 500 }, { ele: 501 }]], 'ele'), [500, 510]);
});

test('binOf and colourRuns', () => {
  assert.equal(binOf(500, [500, 600], 5), 0);
  assert.equal(binOf(599.9, [500, 600], 5), 4);
  assert.equal(binOf(600, [500, 600], 5), 4);
  assert.equal(binOf(-20, [500, 600], 5), 0, 'below the range clamps');
  assert.equal(binOf(9000, [500, 600], 5), 4, 'above the range clamps');
  assert.equal(binOf(null, [500, 600], 5), -1);
  const pts = [500, 505, 510, 550, 555, 590].map((ele, i) => ({ lat: 47 + i / 1000, lon: 8, ele }));
  const runs = colourRuns(pts, 'ele', [500, 600], 5);
  assert.deepEqual(runs.map((r) => r.bin), [0, 1, 2, 3]);
  assert.equal(runs[0].coords.length, 3, 'consecutive segments in one bin share a run');
  assert.deepEqual(runs[1].coords[0], runs[0].coords.at(-1), 'runs join up');
  for (const [name, p] of Object.entries(PALETTES)) {
    assert.equal(p.colors.length, 5, name);
    assert.ok(p.colors.every((c) => /^#[0-9a-f]{6}$/.test(c)), name);
  }
  assert.deepEqual(paletteColors('blue', 'ele'), PALETTES.blue.colors);
  assert.deepEqual(paletteColors('viridis', 'ele', true), [...PALETTES.viridis.colors].reverse());
  assert.deepEqual(paletteColors('nope', 'speed'), PALETTES[DEFAULT_PALETTE.speed].colors);
});

test('chartPoints thins but keeps peaks; nearestIndex finds the closest x', () => {
  const series = [Array.from({ length: 10000 }, (_, i) => ({ d: i, t: 1000 * i, ele: i === 5000 ? 999 : 100 }))];
  const pts = chartPoints(series, 'd', 'ele', 1000);
  assert.ok(pts.length <= 1100, `thinned to ${pts.length}`);
  assert.ok(pts.some((p) => p.ele === 999), 'the peak survives thinning');
  assert.ok(pts.every((p, i) => i === 0 || p.d >= pts[i - 1].d), 'sorted');
  assert.equal(pts[nearestIndex(pts, 'd', 5000)].d, 5000);
  assert.equal(nearestIndex([{ d: 0 }, { d: 10 }], 'd', 6), 1);
  assert.equal(nearestIndex([{ d: 0 }], 'd', 6), 0);
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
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
  assert.equal(formatKmh(4.84), '4.8 km/h');
  assert.equal(formatClock(Date.parse('2026-06-01T08:05:00Z'), { timeZone: 'Europe/Zurich' }), '10:05');
  assert.equal(formatClock(Date.parse('2026-06-01T08:05:00Z'), { timeZone: 'Europe/Zurich', withDate: true }), '1 Jun, 10:05');
});

test('unitSystem: kilometres, statute miles and nautical miles; km/h, mph and knots; metres and feet', () => {
  const metric = unitSystem();
  assert.equal(metric.distance(12345), '12.3 km');
  assert.equal(metric.speed(10), '10.0 km/h');
  assert.equal(metric.elevation(2310), '2\u202f310 m');
  assert.equal(metric.summary(), 'km · km/h · m');

  const us = unitSystem({ distance: 'mi', speed: 'mph', elevation: 'ft' });
  assert.equal(us.distance(1609.344), '1.0 mi');
  assert.equal(us.distance(16093.44 * 1.5), '15.0 mi');
  assert.equal(us.distance(1000), '0.62 mi');
  assert.equal(us.distance(100), '328 ft', 'short distances in feet');
  assert.equal(us.speed(16.09344), '10.0 mph');
  assert.equal(us.elevation(1000), '3\u202f281 ft');
  assert.equal(us.averageSpeed(1609.344, 360), '10.0 mph');

  const nautical = unitSystem({ distance: 'nm', speed: 'kn', elevation: 'ft' });
  assert.equal(nautical.distance(1852), '1.0 NM');
  assert.equal(nautical.distance(926), '0.50 NM');
  assert.equal(nautical.distance(1852 * 250), '250 NM');
  assert.equal(nautical.speed(18.52), '10.0 kn');
  assert.equal(nautical.summary(), 'NM · kn · ft');
  near(nautical.speedFactor, 1 / 1.852, 1e-12, 'knots');
  near(us.eleFactor, 3.280839895, 1e-9, 'feet');

  // Unknown choices fall back to metric.
  assert.deepEqual(unitSystem({ distance: 'furlong', speed: null }).units, { distance: 'km', speed: 'kmh', elevation: 'm' });
});

test('autoRange and colourRuns work in the units on screen', () => {
  const series = [[{ ele: 500, lat: 0, lon: 0 }, { ele: 520, lat: 0, lon: 1 }]];
  assert.deepEqual(autoRange(series, 'ele', 1 / 0.3048), [1640, 1710]);
  const runs = colourRuns(series[0], 'ele', [1640, 1710], 5, 1 / 0.3048);
  assert.equal(runs[0].bin, 2, '510 m = 1673 ft: (1673 - 1640) / 14 ft per bin = 2.4, the third bin');
});
