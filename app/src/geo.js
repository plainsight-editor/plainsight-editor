// Track maths for the map view: lines out of GeoJSON, distance, climb, time, speed, chart
// series, colour bins and number formatting. Pure functions: the unit tests run them under Node.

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
 * Speed in km/h at each point, from the distance covered over a time window around it
 * (default 30 s), so GPS jitter between single fixes doesn't show as wild speeds. Points
 * without a time get null. Sets `speed` on each point.
 */
export function smoothSpeeds(pts, windowSec = 30) {
  const half = (windowSec * 1000) / 2;
  let j = 0;
  let k = 0;
  for (let i = 0; i < pts.length; i++) {
    const t = pts[i].t;
    if (!Number.isFinite(t)) {
      pts[i].speed = null;
      continue;
    }
    if (j > i) j = i;
    while (j < i && !(pts[j].t >= t - half)) j++;
    if (k < i) k = i;
    while (k + 1 < pts.length && pts[k + 1].t <= t + half) k++;
    let a = j;
    let b = k;
    // Sparse tracks (one fix a minute): fall back to the neighbouring fixes.
    if (a === i && i > 0 && Number.isFinite(pts[i - 1].t)) a = i - 1;
    if (b === i && i + 1 < pts.length && Number.isFinite(pts[i + 1].t)) b = i + 1;
    const dt = (pts[b].t - pts[a].t) / 1000;
    pts[i].speed = dt > 0 ? ((pts[b].d - pts[a].d) / dt) * 3.6 : null;
  }
}

/**
 * Each line's points as {lon, lat, ele, t, d, speed}: elevation (m or null), time (ms or NaN),
 * distance from the start of the first line (m), smoothed speed (km/h or null).
 */
export function trackSeries(lines, { speedWindow = 30 } = {}) {
  let d = 0;
  return lines.map(({ coords, times }) => {
    const pts = coords.map((c, i) => {
      if (i > 0) d += haversine(coords[i - 1], c);
      return { lon: c[0], lat: c[1], ele: elevation(c), t: times ? Date.parse(times[i]) : NaN, d, speed: null };
    });
    smoothSpeeds(pts, speedWindow);
    return pts;
  });
}

export function quantile(sorted, q) {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
}

/**
 * Default colour range for a metric ('ele' or 'speed'): elevation from lowest to highest,
 * rounded out to 10 units; speed from the 5th to the 95th percentile, rounded out to 0.5,
 * so a few GPS spikes don't stretch the scale. `factor` converts the stored values (m, km/h)
 * to the units on screen; the range comes back in those units. null when there are no values.
 */
export function autoRange(series, metric, factor = 1) {
  const values = [];
  for (const pts of series) for (const p of pts) if (Number.isFinite(p[metric])) values.push(p[metric] * factor);
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  if (metric === 'speed') {
    const lo = Math.floor(quantile(values, 0.05) * 2) / 2;
    let hi = Math.ceil(quantile(values, 0.95) * 2) / 2;
    if (hi - lo < 1) hi = lo + 1;
    return [lo, hi];
  }
  const lo = Math.floor(values[0] / 10) * 10;
  let hi = Math.ceil(values[values.length - 1] / 10) * 10;
  if (hi - lo < 10) hi = lo + 10;
  return [lo, hi];
}

/** Which of `bins` equal bins between lo and hi a value falls in; outside values clamp; -1 for none. */
export function binOf(value, [lo, hi], bins) {
  if (!Number.isFinite(value)) return -1;
  const bin = Math.floor(((value - lo) / (hi - lo)) * bins);
  return Math.min(bins - 1, Math.max(0, bin));
}

/**
 * A line cut into runs of consecutive segments in the same colour bin:
 * [{bin, coords: [[lat, lon]…]}]. A segment's value is the mean of its two ends, times
 * `factor` (the range is in the units on screen).
 */
