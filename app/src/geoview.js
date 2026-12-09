// Map view for GPX, KML and KMZ files: the track on OpenStreetMap, stats, elevation and speed
// charts, and colouring the track by elevation or speed. Loaded on demand (Leaflet and
// friends are only fetched for these files).
//
// What leaves the browser: map tiles for the area on screen are fetched from
// tile.openstreetmap.org (OpenStreetMap Foundation), so it learns roughly where you look and
// your IP address. The file itself never leaves. If OSM doesn't answer, the track is drawn on
// a plain background instead.

import './tt-default.js'; // must run before Leaflet: Leaflet writes HTML strings while loading
import L from 'leaflet';
import { gpx, kml } from '@tmcw/togeojson';
import { unzipSync, strFromU8 } from 'fflate';
import {
  extractLines, countPoints, trackStats, trackSeries, autoRange, binOf, colourRuns, chartPoints,
  nearestIndex, PALETTES, DEFAULT_PALETTE, paletteColors, formatDuration, formatClock,
  UNITS, unitSystem,
} from './geo.js';
import { sanitizeRich } from './safehtml.js';
import { el } from './ui.js';

const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const TILE_TIMEOUT_MS = 10000;
const MAX_KML_BYTES = 200 * 1024 * 1024;
const CANVAS_ABOVE_POINTS = 20000;
const BINS = 5;

// DOMParser is a Trusted Types sink. This policy passes text through unchanged, and is used
// only to parse GPX/KML as XML: an XML document from DOMParser is inert (not part of the
// page, no scripts run). Never used for innerHTML.
const xmlPolicy = window.trustedTypes?.createPolicy
  ? window.trustedTypes.createPolicy('plainsight-xml', { createHTML: (s) => s })
  : null;

/**
 * GeoJSON from a GPX/KML text, or the bytes of a KMZ (a zip with a KML inside).
 * The format comes from the XML itself (<gpx> or <kml>), not from the file name.
 */
export function parseGeo(input) {
  let text = input;
  if (input instanceof Uint8Array) {
    let files;
    try {
      files = unzipSync(input, { filter: (f) => /\.kml$/i.test(f.name) && f.originalSize <= MAX_KML_BYTES });
    } catch {
      throw new Error("This KMZ file isn't a valid zip archive.");
    }
    const names = Object.keys(files);
    const name = names.find((n) => /(^|\/)doc\.kml$/i.test(n)) || names[0];
    if (!name) throw new Error('This KMZ file has no KML inside.');
    text = strFromU8(files[name]);
  }
  const doc = new DOMParser().parseFromString(xmlPolicy ? xmlPolicy.createHTML(text) : text, 'application/xml');
  const error = doc.getElementsByTagName('parsererror')[0];
  if (error) {
    const detail = (error.textContent || '').replace(/\s+/g, ' ').replace(/^This page contains the following errors:\s*/i, '').trim();
    throw new Error(`Not valid XML: ${detail.slice(0, 160) || 'parse error'}`);
  }
  const root = doc.documentElement?.localName;
  if (root === 'gpx') return gpx(doc);
  if (root === 'kml') return kml(doc);
  throw new Error(`Not a GPX or KML file (the top element is <${root}>).`);
}

const COLOR = /^#[0-9a-f]{6}$/i;
const ACCENT = '#2563eb';
const isLine = (f) => f.geometry?.type === 'LineString' || f.geometry?.type === 'MultiLineString';

function lineStyle(feature) {
  const p = feature.properties || {};
  return {
    color: COLOR.test(p.stroke) ? p.stroke : ACCENT,
    weight: Math.min(Math.max(Number(p['stroke-width']) || 4, 2), 8),
    opacity: Number.isFinite(Number(p['stroke-opacity'])) ? Math.max(Number(p['stroke-opacity']), 0.4) : 0.9,
    fillColor: COLOR.test(p.fill) ? p.fill : ACCENT,
    fillOpacity: Number.isFinite(Number(p['fill-opacity'])) ? Number(p['fill-opacity']) : 0.2,
  };
}

