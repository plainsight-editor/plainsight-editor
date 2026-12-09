// Track maths for the map view: lines out of GeoJSON, distance, climb, time, the elevation
// profile, and number formatting. Pure functions: the unit tests run them under Node.

const EARTH_RADIUS = 6371008.8; // metres, mean radius

/** Great-circle distance in metres between two [lon, lat] positions. */
export function haversine(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Every line in a GeoJSON FeatureCollection as {coords: [[lon, lat, ele?]…], times: [iso…] | null}.
 * toGeoJSON puts GPX/KML timestamps in properties.coordinateProperties.times (an array of
 * arrays for MultiLineStrings).
 */
export function extractLines(geojson) {
  const lines = [];
  const add = (coords, times) => {
    if (!Array.isArray(coords) || coords.length < 2) return;
    lines.push({ coords, times: Array.isArray(times) && times.length === coords.length ? times : null });
  };
  const walk = (geometry, times) => {
    if (!geometry) return;
    if (geometry.type === 'LineString') add(geometry.coordinates, times);
    else if (geometry.type === 'MultiLineString') {
      geometry.coordinates.forEach((c, i) => add(c, Array.isArray(times?.[0]) ? times[i] : null));
    } else if (geometry.type === 'GeometryCollection') {
      for (const g of geometry.geometries || []) walk(g, null);
    }
  };
  for (const f of geojson?.features || []) walk(f.geometry, f.properties?.coordinateProperties?.times);
  return lines;
}

export function countPoints(geojson) {
  return (geojson?.features || []).filter((f) => f.geometry?.type === 'Point').length;
}

const elevation = (c) => (c.length > 2 && Number.isFinite(c[2]) ? c[2] : null);

/**
 * Distance, climb and time over all lines.
 * - ascent/descent use a 3 m hysteresis so GPS elevation noise doesn't add up to fake climbs;
 * - moving time counts segments faster than 0.3 m/s, with gaps of more than 5 min left out.
 */
export function trackStats(lines, { climbThreshold = 3, movingSpeed = 0.3, maxGap = 300 } = {}) {
  let distance = 0;
  let ascent = 0;
  let descent = 0;
  let minEle = Infinity;
  let maxEle = -Infinity;
  let points = 0;
  let first = null;
  let last = null;
  let moving = 0;
  let hasTime = false;
  for (const { coords, times } of lines) {
    let ref = null;
    let prevT = NaN;
    for (let i = 0; i < coords.length; i++) {
      const c = coords[i];
      points++;
      const ele = elevation(c);
      if (ele !== null) {
        minEle = Math.min(minEle, ele);
        maxEle = Math.max(maxEle, ele);
        if (ref === null) ref = ele;
        else if (ele - ref >= climbThreshold) {
          ascent += ele - ref;
          ref = ele;
        } else if (ref - ele >= climbThreshold) {
          descent += ref - ele;
          ref = ele;
        }
      }
      const t = times ? Date.parse(times[i]) : NaN;
      if (Number.isFinite(t)) {
        hasTime = true;
        if (first === null || t < first) first = t;
        if (last === null || t > last) last = t;
      }
      if (i > 0) {
        const d = haversine(coords[i - 1], c);
        distance += d;
        const dt = (t - prevT) / 1000;
        if (dt > 0 && dt <= maxGap && d / dt >= movingSpeed) moving += dt;
      }
      prevT = t;
    }
  }
  const hasElevation = maxEle >= minEle;
  return {
    distance,
    points,
    ascent: hasElevation ? ascent : null,
    descent: hasElevation ? descent : null,
    minEle: hasElevation ? minEle : null,
    maxEle: hasElevation ? maxEle : null,
    duration: hasTime && last > first ? (last - first) / 1000 : null,
    moving: hasTime && moving > 0 ? moving : null,
  };
}

/**
 * Elevation along the way: [{d: metres from start, ele, lon, lat}] for points with an
 * elevation, thinned to at most `max` points for drawing.
 */
export function elevationProfile(lines, max = 1000) {
  const all = [];
  let d = 0;
  for (const { coords } of lines) {
    for (let i = 0; i < coords.length; i++) {
      if (i > 0) d += haversine(coords[i - 1], coords[i]);
      const ele = elevation(coords[i]);
      if (ele !== null) all.push({ d, ele, lon: coords[i][0], lat: coords[i][1] });
    }
  }
  if (all.length <= max) return all;
  const step = all.length / max;
  const out = [];
  for (let i = 0; i < max; i++) out.push(all[Math.floor(i * step)]);
  out.push(all[all.length - 1]);
  return out;
}

const group = (n) => Math.round(n).toLocaleString('en-US').replace(/,/g, ' ');

export function formatDistance(m) {
  if (m < 1000) return `${Math.round(m)} m`;
  return `${(m / 1000).toFixed(m < 100000 ? 1 : 0)} km`;
}

export function formatDuration(s) {
  const minutes = Math.round(s / 60);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (h >= 48) return `${Math.floor(h / 24)} d ${h % 24} h`;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

export const formatMeters = (m) => `${group(m)} m`;

export function formatSpeed(metres, seconds) {
  return `${((metres / seconds) * 3.6).toFixed(1)} km/h`;
}