export function colourRuns(pts, metric, range, bins, factor = 1) {
  const runs = [];
  let run = null;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1][metric];
    const b = pts[i][metric];
    const v = Number.isFinite(a) && Number.isFinite(b) ? (a + b) / 2 : (Number.isFinite(a) ? a : b);
    const bin = binOf(v * factor, range, bins);
    if (!run || run.bin !== bin) {
      run = { bin, coords: [[pts[i - 1].lat, pts[i - 1].lon]] };
      runs.push(run);
    }
    run.coords.push([pts[i].lat, pts[i].lon]);
  }
  return runs;
}

/**
 * Points for a chart, sorted by x ('d' distance or 't' time), keeping only those with both
 * values, thinned to about `max` while keeping each stretch's lowest and highest point.
 */
export function chartPoints(series, xKey, yKey, max = 1200) {
  const all = [];
  for (const pts of series) for (const p of pts) if (Number.isFinite(p[xKey]) && Number.isFinite(p[yKey])) all.push(p);
  if (xKey === 't') all.sort((a, b) => a.t - b.t);
  if (all.length <= max) return all;
  const out = [all[0]];
  const size = Math.ceil(all.length / (max / 2));
  for (let s = 1; s < all.length - 1; s += size) {
    let lo = all[s];
    let hi = all[s];
    for (let i = s; i < Math.min(s + size, all.length - 1); i++) {
      if (all[i][yKey] < lo[yKey]) lo = all[i];
      if (all[i][yKey] > hi[yKey]) hi = all[i];
    }
    if (lo === hi) out.push(lo);
    else out.push(...(lo[xKey] <= hi[xKey] ? [lo, hi] : [hi, lo]));
  }
  out.push(all[all.length - 1]);
  return out;
}

/** Index of the point nearest to x in points sorted by xKey (binary search). */
export function nearestIndex(points, xKey, x) {
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid][xKey] < x) lo = mid;
    else hi = mid;
  }
  return Math.abs(points[lo][xKey] - x) <= Math.abs(points[hi][xKey] - x) ? lo : hi;
}

/**
 * Palettes for colouring the track: five colours each, for low → high values.
 * - Single hue (blue, orange, green, purple, grey): dataviz palette lightness steps 300-700,
 *   blue being the palette's own sequential ramp and the others the same steps in the hue of
 *   a categorical slot; validated as ordinal ramps against OSM's land colour (#f2efe9).
 * - Multi-hue (viridis, cividis, magma, heat): sampled from d3-scale-chromatic 3.1.0
 *   (viridis/cividis/magma at 0.1…0.9, YlOrRd at 0.3…1). Perceptually ordered, but their
 *   light end is faint on the light map; the dark casing under coloured tracks carries it.
 * Defaults: blue for elevation, orange for speed (the chart colours).
 */
export const PALETTES = {
  blue: { label: 'Blue', colors: ['#6da7ec', '#3987e5', '#256abf', '#184f95', '#0d366b'] },
  orange: { label: 'Orange', colors: ['#e68764', '#d95923', '#b44005', '#8a2e00', '#611e00'] },
  green: { label: 'Green', colors: ['#71b86b', '#35a030', '#1a8117', '#096207', '#014501'] },
  purple: { label: 'Purple', colors: ['#9996fa', '#7c6ff6', '#6254ce', '#493da1', '#322874'] },
  grey: { label: 'Grey', colors: ['#a3a3a3', '#878787', '#6b6b6b', '#505050', '#373737'] },
  viridis: { label: 'Viridis', colors: ['#482475', '#355f8d', '#21918c', '#44bf70', '#bddf26'] },
  cividis: { label: 'Cividis (colour-blind safe)', colors: ['#0a326a', '#4d566d', '#7f7c75', '#ada476', '#ead156'] },
  magma: { label: 'Magma', colors: ['#140e36', '#641a80', '#b73779', '#f7705c', '#fecf92'] },
  heat: { label: 'Heat', colors: ['#fec965', '#fd923f', '#f54528', '#cb0c22', '#800026'] },
};

