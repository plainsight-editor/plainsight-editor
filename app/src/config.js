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
export const MAX_BYTES = 20 * 1024 * 1024;
export const AUTOSAVE_DELAY_MS = 2500;
export const RETRY_DELAY_MS = 10000;
