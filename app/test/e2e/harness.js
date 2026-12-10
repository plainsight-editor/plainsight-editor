// End-to-end harness: builds Plainsight into dist-test/, serves it the way GitHub Pages
// does (plain static files, no extra headers, so only the page's own CSP protects it),
// and replaces Google with fakes inside the browser:
//   - https://accounts.google.com/gsi/client -> a fake Google Identity Services script
//   - https://www.googleapis.com/**          -> FakeDrive, an in-memory Drive API
// The CSP is NOT bypassed: every test runs under the real policy, and the tests fail on
// any CSP violation they did not expect.

import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const APP = path.resolve(import.meta.dirname, '../..');
const OUT = path.join(APP, 'dist-test');
export const CLIENT_ID = '1234567890-testclient.apps.googleusercontent.com';
export const API_KEY = 'AIzaTESTkeyTESTkeyTESTkeyTESTkeyTESTkey';
// GitHub Pages serves the project site under the repo name; the tests do the same.
export const BASE = '/plainsight-editor/';

export function build() {
  execFileSync(process.execPath, ['build.mjs'], {
    cwd: APP,
    env: { ...process.env, PLAINSIGHT_CLIENT_ID: CLIENT_ID, PLAINSIGHT_API_KEY: API_KEY, PLAINSIGHT_OUTDIR: 'dist-test' },
    stdio: 'inherit',
  });
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8' };

/** Static file server like GitHub Pages (site under BASE); `/__frame` frames the app. */
export function serve() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/__frame') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><iframe id="f" src="${url.searchParams.get('src')}" width="800" height="600"></iframe>`);
      return;
    }
    if (!url.pathname.startsWith(BASE)) {
      res.writeHead(404).end('not found');
      return;
    }
    const sub = decodeURIComponent(url.pathname.slice(BASE.length - 1));
    const file = path.join(OUT, path.normalize(sub === '/' ? '/index.html' : sub));
    if (!file.startsWith(OUT + path.sep) || !existsSync(file)) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(await readFile(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` })));
}

/** The browser: CHROMIUM_PATH, else Playwright's own, else a cached or system Chromium. */
export async function launch() {
  if (process.env.CHROMIUM_PATH) return chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    return await chromium.launch();
  } catch (e) {
    const cache = path.join(homedir(), '.cache/ms-playwright');
    const dirs = existsSync(cache) ? readdirSync(cache).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse() : [];
    for (const dir of dirs) {
      const sub = readdirSync(path.join(cache, dir)).find((d) => d.startsWith('chrome-headless-shell'));
      const bin = sub && path.join(cache, dir, sub, 'chrome-headless-shell');
      if (bin && existsSync(bin)) return chromium.launch({ executablePath: bin });
    }
    if (existsSync('/usr/bin/chromium')) return chromium.launch({ executablePath: '/usr/bin/chromium' });
    throw e;
  }
}

const FAKE_GIS = `(() => {
  const granted = (resp, ...scopes) => scopes.every((s) => String(resp.scope || '').split(' ').includes(s));
  window.google = { accounts: { oauth2: {
    hasGrantedAllScopes: granted,
    initTokenClient(cfg) {
      return { requestAccessToken(override) {
        (window.__gis = window.__gis || []).push({ hint: cfg.login_hint, prompt: cfg.prompt, scope: cfg.scope });
        const mode = window.__gisMode || 'grant';
        setTimeout(() => {
          if (mode === 'closed') { cfg.error_callback && cfg.error_callback({ type: 'popup_closed' }); return; }
          window.__gisCount = (window.__gisCount || 0) + 1;
          const scope = mode === 'nofile' ? 'https://www.googleapis.com/auth/drive.install' : cfg.scope;
          cfg.callback({ access_token: 'tok-' + Date.now() + '-' + window.__gisCount, expires_in: 3599, scope, token_type: 'Bearer' });
        }, 20);
      } };
    },
  } } };
})();`;

// Google's file picker, faked: gapi.load('picker') and a PickerBuilder whose dialog "picks" the
// file it was asked to show at once (window.__pickerMode = 'cancel' closes it instead), after
// telling FakeDrive that Plainsight now has access to that file, as the real picker does.
const FAKE_GAPI = `(() => {
  window.gapi = { load(name, opts) { setTimeout(() => (typeof opts === 'function' ? opts : opts.callback)(), 10); } };
  window.google = window.google || {};
  class DocsView { constructor() {} setFileIds(ids) { this.ids = ids; return this; } setMode() { return this; } }
  class PickerBuilder {
    constructor() { this.o = {}; }
    setAppId(v) { this.o.appId = v; return this; }
    setDeveloperKey(v) { this.o.key = v; return this; }
    setOAuthToken(v) { this.o.token = v; return this; }
    addView(v) { this.o.view = v; return this; }
    setTitle() { return this; }
    setCallback(cb) { this.o.cb = cb; return this; }
    build() {
      const o = this.o;
      return { setVisible() {
        (window.__pickerLog = window.__pickerLog || []).push({ appId: o.appId, key: o.key, ids: o.view.ids, token: o.token });
        setTimeout(async () => {
          if (window.__pickerMode === 'cancel') { o.cb({ action: 'cancel' }); return; }
          await window.__grantFile(o.view.ids);
          o.cb({ action: 'picked', docs: [{ id: o.view.ids }] });
        }, 20);
      } };
    }
  }
  window.google.picker = {
    DocsView, PickerBuilder,
    ViewId: { DOCS: 'all' }, DocsViewMode: { LIST: 'list' },
    Action: { PICKED: 'picked', CANCEL: 'cancel' },
    Response: { ACTION: 'action', DOCUMENTS: 'docs' }, Document: { ID: 'id' },
  };
})();`;

const md5 = (bytes) => createHash('md5').update(bytes).digest('hex');
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PATCH, PUT',
  'access-control-allow-headers': 'Authorization, Content-Type, X-Goog-Drive-Resource-Keys, X-Upload-Content-Type, X-Upload-Content-Length',
  // Google exposes the resumable session address the same way.
  'access-control-expose-headers': 'Location',
};

/** An in-memory Google Drive API v3 with just the calls Plainsight makes. */
export class FakeDrive {
  constructor() {
    this.files = new Map();
    this.calls = [];
    this.revoked = new Set();
    this.failNext = null;
    this.created = 0;
    this.sessions = new Map();
  }

  /**
   * `size`: report this size instead of the real one (to test limits without the bytes).
   * `granted: false`: Plainsight hasn't been given this file yet (drive.file), so signed-in
   * requests get 404 until the picker grants it. `public`: shared as "Anyone with the link",
   * so requests with only the API key work.
   */
  add({ id, name, mimeType = 'text/plain', bytes, canEdit = true, parents = ['root'], size, granted = true, public: isPublic = false }) {
    const file = { id, name, mimeType, bytes: Buffer.from(bytes), canEdit, parents, rev: 1, size, granted, public: isPublic };
    this.files.set(id, file);
    return file;
  }

  /** Someone else edits the file in Drive. */
  touch(id, bytes) {
    const f = this.files.get(id);
    f.bytes = Buffer.from(bytes);
    f.rev++;
  }

  meta(f) {
    return {
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      size: String(f.size ?? f.bytes.length),
      md5Checksum: md5(f.bytes),
      headRevisionId: `rev${f.rev}`,
      modifiedTime: new Date().toISOString(),
      webViewLink: `https://drive.google.com/file/d/${f.id}/view`,
      capabilities: { canEdit: f.canEdit, canRename: f.canEdit },
    };
  }

  /** Content uploads of a file: simple ones, and the data part of resumable ones. */
  uploads(id) {
    return this.calls.filter((c) => c.path === `/upload/drive/v3/files/${id}`
      && ((c.method === 'PATCH' && c.query.uploadType === 'media') || c.method === 'PUT'));
  }

  grant(id) {
    const f = this.files.get(id);
    if (f) f.granted = true;
  }

  async handle(route) {
    const req = route.request();
    const method = req.method();
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const url = new URL(req.url());
    const auth = req.headers().authorization || '';
    const json = (status, body) => route.fulfill({ status, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    this.calls.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth, keys: req.headers()['x-goog-drive-resource-keys'] });

    // Anonymous reads with the API key: public files only.
    if (!auth && url.searchParams.get('key') === API_KEY && method === 'GET') {
      const m = /^\/drive\/v3\/files\/([\w-]+)$/.exec(url.pathname);
      const f = m && this.files.get(m[1]);
      if (!f || !f.public) return json(404, { error: { code: 404, message: `File not found: ${m?.[1]}.`, errors: [{ reason: 'notFound' }] } });
      if (url.searchParams.get('alt') === 'media') return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': f.mimeType }, body: f.bytes });
      return json(200, { ...this.meta(f), capabilities: { canEdit: false, canRename: false } });
    }
    if (!auth.startsWith('Bearer tok-') || this.revoked.has(auth.slice(7))) {
      return json(401, { error: { code: 401, message: 'Request had invalid authentication credentials.', errors: [{ reason: 'authError' }] } });
    }
    if (this.failNext) {
      const { status, message } = this.failNext;
      this.failNext = null;
      return json(status, { error: { code: status, message, errors: [{ reason: 'backendError' }] } });
    }

    let m = /^\/(?:upload\/)?drive\/v3\/files\/([\w-]+)$/.exec(url.pathname);
    if (m && this.files.get(m[1]) && !this.files.get(m[1]).granted) {
      return json(404, { error: { code: 404, message: `File not found: ${m[1]}.`, errors: [{ reason: 'notFound' }] } });
    }
    m = /^\/drive\/v3\/files\/([\w-]+)$/.exec(url.pathname);
    if (m) {
      const f = this.files.get(m[1]);
      if (!f) return json(404, { error: { code: 404, message: `File not found: ${m[1]}.`, errors: [{ reason: 'notFound' }] } });
      if (method === 'GET' && url.searchParams.get('alt') === 'media') {
        return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': f.mimeType }, body: f.bytes });
      }
      if (method === 'GET') return json(200, this.meta(f));
      if (method === 'PATCH') {
        if (!f.canEdit) return json(403, { error: { code: 403, message: 'The user does not have sufficient permissions for this file.', errors: [{ reason: 'insufficientFilePermissions' }] } });
        f.name = JSON.parse(req.postData()).name;
        return json(200, this.meta(f));
      }
    }
    m = /^\/upload\/drive\/v3\/files\/([\w-]+)$/.exec(url.pathname);
    if (m && (method === 'PATCH' || method === 'PUT')) {
      const f = this.files.get(m[1]);
      if (!f) return json(404, { error: { code: 404, message: 'File not found.', errors: [{ reason: 'notFound' }] } });
      if (!f.canEdit) return json(403, { error: { code: 403, message: 'The user does not have sufficient permissions for this file.', errors: [{ reason: 'insufficientFilePermissions' }] } });
      const type = url.searchParams.get('uploadType');
      if (method === 'PATCH' && type === 'media') {
        const body = req.postDataBuffer() || Buffer.alloc(0);
        // Drive documents simple uploads for up to 5 MB; hold the app to that.
        if (body.length > 5 * 1024 * 1024) return json(413, { error: { code: 413, message: 'FakeDrive: simple upload over 5 MB' } });
        f.bytes = body;
        f.rev++;
        return json(200, this.meta(f));
      }
      if (method === 'PATCH' && type === 'resumable') {
        const headers = req.headers();
        const uploadId = `up${this.sessions.size + 1}`;
        this.sessions.set(uploadId, { id: f.id, length: Number(headers['x-upload-content-length']), type: headers['x-upload-content-type'] });
        const location = `${url.origin}${url.pathname}?${url.searchParams}&upload_id=${uploadId}`;
        return route.fulfill({ status: 200, headers: { ...CORS, location, 'content-length': '0' }, body: '' });
      }
      if (method === 'PUT' && type === 'resumable') {
        const session = this.sessions.get(url.searchParams.get('upload_id'));
        const body = req.postDataBuffer() || Buffer.alloc(0);
        if (!session || session.id !== f.id || session.length !== body.length) {
          return json(400, { error: { code: 400, message: 'FakeDrive: bad resumable session or length' } });
        }
        f.bytes = body;
        f.rev++;
        return json(200, this.meta(f));
      }
    }
    if (url.pathname === '/upload/drive/v3/files' && method === 'POST') {
      const body = req.postData();
      const meta = JSON.parse(/\r\n\r\n(\{.*\})\r\n/.exec(body)[1]);
      const id = `newfile${String(++this.created).padStart(6, '0')}`;
      const f = this.add({ id, name: meta.name, mimeType: meta.mimeType, bytes: '', parents: meta.parents || ['root'] });
      return json(200, this.meta(f));
    }
    return json(400, { error: { code: 400, message: `FakeDrive: unhandled ${method} ${url.pathname}` } });
  }
}

