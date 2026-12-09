// End-to-end tests for the GPX / KML / KMZ map view (Google and OpenStreetMap faked).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { build, serve, launch, FakeDrive, openPage, openState } from './harness.js';

let browser;
let server;
let origin;

before(async () => {
  build();
  ({ server, origin } = await serve());
  browser = await launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});

const T = { timeout: 60000 };

function clean(page, allowed = []) {
  const unexpected = page.cspViolations.filter((v) => !allowed.some((re) => re.test(v)));
  assert.deepEqual(unexpected, [], 'unexpected CSP violations');
  assert.deepEqual(page.errors.filter((e) => !allowed.some((re) => re.test(e))), [], 'console/page errors');
  assert.deepEqual(page.dialogs, [], 'browser dialogs');
}

async function until(check, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function openAndSignIn(files, name, opts = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const drive = new FakeDrive();
  for (const f of files) drive.add(f);
  const page = await openPage(context, origin, drive, { state: openState(files[0].id), ...opts });
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  return { context, drive, page };
}

// Three points due north, ~1.11 km apart, 4 minutes apart, up 20 m and down 10 m, plus a hut.
const GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">
  <wpt lat="47.010" lon="8.500"><ele>515</ele><name>Hut</name><desc>Open in summer</desc></wpt>
  <trk><name>Morning walk</name><trkseg>
    <trkpt lat="47.000" lon="8.500"><ele>500</ele><time>2026-06-01T08:00:00Z</time></trkpt>
    <trkpt lat="47.010" lon="8.500"><ele>520</ele><time>2026-06-01T08:04:00Z</time></trkpt>
    <trkpt lat="47.020" lon="8.500"><ele>510</ele><time>2026-06-01T08:08:00Z</time></trkpt>
  </trkseg></trk>
</gpx>
`;

const statsText = (page) => page.locator('.geo-stats').innerText();

test('a GPX file opens on the map with stats and an elevation profile', T, async () => {
  const id = 'fileGpxAAAAAAAA1';
  const { context, page } = await openAndSignIn([{ id, name: 'walk.gpx', mimeType: 'application/gpx+xml', bytes: GPX }]);
  await page.locator('.geo-map path.leaflet-interactive').first().waitFor({ state: 'attached' });
  assert.equal(await page.locator('#view-mode button[aria-pressed="true"]').textContent(), 'Map');
  assert.deepEqual(await page.locator('#view-mode button').allTextContents(), ['Map', 'Split', 'Edit']);
  assert.equal(await page.locator('.editor').isVisible(), false, 'map view, not the editor');
  await until(async () => /Distance\s+2\.2 km/.test(await statsText(page)), 'stats');
  const stats = await statsText(page);
  assert.match(stats, /Time\s+8 min/);
  assert.match(stats, /Climb\s+↑ 20 m ↓ 10 m/);
  assert.match(stats, /Elevation\s+500 m – 520 m/);
  assert.match(stats, /Place\s+1/);
  // The track and the hut are drawn; start and end are marked.
  assert.ok(await page.locator('.geo-map path.leaflet-interactive').count() >= 2);
  assert.equal(await page.locator('.geo-map path.geo-start').count(), 1);
  // Tiles came from OpenStreetMap, with only our origin as referrer, and the attribution shows.
  await until(() => page.tileRequests.length > 0, 'tile requests');
  assert.ok(page.tileRequests.every((r) => r.referer === new URL(origin).origin + '/'), JSON.stringify(page.tileRequests[0]));
  assert.match(await page.locator('.leaflet-control-attribution').innerText(), /OpenStreetMap/);
  assert.equal(await page.locator('.leaflet-control-zoom-in').innerText(), '+');
  // Hovering the elevation profile marks the spot on the map.
  const box = await page.locator('.geo-profile svg').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.locator('.geo-map path.geo-hover').waitFor({ state: 'attached' });
  assert.match(await page.locator('.geo-profile .readout').innerText(), /km · 5\d\d m/);
  // The waypoint's popup.
  await page.locator('.geo-map path.geo-place').click({ force: true });
  await page.locator('.leaflet-popup-content', { hasText: 'Hut' }).waitFor();
  assert.match(await page.locator('.leaflet-popup-content').innerText(), /Open in summer/);
  clean(page);
  await context.close();
});

test('without OpenStreetMap the track is drawn on a plain background; Retry brings tiles back', T, async () => {
  const id = 'fileGpxNoTiles01';
  const { context, page } = await openAndSignIn([{ id, name: 'walk.gpx', bytes: GPX }], 'walk.gpx', { tiles: 'fail' });
  await page.getByText("OpenStreetMap isn't responding").waitFor();
  assert.ok(await page.locator('.geo-map.no-tiles').count());
  assert.ok(await page.locator('.geo-map path.leaflet-interactive').count() >= 1, 'track still drawn');
  page.tiles = 'ok';
  await page.getByRole('button', { name: 'Retry' }).click();
  await until(async () => (await page.locator('.geo-map.no-tiles').count()) === 0, 'tiles back');
  await until(async () => page.locator('.geo-map img.leaflet-tile-loaded').count().then((n) => n > 0), 'tiles loaded');
  clean(page, [/ERR_CONNECTION_REFUSED/, /Failed to load resource/]);
  await context.close();
});

// Chrome reports a blocked inline handler while DOMPurify's inert parser reads the onerror
// attribute below (before DOMPurify strips it): the CSP doing its job, nothing runs.
const HANDLER_PARSED = /^script-src-attr inline/;

const KML = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document>
  <Style id="red"><LineStyle><color>ff0000ff</color><width>3</width></LineStyle></Style>
  <Placemark>
    <name>&lt;b&gt;Name&lt;/b&gt;</name>
    <description><![CDATA[<p>Hello <b>bold</b></p><script>window.__pwned=1</script><img src="x" onerror="window.__pwned=2"><a href="javascript:window.__pwned=3">js</a> <a href="https://example.com/info">web</a>]]></description>
    <Point><coordinates>8.50,47.39,410</coordinates></Point>
  </Placemark>
  <Placemark><name>Route</name><styleUrl>#red</styleUrl>
    <LineString><coordinates>8.54,47.37,410 8.55,47.38,420 8.56,47.38,415</coordinates></LineString>
  </Placemark>
</Document></kml>
`;

test('KML: styles are used, and descriptions are cleaned before they are shown', T, async () => {
  const id = 'fileKmlAAAAAAAA1';
  const { context, page } = await openAndSignIn([{ id, name: 'places.kml', mimeType: 'application/vnd.google-earth.kml+xml', bytes: KML }]);
  await page.locator('.geo-map path.leaflet-interactive').first().waitFor({ state: 'attached' });
  // KML colours are aabbggrr: ff0000ff is red.
  assert.equal(await page.locator('.geo-map path.leaflet-interactive[stroke="#ff0000"]').count(), 1);
  const placemark = page.locator('.geo-map path.leaflet-interactive:not([stroke="#ff0000"])').first();
  await placemark.click({ force: true });
  const popup = page.locator('.leaflet-popup-content');
  await popup.waitFor();
  assert.equal(await popup.locator('strong').first().innerText(), '<b>Name</b>', 'name shown as text');
  assert.equal(await popup.locator('.geo-desc b').innerText(), 'bold');
  assert.equal(await popup.locator('script, [onerror], a[href^="javascript"]').count(), 0);
  assert.equal(await popup.locator('a', { hasText: 'js' }).getAttribute('href'), null);
  assert.equal(await popup.locator('a', { hasText: 'web' }).getAttribute('rel'), 'noopener noreferrer');
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  // The cleaned <img src="x"> is a harmless relative image that 404s.
  clean(page, [HANDLER_PARSED, /404/, /Failed to load resource/, /inline event handler/]);
  await context.close();
});

test('KMZ opens on the map, view only', T, async () => {
  const id = 'fileKmzAAAAAAAA1';
  const kmz = Buffer.from(zipSync({ 'doc.kml': strToU8(KML), 'files/readme.txt': strToU8('not kml') }));
  const { context, page } = await openAndSignIn([{ id, name: 'places.kmz', mimeType: 'application/vnd.google-earth.kmz', bytes: kmz }]);
  await page.locator('.geo-map path.leaflet-interactive').first().waitFor({ state: 'attached' });
  assert.equal(await page.locator('#view-mode').isVisible(), false, 'no Edit for a zip');
  assert.equal(await page.locator('#status').textContent(), 'View only');
  assert.equal(await page.locator('#save').isVisible(), false);
  assert.match(await statsText(page), /Distance/);
  clean(page, [HANDLER_PARSED, /404/, /Failed to load resource/, /inline event handler/]);
  await context.close();
});

test('Split view: the map follows the text, and broken XML is reported', T, async () => {
  const id = 'fileGpxSplitAAA1';
  const { context, drive, page } = await openAndSignIn([{ id, name: 'walk.gpx', bytes: GPX }]);
  await until(async () => /Distance\s+2\.2 km/.test(await statsText(page)), 'first stats');
  await page.getByRole('button', { name: 'Split' }).click();
  await page.locator('.cm-content').waitFor();
  assert.equal(await page.locator('.geo-map').isVisible(), true);
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+A');
  await page.keyboard.insertText('<gpx xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg><trkpt lat="47.0" lon="8.5"/><trkpt lat="47.1" lon="8.5"/></trkseg></trk></gpx>');
  await until(async () => /Distance\s+11\.1 km/.test(await statsText(page)), 'stats follow the text');
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('<oops');
  await page.locator('.geo-error', { hasText: 'Not valid XML' }).waitFor();
  assert.match(await statsText(page), /Distance\s+11\.1 km/, 'last good drawing kept');
  // The edits save as usual (on request).
  await page.keyboard.press('Control+S');
  await until(() => drive.files.get(id).bytes.toString().endsWith('<oops'), 'save');
  // Replacing a multi-line selection in a syntax-highlighted document makes Chrome's own
  // editing code try an inline style (seen with any .xml file, map or not); the CSP blocks
  // it and CodeMirror redraws from its own state.
  clean(page, [/^style-src-attr inline/, /Applying inline style violates/]);
  await context.close();
});

test('Markdown keeps Edit / Split / Preview, starting in Edit', T, async () => {
  const id = 'fileMdModesAAAA1';
  const { context, page } = await openAndSignIn([{ id, name: 'notes.md', mimeType: 'text/markdown', bytes: '# Hi\n' }]);
  await page.locator('.cm-content').waitFor();
  assert.deepEqual(await page.locator('#view-mode button').allTextContents(), ['Edit', 'Split', 'Preview']);
  assert.equal(await page.locator('#view-mode button[aria-pressed="true"]').textContent(), 'Edit');
  clean(page);
  await context.close();
});
