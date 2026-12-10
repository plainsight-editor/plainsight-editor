// Plainsight: open a text file from Google Drive's "Open with" (or "New") menu, edit it,
// save it back in place. Everything runs in this page; see README.md for the design.

import './style.css';
import {
  CLIENT_ID, APP_NAME, LARGE_BYTES, SIMPLE_UPLOAD_MAX, maxBytes, API_KEY,
} from './config.js';
import { pickFile, pickerAvailable } from './picker.js';
import * as auth from './auth.js';
import * as drive from './drive.js';
import { decodeFile, encodeText, applyEol, ENCODINGS, encodingLabel, EncodeError } from './encoding.js';
import { createEditor } from './editor.js';
import { $, el, showPage, message, setBanner, clearBanner, ask, setStatus } from './ui.js';

// Clickjacking guard. GitHub Pages can't send a frame-ancestors header, so the stylesheet
// keeps the page invisible until this script confirms it is the top-level window.
if (window.top !== window.self) throw new Error('Plainsight does not run inside frames.');
document.documentElement.classList.add('top');

const prefs = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(`plainsight.${key}`);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`plainsight.${key}`, JSON.stringify(value));
    } catch {
      // Storage disabled: preferences just don't persist.
    }
  },
};

// ---------------------------------------------------------------- state

const S = {
  req: null, // what Drive asked for (parsed `state` parameter)
  user: undefined, // Drive's user ID, a sign-in hint
  id: null,
  keys: {}, // resource keys for link-shared files
  meta: null, // Drive metadata of the open file
  bytes: null, // the file's bytes as last read from or written to Drive
  readEncoding: 'utf-8', // the encoding `bytes` were decoded with
  enc: 'utf-8', // encoding, BOM and line endings to save with
  bom: false,
  eol: 'lf',
  known: {}, // {md5, rev} of the Drive version the editor is based on
  readOnly: false,
  forcedReadOnly: false,
  public: false, // opened without signing in, as a file shared with "Anyone with the link"

  large: false, // over LARGE_BYTES: view-only until "Edit anyway", then saved only by hand
  largeUnlocked: false,
  savingBytes: 0,
  kind: 'text', // 'text' | 'markdown' | 'geo' (GPX, KML) | 'kmz' (zipped KML, view only)
  geoView: null,
  gen: 0, // edit counter; savedGen is its value at the last successful save
  savedGen: 0,
  formatDirty: false,
  saving: false,
  pending: false,
  conflict: false,
  failed: false,
  needAuth: false,
};
const dirty = () => S.gen !== S.savedGen || S.formatDirty;
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

const editor = createEditor($('#editor'), {
  onChange() {
    S.gen++;
    S.failed = false;
    refreshStatus();
    schedulePreview();
  },
  onSave: () => save({ manual: true }),
});

// ---------------------------------------------------------------- the request from Drive

