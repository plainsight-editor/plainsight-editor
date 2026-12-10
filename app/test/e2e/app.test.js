// End-to-end tests: the built page in Chromium under its real CSP, Google faked.
// Run: npm run test:e2e   (set CHROMIUM_PATH to use a specific browser binary)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build, serve, launch, FakeDrive, openPage, openState, BASE } from './harness.js';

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
const IDLE = 3500; // long enough that an autosave (there is none) would have happened
const USER = '104857600000000000001';

function legacy(text, encoding) {
  const all = new TextDecoder(encoding).decode(new Uint8Array(256).map((_, i) => i));
  return Buffer.from([...text].map((ch) => all.indexOf(ch)));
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

async function signIn(page) {
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await page.locator('#workspace:not([hidden]) .cm-content').waitFor();
}

async function typeAtEnd(page, text) {
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
}

/** Saving happens only on request: Ctrl+S in the editor. */
const saveNow = (page) => page.keyboard.press('Control+S');

function clean(page, allowed = []) {
  const unexpected = page.cspViolations.filter((v) => !allowed.some((re) => re.test(v)));
  assert.deepEqual(unexpected, [], 'unexpected CSP violations');
  assert.deepEqual(page.errors.filter((e) => !allowed.some((re) => re.test(e))), [], 'console/page errors');
  assert.deepEqual(page.dialogs, [], 'browser dialogs');
}

async function fresh(files = []) {
  const context = await browser.newContext();
  const drive = new FakeDrive();
  for (const f of files) drive.add(f);
  return { context, drive };
}

test('landing page: connect adds the Open with permission', T, async () => {
  const { context, drive } = await fresh();
  const page = await openPage(context, origin, drive);
  await page.getByRole('button', { name: 'Connect Google Drive' }).click();
  await page.getByText('Connected.').waitFor();
  const gis = await page.evaluate(() => window.__gis);
  assert.match(gis[0].scope, /drive\.file/);
  assert.match(gis[0].scope, /drive\.install/);
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('top')), true);
  clean(page);
  await context.close();
});

test('the privacy page is linked from the start page and loads cleanly', T, async () => {
  const { context, drive } = await fresh();
  const page = await openPage(context, origin, drive);
  await page.getByRole('link', { name: 'Privacy' }).click();
  await page.getByRole('heading', { name: 'Privacy', level: 1 }).waitFor();
  assert.match(await page.locator('main').innerText(), /Limited Use requirements/);
  assert.match(await page.locator('main').innerText(), /tile\.openstreetmap\.org/);
  assert.equal(await page.locator('script').count(), 0, 'no scripts on the privacy page');
  // Its stylesheet applies (the page is visible without any script).
  assert.equal(await page.locator('body').evaluate((b) => getComputedStyle(b).visibility), 'visible');
  assert.notEqual(await page.locator('main').evaluate((m) => getComputedStyle(m).maxWidth), 'none');
  clean(page);
  await context.close();
});

test('open a UTF-8 file, edit, save in place', T, async () => {
  const id = 'fileUTF8AAAAAAA1';
  const { context, drive } = await fresh([{ id, name: 'notes.txt', bytes: 'Hello\nworld\n' }]);
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await signIn(page);
  assert.equal(await page.evaluate(() => window.__gis[0].hint), USER, 'Drive user passed as login hint');
  assert.equal(await editorText(page), 'Hello\nworld\n');
  assert.equal(await page.title(), 'notes.txt – Plainsight');
  await page.locator('#status[data-kind="saved"]').waitFor();
  await typeAtEnd(page, 'Привет');
  await saveNow(page);
  await until(() => drive.files.get(id).bytes.toString() === 'Hello\nworld\nПривет', 'save');
  await page.locator('#status[data-kind="saved"]').waitFor();
  assert.equal(await page.locator('#format').textContent(), '');
  const upload = drive.uploads(id).at(-1);
  assert.match(upload.auth, /^Bearer tok-/);
  assert.equal(upload.query.uploadType, 'media');
  clean(page);
  await context.close();
});

