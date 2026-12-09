// End-to-end tests for sharing: share links, public files without sign-in, and Google's picker
// granting access to a shared file (Google faked, except in the last test).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build, serve, launch, FakeDrive, openPage, openState, API_KEY } from './harness.js';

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
const PROJECT_NUMBER = '806043529899';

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

const editorText = (page) => page.$$eval('.cm-content .cm-line', (lines) => lines.map((l) => l.textContent).join('\n'));
const shared = (id) => `?file=${id}`;
// A signed-in miss (404) shows up as a failed request in the console; that's expected here.
const MISSES = [/status of 404/];

async function setup(files) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const drive = new FakeDrive();
  for (const f of files) drive.add(f);
  return { context, drive };
}

test('Copy share link: a short link with the file ID and no account ID', T, async () => {
  const id = 'fileShareLinkAA1';
  const { context, drive } = await setup([{ id, name: 'notes.txt', bytes: 'hi' }]);
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await page.locator('.cm-content').waitFor();
  await page.locator('#menu-btn').click();
  await page.getByRole('button', { name: 'Copy share link' }).click();
  await page.getByText('Link copied').waitFor();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(link, `${origin}/plainsight-editor/?file=${id}`);
  assert.doesNotMatch(await page.locator('#banners').innerText(), /104857600000000000001/, 'no user ID');
  clean(page);
  await context.close();
});

test('a public file opens from a share link without signing in, view only', T, async () => {
  const id = 'filePublicAAAAA1';
  const { context, drive } = await setup([{ id, name: 'route.txt', bytes: 'public text', public: true, granted: false }]);
  const page = await openPage(context, origin, drive, { query: shared(id) });
  await page.locator('#workspace:not([hidden]) .cm-content').waitFor();
  assert.equal(await editorText(page), 'public text');
  assert.equal(await page.locator('#status').textContent(), 'View only');
  await page.getByText('Shared publicly, so it opened without signing in').waitFor();
  assert.equal(await page.evaluate(() => window.__gis), undefined, 'no sign-in');
  assert.ok(drive.calls.length >= 2);
  for (const c of drive.calls) {
    assert.equal(c.auth, '', 'no token sent');
    assert.equal(c.query.key, API_KEY);
  }
  clean(page);
  await context.close();
});

test("Sign in to edit a public file: Google's picker grants it, then it saves", T, async () => {
  const id = 'filePublicEditA1';
  const { context, drive } = await setup([{ id, name: 'route.txt', bytes: 'public', public: true, granted: false }]);
  const page = await openPage(context, origin, drive, { query: shared(id) });
  await page.getByRole('button', { name: 'Sign in to edit' }).click();
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await page.getByRole('heading', { name: 'Allow Plainsight to open this file' }).waitFor();
  await page.getByRole('button', { name: 'Choose the file' }).click();
  await page.locator('#workspace:not([hidden]) .cm-content[contenteditable="true"]').waitFor();
  const log = await page.evaluate(() => window.__pickerLog);
  assert.deepEqual(log.map((l) => [l.appId, l.key, l.ids]), [[PROJECT_NUMBER, API_KEY, id]]);
  assert.match(log[0].token, /^tok-/);
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('!');
  await page.keyboard.press('Control+S');
  await until(() => drive.files.get(id).bytes.toString() === 'public!', 'save');
  clean(page, MISSES);
  await context.close();
});

test('a private shared file: sign in, confirm it in the picker, edit', T, async () => {
  const id = 'filePrivateShar1';
  const { context, drive } = await setup([{ id, name: 'plan.md', mimeType: 'text/markdown', bytes: '# Plan', granted: false }]);
  const page = await openPage(context, origin, drive, { query: shared(id) });
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await page.getByRole('heading', { name: 'Allow Plainsight to open this file' }).waitFor();
  // Closing the picker without choosing keeps the page.
  await page.evaluate(() => { window.__pickerMode = 'cancel'; });
  await page.getByRole('button', { name: 'Choose the file' }).click();
  await page.waitForTimeout(300);
  await page.getByRole('heading', { name: 'Allow Plainsight to open this file' }).waitFor();
  assert.equal(drive.files.get(id).granted, false);
  await page.evaluate(() => { window.__pickerMode = 'pick'; });
  await page.getByRole('button', { name: 'Choose the file' }).click();
  await page.locator('#workspace:not([hidden]) .cm-content[contenteditable="true"]').waitFor();
  assert.equal(await editorText(page), '# Plan');
  assert.equal(await page.title(), 'plan.md – Plainsight');
  clean(page, MISSES);
  await context.close();
});

test('a shared link to a file Plainsight already has opens directly, editable', T, async () => {
  const id = 'fileGrantedShar1';
  const { context, drive } = await setup([{ id, name: 'mine.txt', bytes: 'mine' }]);
  // Signed in earlier (from the start page), so the token is cached.
  const start = await openPage(context, origin, drive);
  await start.getByRole('button', { name: 'Connect Google Drive' }).click();
  await start.getByText('Connected.').waitFor();
  const page = await openPage(context, origin, drive, { query: shared(id) });
  await page.locator('#workspace:not([hidden]) .cm-content[contenteditable="true"]').waitFor();
  assert.equal(await editorText(page), 'mine');
  assert.equal(await page.evaluate(() => window.__pickerLog), undefined, 'no picker');
  clean(start);
  clean(page);
  await context.close();
});

test('a damaged share link says so', T, async () => {
  const { context, drive } = await setup([]);
  const page = await openPage(context, origin, drive, { query: '?file=../../etc' });
  await page.getByText('This Plainsight link is incomplete or damaged').waitFor();
  assert.equal(drive.calls.length, 0);
  clean(page);
  await context.close();
});

// Needs the internet: Google's real picker loader and its iframe, under the page's CSP and
// Trusted Types. With the test's fake key the picker itself shows an error inside its iframe;
// what matters here is that our page lets it load. Set OFFLINE=1 to skip.
test("Google's real file picker loads under the page's CSP", { ...T, skip: !!process.env.OFFLINE }, async () => {
  const id = 'fileRealPickerA1';
  const { context, drive } = await setup([{ id, name: 'x.txt', bytes: 'x', granted: false }]);
  const page = await openPage(context, origin, drive, { query: shared(id), realPicker: true });
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await page.getByRole('button', { name: 'Choose the file' }).click();
  await page.locator('iframe[src^="https://docs.google.com/"]').waitFor({ state: 'attached', timeout: 20000 });
  await page.waitForTimeout(1500);
  assert.equal(await page.evaluate(() => typeof window.google?.picker?.PickerBuilder), 'function');
  // GIS's own button styles are blocked harmlessly (see app.test.js); nothing else may be.
  const unexpected = page.cspViolations.filter((v) => !/^style-src-elem inline$/.test(v));
  assert.deepEqual(unexpected, [], 'CSP violations from the picker');
  await context.close();
});
