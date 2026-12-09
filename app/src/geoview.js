// Map view for GPX, KML and KMZ files: the track on OpenStreetMap, stats, and an elevation
// profile. Loaded on demand (Leaflet and friends are only fetched for these files).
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
  extractLines, countPoints, trackStats, elevationProfile,
  formatDistance, formatDuration, formatMeters, formatSpeed,
} from './geo.js';
import { sanitizeRich } from './safehtml.js';
import { el } from './ui.js';

const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const TILE_TIMEOUT_MS = 10000;
const MAX_KML_BYTES = 200 * 1024 * 1024;
const CANVAS_ABOVE_POINTS = 20000;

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
function popupFor(feature) {
  const p = feature.properties || {};
  const name = typeof p.name === 'string' ? p.name.trim() : '';
  const rawDesc = typeof p.description === 'string' ? p.description : (p.description?.value ?? p.desc ?? '');
  const desc = typeof rawDesc === 'string' ? rawDesc.trim() : '';
  const details = [];
  if (typeof p.time === 'string') details.push(p.time.replace('T', ' ').replace(/\.\d+Z$|Z$/, ' UTC'));
  const coords = feature.geometry?.type === 'Point' ? feature.geometry.coordinates : null;
  if (coords && Number.isFinite(coords[2])) details.push(formatMeters(coords[2]));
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

/** Elevation profile as SVG; calls onHover(point | null) as the pointer moves along it. */
function drawProfile(box, profile, onHover) {
  box.replaceChildren();
  if (profile.length < 2) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const W = 1000;
  const H = 100;
  const total = profile[profile.length - 1].d || 1;
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of profile) {
    lo = Math.min(lo, p.ele);
    hi = Math.max(hi, p.ele);
  }
  const span = Math.max(hi - lo, 10);
  const x = (d) => (d / total) * W;
  const y = (e) => H - 4 - ((e - lo) / span) * (H - 12);
  const line = profile.map((p, i) => `${i ? 'L' : 'M'}${x(p.d).toFixed(1)},${y(p.ele).toFixed(1)}`).join('');
  const chart = svg('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Elevation profile' });
  chart.append(
    svg('path', { d: `${line}L${W},${H}L0,${H}Z`, class: 'area' }),
    svg('path', { d: line, class: 'line', 'vector-effect': 'non-scaling-stroke' }),
  );
  const cursor = svg('line', { y1: 0, y2: H, class: 'cursor', 'vector-effect': 'non-scaling-stroke', visibility: 'hidden' });
  chart.append(cursor);
  const readout = el('div', { class: 'readout', hidden: true });
  box.append(
    chart,
    el('div', { class: 'lbl top', text: formatMeters(hi) }),
    el('div', { class: 'lbl bottom', text: formatMeters(lo) }),
    el('div', { class: 'lbl right', text: formatDistance(total) }),
    readout,
  );
  const pick = (event) => {
    const rect = chart.getBoundingClientRect();
    const d = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1) * total;
    let best = profile[0];
    for (const p of profile) if (Math.abs(p.d - d) < Math.abs(best.d - d)) best = p;
    cursor.setAttribute('x1', x(best.d));
    cursor.setAttribute('x2', x(best.d));
    cursor.setAttribute('visibility', 'visible');
    readout.hidden = false;
    readout.textContent = `${formatDistance(best.d)} · ${formatMeters(best.ele)}`;
    onHover(best);
  };
  chart.addEventListener('pointermove', pick);
  chart.addEventListener('pointerdown', pick);
  chart.addEventListener('pointerleave', () => {
    cursor.setAttribute('visibility', 'hidden');
    readout.hidden = true;
    onHover(null);
  });
}

function statsChips(geojson, lines) {
  const s = trackStats(lines);
  const chips = [];
  const chip = (label, value) => chips.push(el('span', { class: 'chip' }, el('span', { text: label }), ' ', el('b', { text: value })));
  if (lines.length) chip('Distance', formatDistance(s.distance));
  if (s.duration) chip('Time', formatDuration(s.duration));
  if (s.moving) chip('Moving', formatDuration(s.moving));
  if (s.moving && s.distance) chip('Speed', formatSpeed(s.distance, s.moving));
  if (s.ascent !== null && lines.length) {
    chip('Climb', `↑ ${formatMeters(s.ascent)} ↓ ${formatMeters(s.descent)}`);
    chip('Elevation', `${formatMeters(s.minEle)} – ${formatMeters(s.maxEle)}`);
  }
  const points = countPoints(geojson);
  if (points) chip(points === 1 ? 'Place' : 'Places', String(points));
  return chips;
}