const isId = (x) => typeof x === 'string' && /^[A-Za-z0-9_-]{10,200}$/.test(x);
const isKey = (x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(x);

function parseRequest() {
  const params = new URLSearchParams(window.location.search);
  // A share link: ?file=<id>[&rk=<resource key>]. No user ID in it, unlike Drive's state.
  const shared = params.get('file');
  if (shared !== null) {
    if (!isId(shared)) return { error: 'This Plainsight link is incomplete or damaged. Ask for the link again.' };
    const rk = params.get('rk');
    return { action: 'open', id: shared, user: undefined, resourceKey: isKey(rk) ? rk : undefined, more: 0, shared: true };
  }
  const raw = params.get('state');
  if (raw === null) return null;
  const broken = { error: "The link from Google Drive is incomplete or damaged. Open the file from Drive again." };
  let s;
  try {
    s = JSON.parse(raw);
  } catch {
    return broken;
  }
  if (!s || typeof s !== 'object') return broken;
  const user = typeof s.userId === 'string' && /^[0-9A-Za-z._@-]{1,128}$/.test(s.userId) ? s.userId : undefined;
  if (s.action === 'open') {
    if (!Array.isArray(s.ids) || !s.ids.length) {
      return Array.isArray(s.exportIds)
        ? { error: 'That is a Google Docs, Sheets or Slides file. Plainsight edits plain-text files such as .txt and .md.' }
        : broken;
    }
    const id = s.ids[0];
    if (!isId(id)) return broken;
    const key = s.resourceKeys && typeof s.resourceKeys === 'object' ? s.resourceKeys[id] : undefined;
    return { action: 'open', id, user, resourceKey: isKey(key) ? key : undefined, more: s.ids.length - 1 };
  }
  if (s.action === 'create') {
    const folderId = isId(s.folderId) ? s.folderId : undefined;
    const folderKey = isKey(s.folderResourceKey) ? s.folderResourceKey : undefined;
    return { action: 'create', user, folderId, folderKey };
  }
  return broken;
}

// ---------------------------------------------------------------- sign-in

/**
 * Wait for the user to sign in: a full page before a file is open, a banner after.
 * Concurrent callers (a save and a rename, say) share one prompt and one result.
 */
let pendingSignIn = null;
function signInPrompt({ inline, reason }) {
  if (pendingSignIn) return pendingSignIn;
  S.needAuth = true;
  refreshStatus();
  pendingSignIn = new Promise((resolve) => {
    const render = (error) => {
      const actions = [{ label: 'Continue with Google', primary: true, run: attempt }];
      if (inline) {
        setBanner('auth', {
          kind: error ? 'error' : 'warn',
          text: error || reason || 'Your Google sign-in has expired. Sign in again to keep saving; your text is safe in this tab.',
          actions,
          dismissible: false,
        });
      } else {
        message(S.req?.action === 'create' ? 'New file' : 'Open with Plainsight', [
          reason || 'Sign in with Google to open the file.',
          'Plainsight only gets access to the files you open with it.',
          error ? el('p', { class: 'error', text: error }) : null,
        ], actions);
      }
    };
    async function attempt() {
      try {
        const token = await auth.signIn({ user: S.user });
        S.needAuth = false;
        clearBanner('auth');
        refreshStatus();
        resolve(token);
      } catch (e) {
        render(e.message);
      }
    }
    render();
  }).finally(() => {
    pendingSignIn = null;
  });
  return pendingSignIn;
}

async function accessToken({ inline = false } = {}) {
  const cached = auth.tokenFor(S.user);
  return (cached || await signInPrompt({ inline })).accessToken;
}

/** Run a Drive call with a token, signing in again once if Google says it expired. */
async function withDrive(fn, { inline = false } = {}) {
  const token = await accessToken({ inline });
  try {
    return await fn(token);
  } catch (e) {
    if (!(e instanceof drive.DriveError) || e.status !== 401) throw e;
    auth.forget(S.user);
    const fresh = await signInPrompt({ inline, reason: 'Your Google sign-in has expired. Sign in again to continue.' });
    return fn(fresh.accessToken);
  }
}

async function switchAccount() {
  if (dirty() && !await confirmDiscard()) return;
  auth.forget(S.user);
  try {
    await auth.signIn({ user: S.user, prompt: 'select_account' });
  } catch (e) {
    setBanner('auth', { kind: 'error', text: e.message });
    return;
  }
  await openFile();
}

// ---------------------------------------------------------------- opening

const GEO_MIME = ['application/gpx+xml', 'application/vnd.google-earth.kml+xml'];

function fileKind(meta) {
  const name = meta.name || '';
  if (/\.kmz$/i.test(name) || meta.mimeType === 'application/vnd.google-earth.kmz') return 'kmz';
  if (/\.(gpx|kml)$/i.test(name) || GEO_MIME.includes(meta.mimeType)) return 'geo';
  if (/\.(md|markdown|mdown|mkdn?|mdwn)$/i.test(name) || meta.mimeType === 'text/markdown' || meta.mimeType === 'text/x-markdown') return 'markdown';
  return 'text';
}

function driveLink(meta) {
  try {
    const url = new URL(meta?.webViewLink);
    return url.protocol === 'https:' && /(^|\.)google\.com$/.test(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

function openError(e) {
  if (e instanceof drive.DriveError && (e.status === 404 || (e.status === 403 && !e.transient))) {
    message("Plainsight can't open this file", [
      `Google Drive says: ${e.message}`,
      'If you use more than one Google account, the file may belong to another one.',
    ], [
      { label: 'Use another Google account', primary: true, run: switchAccount },
      { label: 'Try again', run: openFile },
    ]);
  } else {
    message("Couldn't load the file", e.message || String(e), [{ label: 'Try again', primary: true, run: openFile }]);
  }
}

/** False (after saying why) for files Plainsight won't open: Google Docs, or too large. */
function acceptable(meta) {
  if (String(meta.mimeType).startsWith('application/vnd.google-apps.')) {
    const link = driveLink(meta);
    message('Not a text file', `"${meta.name}" is a Google Docs, Sheets or other Google file. Plainsight edits plain-text files such as .txt and .md.`,
      link ? [{ label: 'Open in Google Drive', primary: true, href: link }] : []);
    return false;
  }
  const limit = maxBytes();
  if (Number(meta.size) > limit) {
    message('File too large', [
      `"${meta.name}" is ${mb(Number(meta.size))}. On this device Plainsight opens files up to ${limit / 1048576} MB, because the browser holds several copies of the file in memory.`,
      limit < 250 * 1048576 ? 'On a computer the limit is 250 MB.' : null,
    ]);
    return false;
  }
  return true;
}

/** The file through the signed-in user's access; null if it isn't acceptable. */
async function loadAuthorized() {
  const meta = await withDrive((t) => drive.getMeta(t, S.id, S.keys));
  if (!acceptable(meta)) return null;
  const bytes = await withDrive((t) => drive.download(t, S.id, S.keys));
  return { meta, bytes };
}

/** The file read anonymously with the API key: works for "Anyone with the link" files only. */
async function loadPublic() {
  const meta = await drive.getMetaPublic(API_KEY, S.id, S.keys);
  if (!acceptable(meta)) return null;
  const bytes = await drive.downloadPublic(API_KEY, S.id, S.keys);
  return { meta, bytes };
}

async function openFile() {
  try {
    await accessToken();
    message('Opening…', 'Loading the file from Google Drive.');
    const loaded = await loadAuthorized();
    if (loaded) showLoaded(loaded, { isPublic: false });
  } catch (e) {
    // A shared link to a file Plainsight hasn't been given yet: confirm it in Google's picker.
    if (S.req?.shared && e instanceof drive.DriveError && e.status === 404 && pickerAvailable()) askToPick();
    else openError(e);
  }
}

/**
 * A share link. Signed in already: open it normally if Plainsight may. Otherwise, a public
 * file ("Anyone with the link") opens view-only without signing in. Otherwise sign in, and
 * if Plainsight hasn't been given the file yet, the person confirms it in Google's picker.
 */
async function openShared() {
  message('Opening…', 'Loading the shared file.');
  if (auth.tokenFor(S.user)) {
    try {
      const loaded = await loadAuthorized();
      if (loaded) showLoaded(loaded, { isPublic: false });
      return;
    } catch (e) {
      if (!(e instanceof drive.DriveError && e.status === 404)) {
        openError(e);
        return;
      }
    }
  }
  if (pickerAvailable()) {
    try {
      const loaded = await loadPublic();
      if (loaded) showLoaded(loaded, { isPublic: true });
      return;
    } catch (e) {
      // Not public (Google answers 403 or 404): carry on and sign in. Anything else is a real error.
      if (!(e instanceof drive.DriveError) || e.transient) {
        openError(e);
        return;
      }
    }
  }
  await openFile();
}

/** Ask the person to confirm the shared file in Google's picker, then open it. */
function askToPick() {
  const pick = async () => {
    let picked;
    try {
      const token = await accessToken();
      picked = await pickFile({ fileId: S.id, token });
    } catch (e) {
      message("Google's file picker didn't open", e.message || String(e), [{ label: 'Try again', primary: true, run: pick }]);
      return;
    }
    if (!picked) {
      askToPick();
      return;
    }
    S.id = picked;
    await openFile();
  };
  message('Allow Plainsight to open this file', [
    'Google asks you to confirm once that Plainsight may open this shared file: choose it in the window that opens next.',
    'Plainsight gets access to this one file only.',
    "If the file isn't shared with your Google account, it won't appear there; ask its owner to share it with you.",
  ], [
    { label: 'Choose the file', primary: true, run: pick },
    { label: 'Use another Google account', run: switchAccount },
  ]);
}

/** Show a downloaded file (KMZ on the map, text in the editor). */
function showLoaded({ meta, bytes }, { isPublic }) {
  S.public = isPublic;
  // Without signing in nothing can be changed, whatever the file's own sharing allows.
  S.meta = isPublic ? { ...meta, capabilities: { ...(meta.capabilities || {}), canEdit: false, canRename: false } } : meta;
  S.bytes = bytes;
  S.known = { md5: meta.md5Checksum, rev: meta.headRevisionId };
  S.large = bytes.length > LARGE_BYTES;
  S.largeUnlocked = false;
  if (fileKind(meta) === 'kmz') {
    presentKmz();
    return;
  }
  const decoded = decodeFile(bytes);
  if (decoded.binary) {
    message('This looks like a binary file', `"${meta.name}" doesn't look like text, and editing it here could damage it.`, [
      { label: 'Show it as text, view only', run: () => present(decoded, { forceReadOnly: true }) },
    ]);
    return;
  }
  present(decoded);
}

/** Put a decoded file into the editor. */
function present(decoded, { forceReadOnly = false } = {}) {
  S.readEncoding = decoded.encoding;
  S.enc = decoded.encoding;
  S.bom = decoded.bom;
  S.eol = decoded.eol;
  S.forcedReadOnly = forceReadOnly;
  const editable = !forceReadOnly && !decoded.lossy && !!S.meta.capabilities?.canEdit;
  S.readOnly = !editable || (S.large && !S.largeUnlocked);
  S.gen = 0;
  S.savedGen = 0;
  S.formatDirty = false;
  S.conflict = false;
  S.failed = false;
  S.kind = fileKind(S.meta);
  resetPreview();

  editor.load(decoded.text, { readOnly: S.readOnly, wrap: prefs.get('wrap', true) });
  editor.setLanguage(S.meta.name);
  showPage('workspace');
  $('#bar-file').hidden = false;
  $('#tools').hidden = false;
  renderFileName();
  setMode(savedMode());
  syncMenu();
  refreshStatus();

  for (const key of ['readonly', 'eol', 'save', 'conflict', 'more', 'large']) clearBanner(key);
  if (decoded.lossy) {
    setBanner('readonly', { kind: 'warn', text: `This file isn't valid ${encodingLabel(decoded.encoding)}, so it's view-only to avoid damaging it. If the text looks wrong, pick another encoding under ⋯ → Reopen as.` });
  } else if (forceReadOnly) {
    setBanner('readonly', { kind: 'warn', text: 'Shown as text, view only.' });
  } else if (S.public) {
    setBanner('readonly', {
      text: 'Shared publicly, so it opened without signing in: view only.',
      actions: [{ label: 'Sign in to edit', run: openFile }],
    });
  } else if (!S.meta.capabilities?.canEdit) {
    setBanner('readonly', { text: "View only: you don't have permission to edit this file." });
  }
  if (editable && S.large) showLargeBanner();
  if (decoded.mixedEol && !S.readOnly) {
    setBanner('eol', { text: `This file mixes line endings. Saving will use ${S.eol.toUpperCase()} throughout.` });
  }
  if (S.req?.more > 0) setBanner('more', { text: `Drive sent ${S.req.more + 1} files; Plainsight opened the first one.` });
  if (!S.readOnly && $('#workspace').dataset.mode !== 'preview') editor.focus();
}

/** KMZ (zipped KML) is binary: map only, nothing to edit. */
function presentKmz() {
  S.kind = 'kmz';
  S.readOnly = true;
  S.forcedReadOnly = true;
  S.gen = 0;
  S.savedGen = 0;
  S.formatDirty = false;
  S.conflict = false;
  S.failed = false;
  resetPreview();
  editor.load('', { readOnly: true });
  showPage('workspace');
  $('#bar-file').hidden = false;
  $('#tools').hidden = false;
  renderFileName();
  for (const key of ['readonly', 'eol', 'save', 'conflict', 'more', 'large']) clearBanner(key);
  setMode('preview');
  syncMenu();
  refreshStatus();
}

function showLargeBanner() {
  const size = mb(S.bytes.length);
  if (S.largeUnlocked) {
    setBanner('large', { text: `Large file (${size}): each save uploads the whole file.` });
  } else {
    setBanner('large', {
      kind: 'warn',
      text: `Large file (${size}): opened view-only. Search and copy work as usual.`,
      actions: [{ label: 'Edit anyway', run: unlockLarge }],
    });
  }
}

function unlockLarge() {
  S.largeUnlocked = true;
  S.readOnly = false;
  editor.setReadOnly(false);
  showLargeBanner();
  syncMenu();
  refreshStatus();
  editor.focus();
}

// ---------------------------------------------------------------- creating (Drive's "New" menu)

const MIME_BY_EXT = {
  md: 'text/markdown', markdown: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values',
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', json: 'application/json',
  xml: 'text/xml', yaml: 'text/yaml', yml: 'text/yaml',
};
const mimeFor = (name) => MIME_BY_EXT[(/\.([a-z0-9]+)$/i.exec(name)?.[1] || '').toLowerCase()] || 'text/plain';

async function createFile() {
  message('New file', 'Choose a name for the new file.');
  const name = await ask({
    title: 'New file',
    text: 'It is created in the Drive folder you were in. Use .txt for plain text or .md for Markdown.',
    input: 'Untitled.txt',
    buttons: [{ label: 'Cancel', value: null }, { label: 'Create', primary: true }],
  });
  if (!name) {
    message('Nothing created', 'You can close this tab.');
    return;
  }
  try {
    const keys = S.req.folderId && S.req.folderKey ? { [S.req.folderId]: S.req.folderKey } : {};
    const meta = await withDrive((t) => drive.create(t, { name, mimeType: mimeFor(name), folderId: S.req.folderId, keys }));
    S.id = meta.id;
    S.keys = {};
    S.req = { action: 'open', id: meta.id, user: S.user };
    // Make a reload of this tab reopen the new file instead of creating another one.
    const state = { action: 'open', ids: [meta.id], ...(S.user ? { userId: S.user } : {}) };
    window.history.replaceState(null, '', `${window.location.pathname}?state=${encodeURIComponent(JSON.stringify(state))}`);
  } catch (e) {
    message("Couldn't create the file", e.message || String(e), [{ label: 'Try again', primary: true, run: createFile }]);
    return;
  }
  await openFile();
}

// ---------------------------------------------------------------- saving
// Only on request: the Save button or Ctrl+S (Mike, 2026-12-09: no autosave for any file).
// Closing the tab with unsaved changes asks first.

function changedInDrive(remote) {
  if (remote.md5Checksum && S.known.md5) return remote.md5Checksum !== S.known.md5;
  return !!(remote.headRevisionId && S.known.rev && remote.headRevisionId !== S.known.rev);
}

async function save({ manual = false, force = false } = {}) {
  if (!S.meta || S.readOnly) return;
  if (manual) S.conflict = false;
  if (S.conflict && !force) return;
  if (S.saving) {
    S.pending = true;
    return;
  }
  if (!dirty() && !force) {
    refreshStatus();
    return;
  }

  const gen = S.gen;
  const format = { enc: S.enc, bom: S.bom, eol: S.eol };
  let bytes;
  try {
    bytes = encodeText(applyEol(editor.text(), format.eol), format.enc, { bom: format.bom });
  } catch (e) {
    if (!(e instanceof EncodeError)) throw e;
    S.failed = true;
    refreshStatus();
    setBanner('save', {
      kind: 'error',
      text: `Not saved. ${e.message}.`,
      actions: [{
        label: 'Save as UTF-8 instead',
        primary: true,
        run: () => {
          S.enc = 'utf-8';
          S.bom = false;
          S.formatDirty = true;
          syncMenu();
          save({ manual: true });
        },
      }],
    });
    return;
  }

  S.saving = true;
  S.savingBytes = bytes.length;
  refreshStatus();
  try {
    if (!force) {
      const remote = await withDrive((t) => drive.getMeta(t, S.id, S.keys, 'md5Checksum,headRevisionId'), { inline: true });
      if (changedInDrive(remote)) {
        S.conflict = true;
        showConflict();
        return;
      }
    }
    const result = await withDrive((t) => drive.upload(t, S.id, bytes, S.meta.mimeType, S.keys), { inline: true });
    S.meta = { ...S.meta, ...result };
    S.known = { md5: result.md5Checksum, rev: result.headRevisionId };
    S.bytes = bytes;
    S.readEncoding = format.enc;
    S.savedGen = gen;
    if (S.enc === format.enc && S.bom === format.bom && S.eol === format.eol) S.formatDirty = false;
    S.failed = false;
    S.conflict = false;
    clearBanner('save');
    clearBanner('conflict');
    if (S.kind === 'geo' && editor.view.state.doc.length > LIVE_GEO_MAX && $('#workspace').dataset.mode !== 'edit') renderPreview();
  } catch (e) {
    S.failed = true;
    reportSaveError(e);
  } finally {
    S.saving = false;
    refreshStatus();
    syncMenu();
    if (S.pending) {
      // Save was pressed again while saving: save what was typed since.
      S.pending = false;
      if (dirty() && !S.failed && !S.conflict) save();
    }
  }
}

function reportSaveError(e) {
  if (e instanceof drive.DriveError && e.transient) {
    setBanner('save', {
      kind: 'warn',
      text: `Not saved yet: ${e.message}`,
      actions: [{ label: 'Retry', primary: true, run: () => save({ manual: true }) }],
    });
    return;
  }
  setBanner('save', {
    kind: 'error',
    text: `Not saved. Google Drive says: ${e.message || e}`,
    actions: [{ label: 'Retry', primary: true, run: () => save({ manual: true }) }, { label: 'Copy my text', run: copyText }],
  });
}

function showConflict() {
  setBanner('conflict', {
    kind: 'error',
    text: 'This file was changed in Google Drive after you opened it (on another device, or by someone else). Your edits are not saved yet.',
    actions: [
      { label: 'Overwrite with mine', run: () => save({ force: true }) },
      { label: "Load Drive's version", run: reloadFromDrive },
      { label: 'Copy my text', run: copyText },
    ],
  });
}

function shareUrl() {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('file', S.id);
  if (S.keys[S.id]) url.searchParams.set('rk', S.keys[S.id]);
  return url.href;
}

/** Copy (or, on a phone, share) a link to this file. Drive's own sharing decides who gets in. */
async function shareLink() {
  const url = shareUrl();
  if (navigator.share && window.matchMedia('(pointer: coarse)').matches) {
    try {
      await navigator.share({ title: S.meta.name, url });
      return;
    } catch (e) {
      if (e?.name === 'AbortError') return;
    }
  }
  let copied = false;
  try {
    await navigator.clipboard.writeText(url);
    copied = true;
  } catch {
    // Clipboard blocked: the link is in the banner to copy by hand.
  }
  const link = driveLink(S.meta);
  setBanner('share', {
    text: `${copied ? 'Link copied' : 'Share link'}: ${url} — anyone who can open this file in Google Drive can open it in Plainsight with this link. To let anyone with the link view it without signing in, share the file in Drive as "Anyone with the link".`,
    actions: link ? [{ label: 'Sharing in Google Drive', href: link }] : [],
  });
}

async function copyText() {
  try {
    await navigator.clipboard.writeText(editor.text());
    setBanner('copied', { text: 'Your text is on the clipboard.' });
  } catch {
    setBanner('copied', { kind: 'error', text: "Couldn't copy to the clipboard. Select all (Ctrl+A) and copy by hand." });
  }
}

async function confirmDiscard() {
  const answer = await ask({
    title: 'Discard your changes?',
    text: 'You have edits that are not saved to Google Drive yet.',
    buttons: [{ label: 'Cancel', value: false }, { label: 'Discard', value: true, primary: true }],
  });
  return answer === true;
}

async function reloadFromDrive() {
  if (dirty() && !await confirmDiscard()) return;
  await openFile();
}

// ---------------------------------------------------------------- header, menu, modes

function refreshStatus() {
  if (!S.meta) return;
  let kind = 'saved';
  let text = 'Saved';
  if (S.readOnly) [kind, text] = ['readonly', 'View only'];
  else if (S.needAuth) [kind, text] = ['error', 'Sign in to save'];
  else if (S.saving) [kind, text] = ['saving', S.savingBytes > SIMPLE_UPLOAD_MAX ? `Saving ${mb(S.savingBytes)}…` : 'Saving…'];
  else if (S.conflict) [kind, text] = ['error', 'Changed in Drive'];
  else if (S.failed) [kind, text] = ['error', 'Not saved'];
  else if (dirty()) [kind, text] = ['dirty', 'Unsaved changes'];
  setStatus(kind, text);
  const saveButton = $('#save');
  saveButton.hidden = S.readOnly;
  saveButton.disabled = !dirty() && !S.conflict && !S.failed;
  const parts = [];
  if (S.enc !== 'utf-8' || S.bom) parts.push(encodingLabel(S.enc).replace(/ \(.*\)$/, '') + (S.bom && S.enc === 'utf-8' ? ' BOM' : ''));
  if (S.eol !== 'lf') parts.push(S.eol.toUpperCase());
  $('#format').textContent = parts.join(' · ');
}

function renderFileName() {
  const button = $('#file-name');
  button.textContent = S.meta.name;
  button.disabled = !S.meta.capabilities?.canRename;
  button.title = button.disabled ? S.meta.name : 'Rename';
  document.title = `${S.meta.name} – ${APP_NAME}`;
}

async function renameFile() {
  const name = await ask({
    title: 'Rename file',
    input: S.meta.name,
    buttons: [{ label: 'Cancel', value: null }, { label: 'Rename', primary: true }],
  });
  if (!name || name === S.meta.name) return;
  try {
    const result = await withDrive((t) => drive.rename(t, S.id, name, S.keys), { inline: true });
    S.meta = { ...S.meta, ...result };
    renderFileName();
    editor.setLanguage(S.meta.name);
    const kind = fileKind(S.meta);
    if (kind !== S.kind && S.kind !== 'kmz' && kind !== 'kmz') {
      S.kind = kind;
      resetPreview();
      setMode(savedMode());
    }
  } catch (e) {
    setBanner('rename', { kind: 'error', text: `Not renamed. Google Drive says: ${e.message || e}` });
  }
}

// View modes. Markdown: Edit / Split / Preview, starting in Edit. GPX and KML: Map / Split /
// Edit, starting on the map. KMZ: the map only. Each kind remembers its last mode.
const MODES = {
  markdown: [['edit', 'Edit'], ['split', 'Split'], ['preview', 'Preview']],
  geo: [['preview', 'Map'], ['split', 'Split'], ['edit', 'Edit']],
};
const DEFAULT_MODE = { markdown: 'edit', geo: 'preview', kmz: 'preview', text: 'edit' };

function savedMode() {
  if (S.kind === 'markdown') return prefs.get('mode.markdown', prefs.get('mode', 'edit'));
  if (S.kind === 'geo') return prefs.get('mode.geo', 'preview');
  return DEFAULT_MODE[S.kind];
}

function modeButtons() {
  const modes = (S.kind === 'markdown' && !S.large) || S.kind === 'geo' ? MODES[S.kind] : [];
  const box = $('#view-mode');
  if (box.dataset.kind !== S.kind || box.childElementCount !== modes.length) {
    box.dataset.kind = S.kind;
    box.replaceChildren(...modes.map(([mode, label]) => el('button', {
      type: 'button',
      'data-mode': mode,
      class: mode === 'split' ? 'wide-only' : null,
      text: label,
      onclick: () => {
        prefs.set(`mode.${S.kind}`, mode);
        setMode(mode);
      },
    })));
  }
  box.hidden = modes.length === 0;
  return modes.map(([mode]) => mode);
}

function setMode(mode) {
  const allowed = modeButtons();
  let m = allowed.includes(mode) ? mode : (allowed.length ? DEFAULT_MODE[S.kind] : 'edit');
  if (S.kind === 'kmz') m = 'preview';
  // Split doesn't fit on a phone: fall back to the kind's main view.
  if (m === 'split' && window.matchMedia('(max-width: 760px)').matches) m = DEFAULT_MODE[S.kind] === 'preview' ? 'preview' : 'edit';
  $('#workspace').dataset.mode = m;
  for (const b of document.querySelectorAll('#view-mode button')) b.setAttribute('aria-pressed', String(b.dataset.mode === m));
  if (m !== 'edit') renderPreview();
}

/** Empty the preview pane when a different kind of file (or none) is shown there. */
function resetPreview() {
  clearTimeout(previewTimer);
  S.geoView?.destroy();
  S.geoView = null;
  const preview = $('#preview');
  preview.replaceChildren();
  preview.classList.toggle('geo', S.kind === 'geo' || S.kind === 'kmz');
  preview.setAttribute('aria-label', S.kind === 'geo' || S.kind === 'kmz' ? 'Map' : 'Markdown preview');
}

// Big GPX/KML files: re-reading them on every pause would stall typing; the map catches up
// after each save instead.
const LIVE_GEO_MAX = 5 * 1024 * 1024;

let previewTimer = 0;
function schedulePreview() {
  if ($('#workspace').dataset.mode === 'edit') return;
  if (S.kind === 'geo' && editor.view.state.doc.length > LIVE_GEO_MAX) return;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(renderPreview, S.kind === 'geo' ? 600 : 250);
}

async function renderPreview() {
  if (S.kind === 'geo' || S.kind === 'kmz') {
    const { createGeoView, parseGeo } = await import('./geoview.js');
    if (!S.geoView) S.geoView = createGeoView($('#preview'), { prefs });
    const view = S.geoView;
    try {
      view.show(parseGeo(S.kind === 'kmz' ? S.bytes : editor.text()));
    } catch (e) {
      view.showError(e.message || String(e));
    }
    view.resize();
    return;
  }
  const { renderInto } = await import('./markdown.js');
  renderInto($('#preview'), editor.text());
}

function fillEncodingSelect(select) {
  select.replaceChildren(...ENCODINGS.map((e) => el('option', { value: e.id, text: e.label })));
}

function syncMenu() {
  if (!S.meta) return;
  $('#reopen-as').value = S.readEncoding;
  $('#reopen-as').disabled = S.kind === 'kmz';
  $('#save-in').value = S.enc;
  $('#eol').value = S.eol;
  for (const id of ['#save-in', '#eol']) $(id).disabled = S.readOnly;
  $('#wrap').checked = prefs.get('wrap', true);
  const link = driveLink(S.meta);
  $('#drive-link').hidden = !link;
  if (link) $('#drive-link').href = link;
}

function closeMenu() {
  $('#menu').hidden = true;
  $('#menu-btn').setAttribute('aria-expanded', 'false');
}

function wireHeader() {
  fillEncodingSelect($('#reopen-as'));
  fillEncodingSelect($('#save-in'));
  $('#file-name').addEventListener('click', renameFile);
  $('#save').addEventListener('click', () => save({ manual: true }));
  $('#menu-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    const open = $('#menu').hidden;
    $('#menu').hidden = !open;
    $('#menu-btn').setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', (e) => {
    if (!$('#menu').hidden && !$('#menu').contains(e.target)) closeMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#menu').hidden) closeMenu();
  });

  $('#reopen-as').addEventListener('change', async (e) => {
    const encoding = e.target.value;
    if (dirty() && !await confirmDiscard()) {
      e.target.value = S.readEncoding;
      return;
    }
    closeMenu();
    present(decodeFile(S.bytes, encoding), { forceReadOnly: S.forcedReadOnly });
  });
  $('#save-in').addEventListener('change', (e) => {
    S.enc = e.target.value;
    S.bom = S.enc.startsWith('utf-16') ? true : (S.enc === 'utf-8' && S.bom);
    S.formatDirty = true;
    refreshStatus();
  });
  $('#eol').addEventListener('change', (e) => {
    S.eol = e.target.value;
    S.formatDirty = true;
    clearBanner('eol');
    refreshStatus();
  });
  $('#wrap').addEventListener('change', (e) => {
    prefs.set('wrap', e.target.checked);
    editor.setWrap(e.target.checked);
  });
  $('#share-link').addEventListener('click', () => {
    closeMenu();
    shareLink();
  });
  $('#switch-account').addEventListener('click', () => {
    closeMenu();
    switchAccount();
  });
}

// ---------------------------------------------------------------- landing page

function landing() {
  showPage('landing');
  const button = $('#connect');
  const result = $('#connect-result');
  if (!CLIENT_ID) {
    button.disabled = true;
    result.textContent = 'This copy of Plainsight has no Google client ID configured yet.';
    return;
  }
  button.addEventListener('click', async () => {
    result.textContent = '';
    try {
      const token = await auth.signIn();
      result.textContent = token.installed
        ? 'Connected. In Google Drive, right-click a text file and choose Open with → Plainsight. The first time, it can take a few minutes to show up.'
        : 'Signed in, but without permission to add Plainsight to the "Open with" menu. Connect again and allow it.';
    } catch (e) {
      result.textContent = e.message;
    }
  });
}

// ---------------------------------------------------------------- start

window.addEventListener('beforeunload', (e) => {
  if (S.meta && !S.readOnly && (dirty() || S.saving)) {
    e.preventDefault();
    e.returnValue = '';
  }
});
window.addEventListener('keydown', (e) => {
  // The editor handles Ctrl+S itself when it has focus (and marks the event handled).
  if (!e.defaultPrevented && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    save({ manual: true });
  }
});

function main() {
  wireHeader();
  const req = parseRequest();
  if (!req) {
    landing();
    return;
  }
  if (req.error) {
    message(APP_NAME, req.error);
    return;
  }
  if (!CLIENT_ID) {
    message('Not configured', 'This copy of Plainsight has no Google client ID configured yet.');
    return;
  }
  S.req = req;
  S.user = req.user;
  if (req.action === 'open') {
    S.id = req.id;
    S.keys = req.resourceKey ? { [req.id]: req.resourceKey } : {};
    if (req.shared) openShared();
    else openFile();
  } else {
    createFile();
  }
}

main();
