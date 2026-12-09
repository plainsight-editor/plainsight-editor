// Text encodings: detect what a Drive file is written in, decode it for the editor, and
// encode the edited text back to exactly the same encoding, byte-order mark and line
// endings, so saving a Windows-1251 file with CRLF endings doesn't silently turn it
// into UTF-8 with LF.
//
// Pure functions only (no DOM): the unit tests run them under Node.

export const ENCODINGS = [
  { id: 'utf-8', label: 'UTF-8' },
  { id: 'utf-16le', label: 'UTF-16 LE' },
  { id: 'utf-16be', label: 'UTF-16 BE' },
  { id: 'windows-1251', label: 'Windows-1251 (Cyrillic)' },
  { id: 'koi8-r', label: 'KOI8-R (Cyrillic)' },
  { id: 'ibm866', label: 'CP866 (Cyrillic, DOS)' },
  { id: 'x-mac-cyrillic', label: 'Mac Cyrillic' },
  { id: 'iso-8859-5', label: 'ISO-8859-5 (Cyrillic)' },
  { id: 'windows-1252', label: 'Windows-1252 (Western)' },
  { id: 'windows-1250', label: 'Windows-1250 (Central European)' },
];

const UTF16 = new Set(['utf-16le', 'utf-16be']);
const SINGLE_BYTE = new Set(ENCODINGS.map((e) => e.id).filter((id) => id !== 'utf-8' && !UTF16.has(id)));

export function encodingLabel(id) {
  return ENCODINGS.find((e) => e.id === id)?.label ?? id;
}

export class EncodeError extends Error {
  constructor(encoding, chars) {
    super(`${chars.length} character(s) can't be written in ${encodingLabel(encoding)}: ${chars.join(' ')}`);
    this.encoding = encoding;
    this.chars = chars;
  }
}

/** Byte-order mark at the start of `bytes`, if any. */
export function sniffBom(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { encoding: 'utf-8', length: 3 };
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return { encoding: 'utf-16le', length: 2 };
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return { encoding: 'utf-16be', length: 2 };
  return null;
}

/** UTF-16 without a BOM: ASCII-heavy text has a zero byte in every other position. */
function sniffUtf16(bytes) {
  const n = Math.min(bytes.length, 4096) & ~1;
  if (n < 8) return null;
  let evenZero = 0;
  let oddZero = 0;
  for (let i = 0; i < n; i += 2) {
    if (bytes[i] === 0) evenZero++;
    if (bytes[i + 1] === 0) oddZero++;
  }
  const pairs = n / 2;
  if (oddZero / pairs > 0.4 && evenZero / pairs < 0.05) return 'utf-16le';
  if (evenZero / pairs > 0.4 && oddZero / pairs < 0.05) return 'utf-16be';
  return null;
}

/** True when the bytes look like a binary file rather than text in `encoding`. */
export function looksBinary(bytes, encoding) {
  if (UTF16.has(encoding)) return false;
  const n = Math.min(bytes.length, 8192);
  if (n === 0) return false;
  let control = 0;
  for (let i = 0; i < n; i++) {
    const b = bytes[i];
    if (b === 0) return true;
    // Control characters other than tab, LF, VT, FF, CR and ESC.
    if (b < 0x20 && b !== 9 && b !== 10 && b !== 11 && b !== 12 && b !== 13 && b !== 27) control++;
  }
  return control / n > 0.1;
}

const CYRILLIC_LOWER = /[а-яё]/g;
const CYRILLIC_UPPER = /[А-ЯЁ]/g;
// Characters that are neither ASCII, Cyrillic letters nor common typographic punctuation:
// what a wrong Cyrillic code page turns letters into (box drawing, symbols, accents).
const NOISE = /[^\u0000-\u007fА-Яа-яЁё«»„“”‘’–—…№ ]/g;

const count = (s, re) => (s.match(re) || []).length;

const SAMPLE_BYTES = 1024 * 1024;

/** Best single-byte code page for bytes that are not valid UTF-8 (judged on the first 1 MiB). */
export function guessSingleByte(all) {
  const bytes = all.subarray(0, SAMPLE_BYTES);
  // Cyrillic text is written almost entirely with high bytes (>= 0x80) that come in runs
  // (whole words). Western text has isolated high bytes (é, ü, ß inside Latin words).
  let high = 0;
  let inRuns = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] < 0x80) continue;
    high++;
    if ((i > 0 && bytes[i - 1] >= 0x80) || (i + 1 < bytes.length && bytes[i + 1] >= 0x80)) inRuns++;
  }
  if (high === 0 || inRuns / high < 0.5) return 'windows-1252';

  // Among the Cyrillic code pages, the right one gives mostly lowercase letters and no
  // noise; KOI8-R read as Windows-1251 (and the reverse) gives mostly UPPERCASE.
  let best = 'windows-1251';
  let bestScore = -Infinity;
  for (const enc of ['windows-1251', 'koi8-r', 'ibm866', 'x-mac-cyrillic', 'iso-8859-5']) {
    const text = new TextDecoder(enc).decode(bytes);
    const score = count(text, CYRILLIC_LOWER) + 0.3 * count(text, CYRILLIC_UPPER) - 2 * count(text, NOISE);
    if (score > bestScore) {
      bestScore = score;
      best = enc;
    }
  }
  return best;
}