/**
 * The view inside `container`. show(geojson) draws (and fits the map the first time);
 * showError(message) reports a parse error and keeps the last good drawing.
 */
export function createGeoView(container) {
  const stats = el('div', { class: 'geo-stats' });
  const error = el('div', { class: 'geo-error', role: 'alert', hidden: true });
  const mapBox = el('div', { class: 'geo-map' });
  const note = el('div', { class: 'geo-note', role: 'status', hidden: true });
  const profileBox = el('div', { class: 'geo-profile', hidden: true });
  container.replaceChildren(stats, error, mapBox, profileBox);

  const map = L.map(mapBox, { zoomControl: true, worldCopyJump: true });
  map.attributionControl.setPrefix(false);
  L.control.scale({ imperial: false }).addTo(map);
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

  let data = null;
  let ends = null;
  let hover = null;
  let fitted = false;
  let bounds = null;

  const onHover = (p) => {
    if (!p) {
      hover?.remove();
      hover = null;
      return;
    }
    const at = [p.lat, p.lon];
    if (hover) hover.setLatLng(at);
    else hover = L.circleMarker(at, { radius: 7, color: '#111827', weight: 3, fillColor: '#fff', fillOpacity: 1, interactive: false, className: 'geo-hover' }).addTo(map);
  };

  function fit() {
    if (!bounds?.isValid() || !mapBox.offsetWidth) return;
    map.fitBounds(bounds, { padding: [24, 24], maxZoom: 16 });
    fitted = true;
  }

  return {
    show(geojson) {
      error.hidden = true;
      const lines = extractLines(geojson);
      const points = lines.reduce((n, l) => n + l.coords.length, 0);
      data?.remove();
      ends?.remove();
      data = L.geoJSON(geojson, {
        renderer: points > CANVAS_ABOVE_POINTS ? L.canvas() : undefined,
        // Leaflet applies `style` to point markers too; they keep their own look.
        style: (f) => (f.geometry?.type === 'Point' ? {} : lineStyle(f)),
        pointToLayer: (f, latlng) => L.circleMarker(latlng, { radius: 7, color: '#fff', weight: 2, fillColor: '#f59e0b', fillOpacity: 1, className: 'geo-place' }),
        onEachFeature: (f, layer) => {
          const content = popupFor(f);
          if (content) layer.bindPopup(content, { maxWidth: 320 });
        },
      }).addTo(map);
      // Places above the lines they sit on.
      data.eachLayer((layer) => { if (layer instanceof L.CircleMarker) layer.bringToFront(); });
      ends = L.layerGroup();
      if (lines.length) {
        const first = lines[0].coords[0];
        const lastLine = lines[lines.length - 1].coords;
        const last = lastLine[lastLine.length - 1];
        L.circleMarker([first[1], first[0]], { radius: 6, color: '#fff', weight: 2, fillColor: '#16a34a', fillOpacity: 1, interactive: false, className: 'geo-start' }).addTo(ends);
        L.circleMarker([last[1], last[0]], { radius: 6, color: '#fff', weight: 2, fillColor: '#dc2626', fillOpacity: 1, interactive: false, className: 'geo-end' }).addTo(ends);
      }
      ends.addTo(map);
      bounds = data.getBounds();
      const chips = statsChips(geojson, lines);
      stats.replaceChildren(...(chips.length ? chips : [el('span', { class: 'chip', text: 'No tracks or places in this file.' })]));
      drawProfile(profileBox, elevationProfile(lines), onHover);
      map.invalidateSize();
      if (!fitted) fit();
      if (!bounds.isValid() && !fitted) map.setView([20, 0], 2);
    },
    showError(text) {
      error.textContent = text;
      error.hidden = false;
      if (!data) map.setView([20, 0], 2);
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