/** Popup for a feature: name as text, description as cleaned HTML, plus time and elevation. */
function popupFor(feature, fmt) {
  const p = feature.properties || {};
  const name = typeof p.name === 'string' ? p.name.trim() : '';
  const rawDesc = typeof p.description === 'string' ? p.description : (p.description?.value ?? p.desc ?? '');
  const desc = typeof rawDesc === 'string' ? rawDesc.trim() : '';
  const details = [];
  if (typeof p.time === 'string') details.push(p.time.replace('T', ' ').replace(/\.\d+Z$|Z$/, ' UTC'));
  const coords = feature.geometry?.type === 'Point' ? feature.geometry.coordinates : null;
  if (coords && Number.isFinite(coords[2])) details.push(fmt.elevation(coords[2]));
  if (!name && !desc && !details.length) return null;
  const box = el('div', { class: 'geo-popup' });
  if (name) box.append(el('strong', { text: name }));
  if (desc) {
    const body = el('div', { class: 'geo-desc' });
    body.innerHTML = sanitizeRich(desc);
    box.append(body);
  }
  if (details.length) box.append(el('div', { class: 'geo-meta', text: details.join(' · ') }));
  return box;
}

const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}) => {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
};

// The two measures. Units come from the unit system (geo.js): elevation in m or ft, speed in
// km/h, mph or kn; the colour range is edited in those units.
const METRICS = {
  ele: { label: 'Elevation', step: 10, digits: 0 },
  speed: { label: 'Speed', step: 0.5, digits: 1 },
};

function statsChips(geojson, lines, fmt) {
  const s = trackStats(lines);
  const chips = [];
  const chip = (label, value) => chips.push(el('span', { class: 'chip' }, el('span', { text: label }), ' ', el('b', { text: value })));
  if (lines.length) chip('Distance', fmt.distance(s.distance));
  if (s.duration) chip('Time', formatDuration(s.duration));
  if (s.moving) chip('Moving', formatDuration(s.moving));
  if (s.moving && s.distance) chip('Speed', fmt.averageSpeed(s.distance, s.moving));
  if (s.ascent !== null && lines.length) {
    chip('Climb', `↑ ${fmt.elevation(s.ascent)} ↓ ${fmt.elevation(s.descent)}`);
    chip('Elevation', `${fmt.elevation(s.minEle)} – ${fmt.elevation(s.maxEle)}`);
  }
  const points = countPoints(geojson);
  if (points) chip(points === 1 ? 'Place' : 'Places', String(points));
  return chips;
}

/**
 * The "Colour" control on the map: Plain / Elevation / Speed, a palette and Reverse, and for
 * elevation and speed a legend of five bins with editable lowest and highest values and an
 * Auto (reset) button.
 */
