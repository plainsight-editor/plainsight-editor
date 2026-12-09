// Build-time settings. __PLAINSIGHT_CLIENT_ID__ is replaced by build.mjs from
// plainsight.config.json (or PLAINSIGHT_CLIENT_ID in the environment, used by the tests).
// The OAuth client ID is public by design: Google only issues tokens for it to pages
// served from the origins registered with the client.

export const CLIENT_ID = __PLAINSIGHT_CLIENT_ID__;

// Nonce for CodeMirror's <style> elements, matching the page's CSP (see build.mjs).
export const STYLE_NONCE = __PLAINSIGHT_STYLE_NONCE__;

// drive.file: only files the user opens with Plainsight (or creates with it), never the whole
// Drive. drive.install: adds Plainsight to Drive's "Open with" and "New" menus.
export const SCOPE_FILE = 'https://www.googleapis.com/auth/drive.file';
export const SCOPE_INSTALL = 'https://www.googleapis.com/auth/drive.install';
export const SCOPES = [SCOPE_FILE, SCOPE_INSTALL];

export const APP_NAME = 'Plainsight';
// Size limits. The browser holds a file several times over (the bytes, the decoded text at
// 2 bytes per character, the editor's copy, a copy per save): roughly 5-7x its size.
// Files above LARGE_BYTES open view-only ("Edit anyway" unlocks them) and never autosave,
// because every save uploads the whole file again.
export const LARGE_BYTES = 20 * 1024 * 1024;
// Drive's simple upload is documented for up to 5 MB; larger saves use a resumable upload.
export const SIMPLE_UPLOAD_MAX = 5 * 1024 * 1024;

/** Largest file this device should open: 250 MB on a computer, 50 MB on phones and small-memory devices. */
export function maxBytes() {
  const phone = window.matchMedia('(pointer: coarse)').matches && Math.min(window.screen.width, window.screen.height) < 820;
  const lowMemory = navigator.deviceMemory !== undefined && navigator.deviceMemory < 4;
  return (phone || lowMemory ? 50 : 250) * 1024 * 1024;
}
export const AUTOSAVE_DELAY_MS = 2500;
export const RETRY_DELAY_MS = 10000;
