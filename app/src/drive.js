// The few Google Drive API v3 calls Plainsight makes, with plain fetch (no Google client
// library). Every request carries the user's access token and goes to googleapis.com only.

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
    return this.status === 0 || this.status === 429 || this.status >= 500
      || (this.status === 403 && /rateLimit/i.test(this.reason));
  }
}

/** `keys`: {fileId: resourceKey} for files shared by link that need one. */
function keyHeader(keys) {
  const parts = Object.entries(keys || {}).filter(([, v]) => v).map(([id, k]) => `${id}/${k}`);
  return parts.length ? { 'X-Goog-Drive-Resource-Keys': parts.join(',') } : {};
}

async function call(url, { token, method = 'GET', headers = {}, body, keys, as = 'json' }) {
  let res;
  try {
    res = await fetch(url, {
      method,
      body,
      headers: { Authorization: `Bearer ${token}`, ...keyHeader(keys), ...headers },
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

/** Replace the file's content in place (a new revision of the same file). */
export function upload(token, id, bytes, mimeType, keys) {
  return call(fileUrl(UPLOAD, id, { uploadType: 'media', fields: META_FIELDS }), {
    token,
    keys,
    method: 'PATCH',
    headers: { 'Content-Type': mimeType || 'text/plain' },
    body: bytes,
  });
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
