// The few Google Drive API v3 calls Plainsight makes, with plain fetch (no Google client
// library). Every request carries the user's access token and goes to googleapis.com only.

import { SIMPLE_UPLOAD_MAX } from './config.js';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

export const META_FIELDS = 'id,name,mimeType,size,md5Checksum,headRevisionId,modifiedTime,webViewLink,capabilities(canEdit,canRename)';

export class DriveError extends Error {
  constructor(message, status, reason = '') {
    super(message);
    this.status = status;
    this.reason = reason;
  }

  /** Worth retrying later: no connection, rate limit or a Google-side error. */
  get transient() {
    if (this.reason === 'noUploadUrl') return false;
    return this.status === 0 || this.status === 429 || this.status >= 500
      || (this.status === 403 && /rateLimit/i.test(this.reason));
  }
}

/** `keys`: {fileId: resourceKey} for files shared by link that need one. */
function keyHeader(keys) {
  const parts = Object.entries(keys || {}).filter(([, v]) => v).map(([id, k]) => `${id}/${k}`);
  return parts.length ? { 'X-Goog-Drive-Resource-Keys': parts.join(',') } : {};
}

async function send(url, { token, method = 'GET', headers = {}, body, keys }) {
  let res;
  try {
    res = await fetch(url, {
      method,
      body,
      // No token: an anonymous request with the API key in the URL (public files only).
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...keyHeader(keys), ...headers },
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
  } catch {
    throw new DriveError("Couldn't reach Google Drive. Check the connection.", 0, 'network');
  }
  if (!res.ok) {
    let message = `Google Drive answered ${res.status}`;
    let reason = '';
    try {
      const j = await res.json();
      message = j?.error?.message || message;
      reason = j?.error?.errors?.[0]?.reason || j?.error?.status || '';
    } catch {
      // Not JSON: keep the generic message.
    }
    throw new DriveError(message, res.status, reason);
  }
  return res;
}

async function call(url, { as = 'json', ...options }) {
  const res = await send(url, options);
  if (as === 'bytes') return new Uint8Array(await res.arrayBuffer());
  return res.json();
}

const fileUrl = (base, id, params) => `${base}/files/${encodeURIComponent(id)}?${new URLSearchParams({ supportsAllDrives: 'true', ...params })}`;

export function getMeta(token, id, keys, fields = META_FIELDS) {
  return call(fileUrl(API, id, { fields }), { token, keys });
}

export function download(token, id, keys) {
  return call(fileUrl(API, id, { alt: 'media' }), { token, keys, as: 'bytes' });
}

/**
 * A file shared as "Anyone with the link", read without signing in: the request carries only
 * the API key. Google answers 403/404 for anything that isn't public.
 */
export function getMetaPublic(apiKey, id, keys) {
  return call(fileUrl(API, id, { fields: META_FIELDS, key: apiKey }), { token: null, keys });
}

export function downloadPublic(apiKey, id, keys) {
  return call(fileUrl(API, id, { alt: 'media', key: apiKey }), { token: null, keys, as: 'bytes' });
}

/**
 * Replace the file's content in place (a new revision of the same file). Up to 5 MB in one
 * simple request; above that Drive wants a resumable upload: one request opens an upload
 * session, a second sends the bytes to the session's address.
 */
export async function upload(token, id, bytes, mimeType, keys) {
  const type = mimeType || 'text/plain';
  if (bytes.length <= SIMPLE_UPLOAD_MAX) {
    return call(fileUrl(UPLOAD, id, { uploadType: 'media', fields: META_FIELDS }), {
      token,
      keys,
      method: 'PATCH',
      headers: { 'Content-Type': type },
      body: bytes,
    });
  }
  const start = await send(fileUrl(UPLOAD, id, { uploadType: 'resumable', fields: META_FIELDS }), {
    token,
    keys,
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': type,
      'X-Upload-Content-Length': String(bytes.length),
    },
    body: '{}',
  });
  const session = start.headers.get('Location') || '';
  // Only ever send the file to Google's own upload endpoint.
  if (!session.startsWith(`${UPLOAD}/files/`)) {
    throw new DriveError("Google Drive didn't return an upload address for this large file.", 0, 'noUploadUrl');
  }
  return call(session, { token, keys, method: 'PUT', headers: { 'Content-Type': type }, body: bytes });
}

export function rename(token, id, name, keys) {
  return call(fileUrl(API, id, { fields: META_FIELDS }), {
    token,
    keys,
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ name }),
  });
}

/** Create a new (empty) file, in `folderId` when Drive's "New" menu gave one. */
export function create(token, { name, mimeType, folderId, keys }) {
  const boundary = `plainsight-${crypto.randomUUID()}`;
  const meta = { name, mimeType, ...(folderId ? { parents: [folderId] } : {}) };
  const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`
    + `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n\r\n--${boundary}--\r\n`;
  const url = `${UPLOAD}/files?${new URLSearchParams({ uploadType: 'multipart', supportsAllDrives: 'true', fields: META_FIELDS })}`;
  return call(url, {
    token,
    keys,
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
}