function colourControl({ onMode, onRange, onAuto, onPalette, onReverse }) {
  const select = el('select', { class: 'mode', 'aria-label': 'Colour the track by' },
    el('option', { value: 'plain', text: 'Plain' }),
    el('option', { value: 'ele', text: 'Elevation' }),
    el('option', { value: 'speed', text: 'Speed' }));
  const palette = el('select', { class: 'palette', 'aria-label': 'Palette', hidden: true },
    Object.entries(PALETTES).map(([value, p]) => el('option', { value, text: p.label })));
  const reverse = el('button', { type: 'button', class: 'reverse', text: '⇄', title: 'Reverse the colours', 'aria-label': 'Reverse the colours', 'aria-pressed': 'false' });
  const min = el('input', { type: 'number', inputmode: 'decimal', class: 'range-min', 'aria-label': 'Lowest value' });
  const max = el('input', { type: 'number', inputmode: 'decimal', class: 'range-max', 'aria-label': 'Highest value' });
  const swatches = Array.from({ length: BINS }, () => el('span', { class: 'swatch' }));
  const unit = el('span', { class: 'unit' });
  const auto = el('button', { type: 'button', class: 'auto', text: 'Auto', title: "Reset to this track's range" });
  const legend = el('div', { class: 'legend', hidden: true }, min, el('span', { class: 'swatches' }, swatches), max, unit, reverse, auto);
  const box = el('div', { class: 'geo-colour' }, el('div', { class: 'row' }, el('label', {}, el('span', { text: 'Colour' }), select), palette), legend);
  L.DomEvent.disableClickPropagation(box);
  L.DomEvent.disableScrollPropagation(box);

  select.addEventListener('change', () => onMode(select.value));
  palette.addEventListener('change', () => onPalette(palette.value));
  reverse.addEventListener('click', () => onReverse(reverse.getAttribute('aria-pressed') !== 'true'));
  const changed = () => {
    const lo = Number(min.value);
    const hi = Number(max.value);
    const ok = min.value !== '' && max.value !== '' && Number.isFinite(lo) && Number.isFinite(hi) && hi > lo;
    min.setAttribute('aria-invalid', String(!ok));
    max.setAttribute('aria-invalid', String(!ok));
    if (ok) onRange([lo, hi]);
  };
  min.addEventListener('change', changed);
  max.addEventListener('change', changed);
  auto.addEventListener('click', onAuto);

  const Control = L.Control.extend({ onAdd: () => box });
  return {
    control: new Control({ position: 'topright' }),
    update({ mode, available, range, colors, paletteName, reversed, unitLabel }) {
      for (const option of select.options) option.disabled = option.value !== 'plain' && !available[option.value];
      select.value = mode;
      legend.hidden = mode === 'plain' || !range;
      palette.hidden = legend.hidden;
      if (legend.hidden) return;
      palette.value = paletteName;
      reverse.setAttribute('aria-pressed', String(reversed));
      const metric = METRICS[mode];
      const [lo, hi] = range;
      min.value = String(+lo.toFixed(metric.digits));
      max.value = String(+hi.toFixed(metric.digits));
      min.step = String(metric.step);
      max.step = String(metric.step);
      min.removeAttribute('aria-invalid');
      max.removeAttribute('aria-invalid');
      unit.textContent = unitLabel;
      const width = (hi - lo) / BINS;
      swatches.forEach((s, i) => {
        s.style.backgroundColor = colors[i];
        const from = i === 0 ? `below ${(lo + width).toFixed(metric.digits)}` : null;
        const to = i === BINS - 1 ? `${(lo + width * i).toFixed(metric.digits)} and above` : null;
        s.title = `${from || to || `${(lo + width * i).toFixed(metric.digits)}–${(lo + width * (i + 1)).toFixed(metric.digits)}`} ${unitLabel}`;
      });
    },
  };
}

/**
 * The view inside `container`. show(geojson) draws (and fits the map the first time);
 * showError(message) reports a parse error and keeps the last good drawing.
 * `prefs` ({get, set}) remembers the colour mode and the charts' x axis.
 */