export const DEFAULT_PALETTE = { ele: 'blue', speed: 'orange' };

/** The five colours of a palette for a metric (unknown names fall back to its default). */
export function paletteColors(name, metric, reverse = false) {
  const colors = [...(PALETTES[name] || PALETTES[DEFAULT_PALETTE[metric]]).colors];
  return reverse ? colors.reverse() : colors;
}

/** Whole number with thin-space thousands separators: 2 310. */
export const formatNumber = (n) => Math.round(n).toLocaleString('en-US').replace(/,/g, '\u202f');
const group = formatNumber;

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

export const formatKmh = (kmh) => `${kmh.toFixed(1)} km/h`;

export function formatSpeed(metres, seconds) {
  return formatKmh((metres / seconds) * 3.6);
}

/** Clock time in the browser's time zone; with the date when `withDate`. */
export function formatClock(ms, { withDate = false, timeZone } = {}) {
  const opts = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone };
  if (withDate) Object.assign(opts, { day: 'numeric', month: 'short' });
  return new Intl.DateTimeFormat('en-GB', opts).format(new Date(ms));
}

// ---------------------------------------------------------------- units

/** The units offered for each quantity (value → label). */
export const UNITS = {
  distance: { km: 'Kilometres (km)', mi: 'Statute miles (mi)', nm: 'Nautical miles (NM)' },
  speed: { kmh: 'Kilometres per hour (km/h)', mph: 'Miles per hour (mph)', kn: 'Knots (kn)' },
  elevation: { m: 'Metres (m)', ft: 'Feet (ft)' },
};
export const DEFAULT_UNITS = { distance: 'km', speed: 'kmh', elevation: 'm' };

const METRES_PER = { mi: 1609.344, nm: 1852 };
const FEET_PER_METRE = 1 / 0.3048;
const KMH_PER = { kmh: 1, mph: 1.609344, kn: 1.852 };
const SPEED_SYMBOL = { kmh: 'km/h', mph: 'mph', kn: 'kn' };
const DISTANCE_SYMBOL = { km: 'km', mi: 'mi', nm: 'NM' };

/**
 * Conversion and formatting for a choice of units. Values go in as stored: distances and
 * elevations in metres, speeds in km/h. `eleFactor`/`speedFactor` convert those to the
 * units on screen. Unknown choices fall back to metric.
 */
export function unitSystem(choice = {}) {
  const u = { ...DEFAULT_UNITS };
  for (const kind of Object.keys(UNITS)) if (UNITS[kind][choice[kind]]) u[kind] = choice[kind];
  const eleFactor = u.elevation === 'ft' ? FEET_PER_METRE : 1;
  const speedFactor = 1 / KMH_PER[u.speed];
  const fixed = (v) => v.toFixed(v < 1 ? 2 : v < 100 ? 1 : 0);
  const fmt = {
    units: u,
    eleFactor,
    speedFactor,
    eleUnit: u.elevation,
    speedUnit: SPEED_SYMBOL[u.speed],
    distanceUnit: DISTANCE_SYMBOL[u.distance],
    distance(m) {
      if (u.distance === 'km') return formatDistance(m);
      const v = m / METRES_PER[u.distance];
      // Short distances in feet when the rest is in statute miles.
      if (u.distance === 'mi' && v < 0.1) return `${group(m * FEET_PER_METRE)} ft`;
      return `${fixed(v)} ${DISTANCE_SYMBOL[u.distance]}`;
    },
    elevation: (m) => `${group(m * eleFactor)} ${u.elevation}`,
    speed: (kmh) => `${(kmh * speedFactor).toFixed(1)} ${SPEED_SYMBOL[u.speed]}`,
    averageSpeed: (metres, seconds) => fmt.speed((metres / seconds) * 3.6),
    /** A short summary such as "km · km/h · m". */
    summary: () => `${DISTANCE_SYMBOL[u.distance]} · ${SPEED_SYMBOL[u.speed]} · ${u.elevation}`,
  };
  return fmt;
}
