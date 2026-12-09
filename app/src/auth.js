// Google sign-in with the Google Identity Services token model: a pop-up from Google
// hands this page a short-lived (1 h) access token. There is no refresh token and no
// server; the token never leaves this browser except in requests to googleapis.com.
//
// Tokens are cached in localStorage until shortly before they expire, so opening a second
// file within the hour needs no extra tap. That is safe only because this origin
// (plainsight-editor.github.io) serves nothing but Plainsight, under a strict CSP.

import { CLIENT_ID, SCOPES, SCOPE_FILE } from './config.js';

const CACHE_KEY = 'plainsight.tokens';
const MARGIN_MS = 2 * 60 * 1000;

export class AuthError extends Error {
  constructor(message, type = '') {
    super(message);
    this.type = type;
  }
}

const memory = new Map();
const keyFor = (user) => user || '_';

function readCache() {
  try {
    const all = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
    return all && typeof all === 'object' ? all : {};
  } catch {
    return {};
  }
}

function writeCache(all) {
  const now = Date.now();
  for (const [k, t] of Object.entries(all)) if (!t || t.expiresAt - now < MARGIN_MS) delete all[k];
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(all));
  } catch {
    // Private mode or storage disabled: the in-memory copy still works for this tab.
  }
}

const usable = (t) => !!t && typeof t.accessToken === 'string' && t.expiresAt - Date.now() > MARGIN_MS;

/** A still-valid token for `user` from memory or the cache, or null. */
export function tokenFor(user) {
  const k = keyFor(user);
  let t = memory.get(k);
  if (usable(t)) return t;
  t = readCache()[k];
  if (usable(t)) {
    memory.set(k, t);
    return t;
  }
  return null;
}

export function forget(user) {
  const k = keyFor(user);
  memory.delete(k);
  const all = readCache();
  delete all[k];
  writeCache(all);
}

function waitForGis(timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    (function poll() {
      if (window.google?.accounts?.oauth2) return resolve(window.google.accounts.oauth2);
      if (Date.now() - start > timeoutMs) {
        return reject(new AuthError("Google sign-in didn't load. Check the connection, or whether a content blocker blocks accounts.google.com.", 'gis_missing'));
      }
      setTimeout(poll, 50);
    })();
  });
}

/**
 * Ask Google for a token. Must run from a click or key press: it opens a pop-up.
 * `prompt`: '' (consent only when needed) or 'select_account'.
 */
export async function signIn({ user, prompt = '' } = {}) {
  if (!CLIENT_ID) throw new AuthError('Plainsight is not configured yet: no Google client ID.', 'config');
  const oauth2 = await waitForGis();
  return new Promise((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: CLIENT_ID,
      scope: SCOPES.join(' '),
      include_granted_scopes: true,
      prompt,
      ...(user ? { login_hint: user, hint: user } : {}),
      callback(resp) {
        if (!resp || resp.error) {
          reject(new AuthError(resp?.error_description || resp?.error || 'Sign-in failed.', resp?.error || 'error'));
          return;
        }
        if (!oauth2.hasGrantedAllScopes(resp, SCOPE_FILE)) {
          reject(new AuthError('Google sign-in finished without access to your files. Try again and leave "See, edit, create and delete only the specific Google Drive files you use with this app" ticked.', 'scope'));
          return;
        }
        const seconds = Number(resp.expires_in) > 0 ? Number(resp.expires_in) : 3600;
        const token = {
          accessToken: String(resp.access_token),
          expiresAt: Date.now() + seconds * 1000,
          installed: oauth2.hasGrantedAllScopes(resp, SCOPES[1]),
        };
        const k = keyFor(user);
        memory.set(k, token);
        const all = readCache();
        all[k] = token;
        writeCache(all);
        resolve(token);
      },
      error_callback(err) {
        const type = err?.type || 'error';
        const text = {
          popup_closed: 'The Google sign-in window was closed before it finished.',
          popup_failed_to_open: 'The Google sign-in window was blocked. Allow pop-ups for this site and try again.',
        }[type] || err?.message || 'Sign-in failed.';
        reject(new AuthError(text, type));
      },
    });
    client.requestAccessToken();
  });
}