export function createGeoView(container, { prefs } = {}) {
  const pref = prefs || { get: (k, d) => d, set: () => {} };
  const stats = el('div', { class: 'geo-stats' });
  const error = el('div', { class: 'geo-error', role: 'alert', hidden: true });
  const mapBox = el('div', { class: 'geo-map' });
  const note = el('div', { class: 'geo-note', role: 'status', hidden: true });
  const charts = el('div', { class: 'geo-charts', hidden: true });
  container.replaceChildren(stats, error, mapBox, charts);

  // Units: distance, speed and elevation, each chosen separately and remembered.
  const readUnits = () => ({
    distance: pref.get('geo.units.distance'),
    speed: pref.get('geo.units.speed'),
    elevation: pref.get('geo.units.elevation'),
  });
  let fmt = unitSystem(readUnits());
  const unitsButton = el('button', { type: 'button', class: 'units-btn', 'aria-haspopup': 'true', 'aria-expanded': 'false', title: 'Units' });
  const unitSelects = {};
  const unitsPanel = el('div', { class: 'geo-units', hidden: true }, Object.entries({ distance: 'Distance', speed: 'Speed', elevation: 'Elevation' }).map(([kind, label]) => {
    const select = el('select', { 'data-kind': kind }, Object.entries(UNITS[kind]).map(([value, text]) => el('option', { value, text })));
    select.addEventListener('change', () => {
      pref.set(`geo.units.${kind}`, select.value);
      fmt = unitSystem(readUnits());
      // Ranges typed in the old units would mean something else now.
      userRange.ele = null;
      userRange.speed = null;
      if (geojson) render();
    });
    unitSelects[kind] = select;
    return el('label', {}, el('span', { text: label }), select);
  }));
  const unitsBox = el('div', { class: 'units' }, unitsButton, unitsPanel);
  const closeUnits = () => {
    unitsPanel.hidden = true;
    unitsButton.setAttribute('aria-expanded', 'false');
  };
  unitsButton.addEventListener('click', (e) => {
    e.stopPropagation();
    unitsPanel.hidden = !unitsPanel.hidden;
    unitsButton.setAttribute('aria-expanded', String(!unitsPanel.hidden));
  });
  document.addEventListener('click', (e) => { if (!unitsBox.contains(e.target)) closeUnits(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeUnits(); });

  const map = L.map(mapBox, { zoomControl: true, worldCopyJump: true });
  map.attributionControl.setPrefix(false);
  // Places, start/end and the hover marker live in their own pane above the tracks, so they
  // stay on top whatever order Leaflet draws in.
  map.createPane('geo-top').style.zIndex = 450;
  // Leaflet's scale bar knows metric and imperial (mi/ft); nautical miles fall back to metric.
  // Replaced only when its units change: a scale bar removed before the map has loaded would
  // still run its deferred first update, on a map it no longer has.
  let scale = null;
  let scaleImperial = null;
  const drawScale = () => {
    const imperial = fmt.units.distance === 'mi';
    if (imperial === scaleImperial) return;
    scaleImperial = imperial;
    scale?.remove();
    scale = L.control.scale({ metric: !imperial, imperial }).addTo(map);
  };
  drawScale();
  mapBox.append(note);

  // Tiles, and the plain-background fallback when OpenStreetMap doesn't answer.
  const tiles = L.tileLayer(TILES, { maxZoom: 19, attribution: ATTRIBUTION });
  let loaded = 0;
  let failed = 0;
  let timer = 0;
  const fallback = () => {
    clearTimeout(timer);
    if (!map.hasLayer(tiles)) return;
    map.removeLayer(tiles);
    mapBox.classList.add('no-tiles');
    note.replaceChildren(
      el('span', { text: "OpenStreetMap isn't responding, so the track is shown without a map." }),
      el('button', { type: 'button', text: 'Retry', onclick: retry }),
    );
    note.hidden = false;
  };
  function retry() {
    note.hidden = true;
    mapBox.classList.remove('no-tiles');
    loaded = 0;
    failed = 0;
    tiles.addTo(map);
  }
  tiles.on('loading', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (loaded === 0) fallback(); }, TILE_TIMEOUT_MS);
  });
  tiles.on('tileload', () => { loaded++; });
  tiles.on('load', () => clearTimeout(timer));
  tiles.on('tileerror', () => {
    failed++;
    if (loaded === 0 && failed >= 3) fallback();
  });
  tiles.addTo(map);

  // State of the current drawing.
  let geojson = null;
  let series = [];
  let renderer;
  let others = null; // points, polygons and anything that isn't a plain line
  let lines = null; // the tracks: plain, or coloured runs over a dark casing
  let ends = null;
  let hover = null;
  let fitted = false;
  let bounds = null;
  let mode = pref.get('geo.colour', 'plain');
  const userRange = { ele: null, speed: null }; // null: automatic
  const paletteOf = (metric) => pref.get(`geo.palette.${metric}`, DEFAULT_PALETTE[metric]);
  const reversedOf = (metric) => pref.get(`geo.reverse.${metric}`, false) === true;
  const available = { ele: false, speed: false };
  const factorOf = (metric) => (metric === 'ele' ? fmt.eleFactor : fmt.speedFactor);
  const unitOf = (metric) => (metric === 'ele' ? fmt.eleUnit : fmt.speedUnit);
  const formatOf = (metric) => (metric === 'ele' ? fmt.elevation : fmt.speed);
  // Ranges are in the units on screen.
  const rangeFor = (metric) => userRange[metric] || autoRange(series, metric, factorOf(metric));

  const colours = colourControl({
    onMode(value) {
      mode = value;
      pref.set('geo.colour', value);
      drawLines();
    },
    onRange(range) {
      userRange[mode] = range;
      drawLines();
    },
    onAuto() {
      userRange[mode] = null;
      drawLines();
    },
    onPalette(name) {
      pref.set(`geo.palette.${mode}`, name);
      drawLines();
    },
    onReverse(value) {
      pref.set(`geo.reverse.${mode}`, value);
      drawLines();
    },
  });
  colours.control.addTo(map);

  const onHover = (p) => {
    if (!p) {
      hover?.remove();
      hover = null;
      return;
    }
    const at = [p.lat, p.lon];
    if (hover) hover.setLatLng(at);
    else hover = L.circleMarker(at, { pane: 'geo-top', radius: 7, color: '#111827', weight: 3, fillColor: '#fff', fillOpacity: 1, interactive: false, className: 'geo-hover' }).addTo(map);
  };

  function bindPopups(feature, layer) {
    const content = popupFor(feature, fmt);
    if (content) layer.bindPopup(content, { maxWidth: 320 });
  }

  function drawLines() {
    lines?.remove();
    const active = mode !== 'plain' && available[mode] ? mode : 'plain';
    const range = active === 'plain' ? null : rangeFor(active);
    const colors = range ? paletteColors(paletteOf(active), active, reversedOf(active)) : null;
    if (!range) {
      lines = L.geoJSON({ type: 'FeatureCollection', features: geojson.features.filter(isLine) }, {
        renderer,
        style: lineStyle,
        onEachFeature: bindPopups,
      });
    } else {
      lines = L.layerGroup();
      // A dark casing keeps the light end of the ramp visible on the light map.
      for (const pts of series) {
        L.polyline(pts.map((p) => [p.lat, p.lon]), { renderer, color: '#1f2937', weight: 8, opacity: 0.4, interactive: false, className: 'geo-casing' }).addTo(lines);
      }
      for (const pts of series) {
        for (const run of colourRuns(pts, active, range, BINS, factorOf(active))) {
          L.polyline(run.coords, {
            renderer,
            color: run.bin < 0 ? '#9ca3af' : colors[run.bin],
            weight: 5,
            opacity: 1,
            interactive: false,
            className: `geo-run geo-bin-${run.bin}`,
          }).addTo(lines);
        }
      }
    }
    lines.addTo(map);
    colours.update({ mode: active, available, range, colors, paletteName: range ? paletteOf(active) : null, reversed: range ? reversedOf(active) : false, unitLabel: range ? unitOf(active) : '' });
  }

  /** Elevation and speed charts, stacked, sharing one x axis (distance or time). */
  function drawCharts() {
    charts.replaceChildren();
    const hasTime = available.speed;
    const xKey = hasTime && pref.get('geo.x', 'd') === 't' ? 't' : 'd';
    const metrics = ['ele', 'speed'].filter((m) => available[m]);
    if (!metrics.length) {
      charts.hidden = true;
      return;
    }
    charts.hidden = false;
    // Every point with an x, for the shared readout and the marker on the map.
    const base = chartPoints(series, xKey, 'lat', 5000);
    const x0 = base[0][xKey];
    const x1 = base[base.length - 1][xKey];
    const spanX = x1 - x0 || 1;
    const W = 1000;
    const H = 60;
    const xs = (x) => ((x - x0) / spanX) * W;

    const rows = metrics.map((m) => {
      const pts = chartPoints(series, xKey, m);
      const values = pts.map((p) => p[m]);
      let lo = Math.min(...values);
      let hi = Math.max(...values);
      if (m === 'speed') {
        // Speed starts at 0; the top is the 99th percentile so a GPS spike doesn't squash the rest.
        const sorted = [...values].sort((a, b) => a - b);
        lo = 0;
        hi = Math.max(sorted[Math.floor((sorted.length - 1) * 0.99)] * 1.05, 1);
      }
      const span = Math.max(hi - lo, m === 'ele' ? 10 : 1);
      const ys = (v) => H - 3 - ((Math.min(Math.max(v, lo), lo + span) - lo) / span) * (H - 6);
      const path = pts.map((p, i) => `${i ? 'L' : 'M'}${xs(p[xKey]).toFixed(1)},${ys(p[m]).toFixed(1)}`).join('');
      const plot = svg('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': `${METRICS[m].label} by ${xKey === 't' ? 'time' : 'distance'}` });
      if (m === 'ele') plot.append(svg('path', { d: `${path}L${xs(pts[pts.length - 1][xKey])},${H}L${xs(pts[0][xKey])},${H}Z`, class: 'area' }));
      plot.append(svg('path', { d: path, class: 'line', 'vector-effect': 'non-scaling-stroke' }));
      const cursor = svg('line', { y1: 0, y2: H, class: 'cursor', 'vector-effect': 'non-scaling-stroke', visibility: 'hidden' });
      plot.append(cursor);
      const value = el('b', { class: 'value' });
      const head = el('div', { class: 'head' },
        el('span', { class: 'title', text: METRICS[m].label }),
        el('span', { class: 'range', text: `${formatOf(m)(lo)} – ${formatOf(m)(lo + span)}` }),
        value);
      charts.append(el('div', { class: `geo-chart ${m}` }, head, plot));
      return { m, pts, cursor, value, plot };
    });

    // The x axis: ends, the shared readout, and the Distance / Time switch.
    const withDate = xKey === 't' && spanX > 20 * 3600 * 1000;
    const xLabel = (x) => (xKey === 't' ? formatClock(x, { withDate }) : fmt.distance(x));
    const readout = el('span', { class: 'readout' });
    const axis = el('div', { class: 'geo-xaxis' }, el('span', { text: xLabel(x0) }), readout, el('span', { text: xLabel(x1) }));
    if (hasTime) {
      const seg = el('span', { class: 'seg small', role: 'group', 'aria-label': 'Charts by' });
      for (const [key, label] of [['d', 'Distance'], ['t', 'Time']]) {
        seg.append(el('button', {
          type: 'button',
          text: label,
          'aria-pressed': String(key === xKey),
          onclick: () => {
            pref.set('geo.x', key);
            drawCharts();
          },
        }));
      }
      axis.append(seg);
    }
    charts.append(axis);

    const show = (x) => {
      const p = base[nearestIndex(base, xKey, x)];
      for (const row of rows) {
        const q = row.pts[nearestIndex(row.pts, xKey, p[xKey])];
        row.cursor.setAttribute('x1', xs(p[xKey]));
        row.cursor.setAttribute('x2', xs(p[xKey]));
        row.cursor.setAttribute('visibility', 'visible');
        row.value.textContent = formatOf(row.m)(q[row.m]);
      }
      const parts = [fmt.distance(p.d)];
      if (Number.isFinite(p.t)) parts.push(formatClock(p.t, { withDate }));
      readout.textContent = parts.join(' · ');
      onHover(p);
    };
    const clear = () => {
      for (const row of rows) {
        row.cursor.setAttribute('visibility', 'hidden');
        row.value.textContent = '';
      }
      readout.textContent = '';
      onHover(null);
    };
    for (const row of rows) {
      const pick = (event) => {
        const rect = row.plot.getBoundingClientRect();
        show(x0 + Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1) * spanX);
      };
      row.plot.addEventListener('pointermove', pick);
      row.plot.addEventListener('pointerdown', pick);
      row.plot.addEventListener('pointerleave', clear);
    }
  }

  function fit() {
    if (!bounds?.isValid() || !mapBox.offsetWidth) return;
    map.fitBounds(bounds, { padding: [24, 24], maxZoom: 16 });
    fitted = true;
  }

  /** Draw geojson (already parsed) with the current units, keeping the map where it is. */
  function render() {
    {
      const extracted = extractLines(geojson);
      series = trackSeries(extracted);
      const points = extracted.reduce((n, l) => n + l.coords.length, 0);
      renderer = points > CANVAS_ABOVE_POINTS ? L.canvas() : undefined;
      available.ele = series.some((pts) => pts.some((p) => p.ele !== null));
      available.speed = series.some((pts) => pts.some((p) => p.speed !== null));

      others?.remove();
      ends?.remove();
      others = L.geoJSON({ type: 'FeatureCollection', features: geojson.features.filter((f) => !isLine(f)) }, {
        // Leaflet applies `style` to point markers too; they keep their own look.
        style: (f) => (f.geometry?.type === 'Point' ? {} : lineStyle(f)),
        pointToLayer: (f, latlng) => L.circleMarker(latlng, { pane: 'geo-top', radius: 7, color: '#fff', weight: 2, fillColor: '#f59e0b', fillOpacity: 1, className: 'geo-place' }),
        onEachFeature: bindPopups,
      }).addTo(map);
      ends = L.layerGroup();
      if (extracted.length) {
        const first = extracted[0].coords[0];
        const lastLine = extracted[extracted.length - 1].coords;
        const last = lastLine[lastLine.length - 1];
        L.circleMarker([first[1], first[0]], { pane: 'geo-top', radius: 6, color: '#fff', weight: 2, fillColor: '#16a34a', fillOpacity: 1, interactive: false, className: 'geo-start' }).addTo(ends);
        L.circleMarker([last[1], last[0]], { pane: 'geo-top', radius: 6, color: '#fff', weight: 2, fillColor: '#dc2626', fillOpacity: 1, interactive: false, className: 'geo-end' }).addTo(ends);
      }
      ends.addTo(map);
      drawLines();

      bounds = L.latLngBounds([]);
      if (others.getLayers().length) bounds.extend(others.getBounds());
      for (const pts of series) for (const p of pts) bounds.extend([p.lat, p.lon]);
      const chips = statsChips(geojson, extracted, fmt);
      stats.replaceChildren(...(chips.length ? chips : [el('span', { class: 'chip', text: 'No tracks or places in this file.' })]), unitsBox);
      unitsButton.textContent = `Units: ${fmt.summary()}`;
      for (const [kind, select] of Object.entries(unitSelects)) select.value = fmt.units[kind];
      drawScale();
      drawCharts();
      map.invalidateSize();
      if (!fitted) fit();
      if (!bounds.isValid() && !fitted) map.setView([20, 0], 2);
    }
  }

  return {
    show(data) {
      error.hidden = true;
      geojson = data;
      render();
    },
    showError(text) {
      error.textContent = text;
      error.hidden = false;
      if (!geojson) map.setView([20, 0], 2);
    },
    /** After the view becomes visible or changes size. */
    resize() {
      map.invalidateSize();
      if (!fitted) fit();
    },
    destroy() {
      clearTimeout(timer);
      map.remove();
      container.replaceChildren();
    },
  };
}