test('nothing is saved until Save; closing with unsaved changes asks first', T, async () => {
  const id = 'fileManualAAAAA1';
  const { context, drive } = await fresh([{ id, name: 'm.txt', bytes: 'a' }]);
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await signIn(page);
  await typeAtEnd(page, 'b');
  await page.waitForTimeout(IDLE);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  assert.equal(drive.uploads(id).length, 0, 'no automatic save');
  assert.equal(await page.locator('#status').textContent(), 'Unsaved changes');
  assert.equal(await page.locator('#save').isEnabled(), true);
  assert.equal(await page.locator('#menu #autosave').count(), 0, 'no autosave setting');
  // Leaving the page now asks first.
  const dialog = new Promise((resolve) => page.once('dialog', (d) => resolve(d.type())));
  await page.close({ runBeforeUnload: true });
  assert.equal(await dialog, 'beforeunload');
  assert.equal(drive.uploads(id).length, 0);
  await context.close();
});

test('Windows-1251 with CRLF stays Windows-1251 with CRLF', T, async () => {
  const id = 'fileCP1251AAAAA1';
  const { context, drive } = await fresh([{ id, name: 'ru.txt', bytes: legacy('Первая строка\r\nВторая строка\r\n', 'windows-1251') }]);
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await signIn(page);
  assert.equal(await editorText(page), 'Первая строка\nВторая строка\n');
  assert.equal(await page.locator('#format').textContent(), 'Windows-1251 · CRLF');
  await typeAtEnd(page, 'Третья');
  await saveNow(page);
  const expected = legacy('Первая строка\r\nВторая строка\r\nТретья', 'windows-1251');
  await until(() => drive.files.get(id).bytes.equals(expected), 'cp1251 save');
  clean(page);
  await context.close();
});

test('the sign-in is reused by the next file opened within the hour', T, async () => {
  const a = 'fileReuseAAAAAA1';
  const b = 'fileReuseBBBBBB1';
  const { context, drive } = await fresh([{ id: a, name: 'a.txt', bytes: 'a' }, { id: b, name: 'b.txt', bytes: 'b' }]);
  const first = await openPage(context, origin, drive, { state: openState(a) });
  await signIn(first);
  const second = await openPage(context, origin, drive, { state: openState(b) });
  await second.locator('#workspace:not([hidden]) .cm-content').waitFor();
  assert.equal(await editorText(second), 'b');
  assert.equal(await second.evaluate(() => window.__gis), undefined, 'no second sign-in');
  clean(first);
  clean(second);
  await context.close();
});

test('Markdown preview neutralises scripts, handlers and javascript: links', T, async () => {
  const id = 'fileMarkdownAAA1';
  const evil = [
    '# Title',
    '',
    '<script>window.__pwned = 1</script>',
    '',
    '<img src=x onerror="window.__pwned=2">',
    '',
    '[click](javascript:window.__pwned=3) [rel](other.md) [abs](https://example.com/x)',
    '',
    '![remote](https://example.com/a.png)',
    '',
    '| left | right |',
    '|------|------:|',
    '| 1    | 2     |',
    '',
    '```js',
    'const x = 1;',
    '```',
  ].join('\n');
  const { context, drive } = await fresh([{ id, name: 'README.md', mimeType: 'text/markdown', bytes: evil }]);
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await signIn(page);
  await page.getByRole('button', { name: 'Preview' }).click();
  await page.locator('#preview h1', { hasText: 'Title' }).waitFor();
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  assert.equal(await page.locator('#preview script, #preview [onerror], #preview a[href^="javascript"]').count(), 0);
  assert.match(await page.locator('#preview').textContent(), /<script>window.__pwned = 1<\/script>/, 'raw HTML shown as text');
  assert.equal(await page.locator('#preview a', { hasText: 'rel' }).getAttribute('href'), null);
  const abs = page.locator('#preview a', { hasText: 'abs' });
  assert.equal(await abs.getAttribute('target'), '_blank');
  assert.equal(await abs.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await page.locator('#preview th.align-right').count(), 1);
  // The only violation allowed: the CSP refusing the remote image.
  clean(page, [/^img-src https:\/\/example\.com\/a\.png/, /example\.com\/a\.png/]);
  await page.getByRole('button', { name: 'Edit' }).click();
  assert.equal(await page.locator('#preview').isVisible(), false);
  await context.close();
});