/** Encoding of `bytes`: BOM first, then strict UTF-8, then a code-page guess. */
export function detectEncoding(bytes) {
  const bom = sniffBom(bytes);
  if (bom) return bom.encoding;
  const utf16 = sniffUtf16(bytes);
  if (utf16) return utf16;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return 'utf-8';
  } catch {
    return guessSingleByte(bytes);
  }
}

/** How many CRLF, LF and lone CR line endings `text` has (one pass, no allocations). */
export function eolCounts(text) {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  if (!text.includes('\r')) {
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lf++;
    return { crlf, lf, cr };
  }
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        crlf++;
        i++;
      } else {
        cr++;
      }
    } else if (c === 10) {
      lf++;
    }
  }
  return { crlf, lf, cr };
}

export function detectEol(text, counts = eolCounts(text)) {
  const { crlf, lf, cr } = counts;
  if (crlf > lf && crlf >= cr) return 'crlf';
  if (cr > lf && cr > crlf) return 'cr';
  return 'lf';
}

export const normalizeEol = (text) => (text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text);

export function applyEol(text, eol) {
  if (eol === 'crlf') return text.replace(/\n/g, '\r\n');
  if (eol === 'cr') return text.replace(/\n/g, '\r');
  return text;
}

/**
 * Decode a file for editing. `forced` overrides the detected encoding ("Reopen as").
 * Returns the text with \n line endings plus everything needed to write it back.
 * `lossy` means the bytes aren't valid in that encoding, so saving would change them.
 */
export function decodeFile(bytes, forced) {
  const encoding = forced || detectEncoding(bytes);
  const bom = sniffBom(bytes);
  const hasBom = !!bom && bom.encoding === encoding;
  const body = hasBom ? bytes.subarray(bom.length) : bytes;
  let raw;
  let lossy = false;
  try {
    raw = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    lossy = true;
    raw = new TextDecoder(encoding, { ignoreBOM: true }).decode(body);
  }
  const counts = eolCounts(raw);
  return {
    text: normalizeEol(raw),
    encoding,
    bom: hasBom,
    eol: detectEol(raw, counts),
    mixedEol: (counts.crlf > 0) + (counts.lf > 0) + (counts.cr > 0) > 1,
    binary: looksBinary(bytes, encoding),
    lossy,
  };
}

const reverseTables = new Map();

function reverseTable(encoding) {
  let table = reverseTables.get(encoding);
  if (!table) {
    table = new Map();
    const all = new Uint8Array(256).map((_, i) => i);
    const chars = new TextDecoder(encoding).decode(all);
    // A single-byte code page decodes each byte to exactly one UTF-16 unit.
    for (let i = 0; i < 256; i++) if (!table.has(chars[i])) table.set(chars[i], i);
    reverseTables.set(encoding, table);
  }
  return table;
}

/** Encode editor text (\n line endings already converted by the caller) to bytes. */
export function encodeText(text, encoding, { bom = false } = {}) {
  if (encoding === 'utf-8') {
    const body = new TextEncoder().encode(text);
    if (!bom) return body;
    const out = new Uint8Array(body.length + 3);
    out.set([0xef, 0xbb, 0xbf]);
    out.set(body, 3);
    return out;
  }
  if (UTF16.has(encoding)) {
    const le = encoding === 'utf-16le';
    const start = bom ? 2 : 0;
    const out = new Uint8Array(start + text.length * 2);
    if (bom) out.set(le ? [0xff, 0xfe] : [0xfe, 0xff]);
    for (let i = 0; i < text.length; i++) {
      const unit = text.charCodeAt(i);
      out[start + 2 * i + (le ? 0 : 1)] = unit & 0xff;
      out[start + 2 * i + (le ? 1 : 0)] = unit >> 8;
    }
    return out;
  }
  if (!SINGLE_BYTE.has(encoding)) throw new Error(`Unsupported encoding: ${encoding}`);
  const table = reverseTable(encoding);
  const out = new Uint8Array(text.length);
  const missing = new Set();
  let n = 0;
  for (const ch of text) {
    const b = table.get(ch);
    if (b === undefined) missing.add(ch);
    else out[n++] = b;
  }
  if (missing.size) throw new EncodeError(encoding, [...missing].slice(0, 12));
  return out.subarray(0, n);
}