// A 1×1 PNG standing in for OpenStreetMap tiles.
const TILE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

/**
 * A page wired to the fakes, collecting CSP violations, console errors and dialogs.
 * `tiles`: 'ok' serves map tiles, 'fail' makes OpenStreetMap unreachable. Tile requests
 * (with their Referer) are recorded in page.tileRequests; page.tiles switches the mode later.
 */
export async function openPage(context, origin, drive, { state, gisMode, tiles = 'ok', query = '', realPicker = false } = {}) {
  const page = await context.newPage();
  page.cspViolations = [];
  page.errors = [];
  page.dialogs = [];
  page.tileRequests = [];
  page.tiles = tiles;
  await page.route('https://tile.openstreetmap.org/**', (r) => {
    page.tileRequests.push({ url: r.request().url(), referer: r.request().headers().referer });
    if (page.tiles === 'fail') return r.abort('connectionrefused');
    return r.fulfill({ status: 200, contentType: 'image/png', body: TILE_PNG });
  });
  await page.exposeFunction('__reportCsp', (v) => page.cspViolations.push(v));
  await page.addInitScript((mode) => {
    if (mode) window.__gisMode = mode;
    document.addEventListener('securitypolicyviolation', (e) => window.__reportCsp(`${e.violatedDirective} ${e.blockedURI} ${e.sample || ''}`.trim() + (window.__debugCsp ? ` @ ${e.sourceFile}:${e.lineNumber}:${e.columnNumber}` : '')));
  }, gisMode || null);
  page.on('pageerror', (e) => page.errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') page.errors.push(m.text()); });
  page.on('dialog', (d) => { page.dialogs.push(d.message()); d.dismiss(); });
  await page.exposeFunction('__grantFile', (id) => drive.grant(id));
  await page.route('https://accounts.google.com/gsi/client', (r) => r.fulfill({ status: 200, contentType: 'text/javascript', body: FAKE_GIS }));
  if (!realPicker) await page.route('https://apis.google.com/js/api.js', (r) => r.fulfill({ status: 200, contentType: 'text/javascript', body: FAKE_GAPI }));
  await page.route('https://www.googleapis.com/**', (r) => drive.handle(r));
  const search = state ? `?state=${encodeURIComponent(JSON.stringify(state))}` : query;
  await page.goto(`${origin}${BASE}${search}`);
  return page;
}

export const openState = (id, extra = {}) => ({ action: 'open', ids: [id], userId: '104857600000000000001', ...extra });