test('a change made elsewhere is not overwritten without asking', T, async () => {
  const id = 'fileConflictAAA1';
  const { context, drive } = await fresh([{ id, name: 'shared.txt', bytes: 'one\n' }]);
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await signIn(page);
  drive.touch(id, 'changed on the phone\n');
  await typeAtEnd(page, 'X');
  await saveNow(page);
  await page.getByText('was changed in Google Drive').waitFor();
  assert.equal(drive.files.get(id).bytes.toString(), 'changed on the phone\n');
  assert.equal(await page.locator('#status').textContent(), 'Changed in Drive');
  // Saving again checks again; still changed, so still nothing is overwritten.
  await page.keyboard.type('Y');
  await saveNow(page);
  await page.waitForTimeout(500);
  assert.equal(drive.uploads(id).length, 0);
  await page.getByRole('button', { name: 'Overwrite with mine' }).click();
  await until(() => drive.files.get(id).bytes.toString() === 'one\nXY', 'overwrite');
  await page.locator('#status[data-kind="saved"]').waitFor();
  clean(page);
  await context.close();
});

test('an expired sign-in asks again without losing the text', T, async () => {
  const id = 'fileExpiredAAAA1';
  const { context, drive } = await fresh([{ id, name: 'e.txt', bytes: 'start' }]);
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await signIn(page);
  drive.revoked.add(drive.calls.at(-1).auth.slice(7));
  await typeAtEnd(page, ' more');
  await saveNow(page);
  await page.locator('#banners').getByRole('button', { name: 'Continue with Google' }).click();
  await until(() => drive.files.get(id).bytes.toString() === 'start more', 'save after new sign-in');
  assert.equal(await page.evaluate(() => window.__gisCount), 2);
  // 401s land in the console as failed requests; nothing else may.
  clean(page, [/status of 401/]);
  await context.close();
});

test("view-only files can't be edited", T, async () => {
  const id = 'fileReadOnlyAAA1';
  const { context, drive } = await fresh([{ id, name: 'ro.txt', bytes: 'look only', canEdit: false }]);
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await signIn(page);
  assert.equal(await page.locator('#status').textContent(), 'View only');
  assert.equal(await page.locator('#save').isVisible(), false);
  assert.equal(await page.locator('.cm-content').getAttribute('contenteditable'), 'false');
  await page.getByText("you don't have permission to edit").waitFor();
  clean(page);
  await context.close();
});

test('characters a code page lacks: offer UTF-8 instead of corrupting', T, async () => {
  const id = 'fileKoi8AAAAAAA1';
  const { context, drive } = await fresh([{ id, name: 'k.txt', bytes: legacy('Привет, как дела у нас\n', 'koi8-r') }]);
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await signIn(page);
  assert.equal(await page.locator('#format').textContent(), 'KOI8-R');
  await typeAtEnd(page, '€');
  await saveNow(page);
  await page.getByRole('button', { name: 'Save as UTF-8 instead' }).click();
  await until(() => drive.files.get(id).bytes.toString('utf8') === 'Привет, как дела у нас\n€', 'utf-8 save');
  assert.equal(await page.locator('#format').textContent(), '');
  clean(page);
  await context.close();
});

test("Drive's New menu creates a file in the folder", T, async () => {
  const { context, drive } = await fresh();
  const folderId = 'folderBBBBBBBBB1';
  const page = await openPage(context, origin, drive, { state: { action: 'create', folderId, userId: USER } });
  const input = page.locator('dialog input');
  await input.fill('shopping.md');
  await page.locator('dialog').getByRole('button', { name: 'Create' }).click();
  await signIn(page);
  const created = drive.files.get('newfile000001');
  assert.equal(created.name, 'shopping.md');
  assert.equal(created.mimeType, 'text/markdown');
  assert.deepEqual(created.parents, [folderId]);
  assert.match(decodeURIComponent(page.url()), /"ids":\["newfile000001"\]/, 'reload reopens instead of creating again');
  await typeAtEnd(page, 'milk');
  await saveNow(page);
  await until(() => drive.files.get('newfile000001').bytes.toString() === 'milk', 'save new file');
  clean(page);
  await context.close();
});

test('binary files, Google Docs, broken links and missing files get clear messages', T, async () => {
  const { context, drive } = await fresh([
    { id: 'fileBinaryAAAAA1', name: 'photo.txt', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]) },
    { id: 'fileGoogleDocAA1', name: 'Doc', mimeType: 'application/vnd.google-apps.document', bytes: '' },
  ]);
  let page = await openPage(context, origin, drive, { state: openState('fileBinaryAAAAA1') });
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await page.getByRole('button', { name: 'Show it as text, view only' }).click();
  assert.equal(await page.locator('#status').textContent(), 'View only');
  clean(page);

  page = await openPage(context, origin, drive, { state: openState('fileGoogleDocAA1') });
  await page.getByRole('heading', { name: 'Not a text file' }).waitFor();
  clean(page);

  page = await openPage(context, origin, drive, { state: openState('fileMissingAAAA1') });
  await page.getByRole('heading', { name: "Plainsight can't open this file" }).waitFor();
  await page.getByRole('button', { name: 'Use another Google account' }).waitFor();
  clean(page, [/status of 404/]);

  page = await context.newPage();
  await page.goto(`${origin}${BASE}?state=garbage`);
  await page.getByText('incomplete or damaged').waitFor();
  await context.close();
});

test('a temporary Drive error is retried', T, async () => {
  const id = 'fileRetryAAAAAA1';
  const { context, drive } = await fresh([{ id, name: 'r.txt', bytes: 'x' }]);
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await signIn(page);
  drive.failNext = { status: 503, message: 'Backend Error' };
  await typeAtEnd(page, 'y');
  await saveNow(page);
  await page.getByText('Not saved yet').waitFor();
  await page.getByRole('button', { name: 'Retry' }).click();
  await until(() => drive.files.get(id).bytes.toString() === 'xy', 'retry');
  clean(page, [/status of 503/]);
  await context.close();
});

test('rename, and Reopen as another encoding', T, async () => {
  const id = 'fileRenameAAAAA1';
  const { context, drive } = await fresh([{ id, name: 'draft.txt', bytes: legacy('Привет, как дела\n', 'windows-1251') }]);
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await signIn(page);
  await page.locator('#file-name').click();
  await page.locator('dialog input').fill('draft.md');
  await page.locator('dialog').getByRole('button', { name: 'Rename' }).click();
  await until(() => drive.files.get(id).name === 'draft.md', 'rename');
  await page.getByRole('button', { name: 'Preview' }).waitFor();

  await page.locator('#menu-btn').click();
  await page.locator('#reopen-as').selectOption('koi8-r');
  assert.notEqual(await editorText(page), 'Привет, как дела\n');
  await page.locator('#menu-btn').click();
  await page.locator('#reopen-as').selectOption('windows-1251');
  assert.equal(await editorText(page), 'Привет, как дела\n');
  assert.equal(drive.uploads(id).length, 0, 'reopening never writes');
  clean(page);
  await context.close();
});

test('refuses to show inside a frame on another site', T, async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const other = origin.replace('127.0.0.1', 'localhost');
  await page.goto(`${other}/__frame?src=${encodeURIComponent(`${origin}${BASE}`)}`);
  const frame = page.frameLocator('#f');
  await frame.locator('body').waitFor({ state: 'attached' });
  await page.waitForTimeout(500);
  const visibility = await page.frames()[1].evaluate(() => getComputedStyle(document.body).visibility);
  assert.equal(visibility, 'hidden');
  await context.close();
});

function bigText(bytes) {
  const line = 'Large file line with some ordinary text in it, 0123456789.\n';
  return line.repeat(Math.ceil(bytes / line.length));
}

test('a 6 MB file saves through a resumable upload', T, async () => {
  const id = 'fileSixMBAAAAAA1';
  const text = bigText(6 * 1024 * 1024);
  const { context, drive } = await fresh([{ id, name: 'six.txt', bytes: text }]);
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await signIn(page);
  await page.locator('#status[data-kind="saved"]').waitFor();
  await typeAtEnd(page, 'END');
  await saveNow(page);
  await until(() => drive.files.get(id).bytes.length === Buffer.byteLength(text) + 3, 'resumable save', 20000);
  assert.equal(drive.files.get(id).bytes.subarray(-4).toString(), '\nEND');
  const kinds = drive.calls.filter((c) => c.path === `/upload/drive/v3/files/${id}`).map((c) => `${c.method} ${c.query.uploadType}`);
  assert.deepEqual(kinds, ['PATCH resumable', 'PUT resumable']);
  await page.locator('#status[data-kind="saved"]').waitFor();
  clean(page);
  await context.close();
});

test('a large file opens view-only; Edit anyway unlocks it', T, async () => {
  const id = 'fileLargeAAAAAA1';
  const text = bigText(21 * 1024 * 1024);
  const { context, drive } = await fresh([{ id, name: 'Timeline.json', mimeType: 'application/json', bytes: text }]);
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await signIn(page);
  await page.getByText('opened view-only').waitFor();
  assert.equal(await page.locator('#status').textContent(), 'View only');
  assert.equal(await page.locator('.cm-content').getAttribute('contenteditable'), 'false');

  await page.getByRole('button', { name: 'Edit anyway' }).click();
  await page.getByText('each save uploads the whole file').waitFor();
  await typeAtEnd(page, 'X');
  assert.equal(await page.locator('#status').textContent(), 'Unsaved changes');
  await page.locator('#save').click();
  await until(() => drive.files.get(id).bytes.length === Buffer.byteLength(text) + 1, 'manual save', 30000);
  await page.locator('#status[data-kind="saved"]').waitFor();
  clean(page);
  await context.close();
});

test('files over the device limit are refused before downloading', T, async () => {
  const id = 'fileHugeAAAAAAA1';
  const { context, drive } = await fresh([{ id, name: 'huge.json', bytes: '{}', size: 300 * 1024 * 1024 }]);
  const page = await openPage(context, origin, drive, { state: openState(id) });
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await page.getByRole('heading', { name: 'File too large' }).waitFor();
  await page.getByText('up to 250 MB').waitFor();
  assert.equal(drive.calls.filter((c) => c.query.alt === 'media').length, 0, 'never downloaded');
  clean(page);
  await context.close();
});

// Needs the internet: loads Google's real sign-in library, so a change on Google's side
// that clashes with the CSP or Trusted Types shows up here. Set OFFLINE=1 to skip.
test("Google's real sign-in script works under the page's CSP", { ...T, skip: !!process.env.OFFLINE }, async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const violations = [];
  await page.exposeFunction('__reportCsp', (v) => violations.push(v));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => window.__reportCsp(`${e.violatedDirective} ${e.blockedURI}`)));
  await page.goto(`${origin}${BASE}`);
  await page.waitForFunction(() => !!window.google?.accounts?.oauth2, null, { timeout: 20000 });
  const popup = page.waitForEvent('popup', { timeout: 15000 });
  await page.getByRole('button', { name: 'Connect Google Drive' }).click();
  const url = new URL((await popup).url());
  assert.equal(url.host, 'accounts.google.com');
  // GIS injects styles for its own sign-in button, which Plainsight doesn't use; the CSP
  // blocks them harmlessly. Anything else (a Trusted Types or script violation) is a break.
  assert.deepEqual(violations.filter((v) => v !== 'style-src-elem inline'), []);
  await context.close();
});
