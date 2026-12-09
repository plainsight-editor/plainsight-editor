// Unit tests for src/encoding.js: run with `npm run test:unit` (Node's built-in runner).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeFile, detectEncoding, encodeText, applyEol, EncodeError, looksBinary, eolCounts,
} from '../../src/encoding.js';

const RU = 'Съешь же ещё этих мягких французских булок, да выпей чаю.\nВторая строка — «кавычки» и №5.\n';
// KOI8-R and CP866 have no typographic dashes or guillemets.
const RU_PLAIN = 'Съешь же ещё этих мягких французских булок, да выпей чаю.\nВторая строка: Ёлка, ПРОПИСНЫЕ и цифры 5.\n';
const DE = 'Grüße aus Zürich, schöne Straße. Ça va? Déjà vu.\n';

// Reference encoders for the fixtures, independent of the code under test.
function legacyBytes(text, encoding) {
  const all = new TextDecoder(encoding).decode(new Uint8Array(256).map((_, i) => i));
  return Uint8Array.from([...text].map((ch) => {
    const i = all.indexOf(ch);
    if (i < 0) throw new Error(`fixture char ${ch} not in ${encoding}`);
    return i;
  }));
}

const roundTrip = (bytes) => {
  const d = decodeFile(bytes);
  return encodeText(applyEol(d.text, d.eol), d.encoding, { bom: d.bom });
};

test('plain UTF-8 and ASCII', () => {
  const bytes = new TextEncoder().encode(RU);
  assert.equal(detectEncoding(bytes), 'utf-8');
  const d = decodeFile(bytes);
  assert.equal(d.text, RU);
  assert.equal(d.bom, false);
  assert.equal(d.eol, 'lf');
  assert.deepEqual(roundTrip(bytes), bytes);
  assert.equal(detectEncoding(new TextEncoder().encode('hello\n')), 'utf-8');
});

test('UTF-8 BOM is kept', () => {
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(RU)]);
  const d = decodeFile(bytes);
  assert.equal(d.encoding, 'utf-8');
  assert.equal(d.bom, true);
  assert.equal(d.text, RU);
  assert.deepEqual(roundTrip(bytes), bytes);
});

for (const enc of ['windows-1251', 'koi8-r', 'ibm866']) {
  test(`Russian in ${enc} is detected and written back byte for byte`, () => {
    const text = enc === 'windows-1251' ? RU : RU_PLAIN;
    const bytes = legacyBytes(text, enc);
    assert.equal(detectEncoding(bytes), enc);
    assert.equal(decodeFile(bytes).text, text);
    assert.deepEqual(roundTrip(bytes), bytes);
  });
}

test('a short Cyrillic line in windows-1251', () => {
  const bytes = legacyBytes('Привет, мир\n', 'windows-1251');
  assert.equal(detectEncoding(bytes), 'windows-1251');
});

test('Western European text in windows-1252', () => {
  const bytes = legacyBytes(DE, 'windows-1252');
  assert.equal(detectEncoding(bytes), 'windows-1252');
  assert.equal(decodeFile(bytes).text, DE);
  assert.deepEqual(roundTrip(bytes), bytes);
});

test('UTF-16 with and without BOM', () => {
  const le = encodeText(RU, 'utf-16le', { bom: true });
  assert.deepEqual([...le.subarray(0, 2)], [0xff, 0xfe]);
  let d = decodeFile(le);
  assert.equal(d.encoding, 'utf-16le');
  assert.equal(d.bom, true);
  assert.equal(d.text, RU);
  assert.deepEqual(roundTrip(le), le);

  const beNoBom = encodeText('Hello world, plain ASCII text\n', 'utf-16be');
  d = decodeFile(beNoBom);
  assert.equal(d.encoding, 'utf-16be');
  assert.equal(d.text, 'Hello world, plain ASCII text\n');
  assert.equal(d.binary, false);
});

test('emoji survive UTF-16 (surrogate pairs)', () => {
  const text = 'ok 👍🏽 done\n';
  const bytes = encodeText(text, 'utf-16le', { bom: true });
  assert.equal(decodeFile(bytes).text, text);
});

test('CRLF and CR line endings are restored on save', () => {
  const crlf = new TextEncoder().encode('one\r\ntwo\r\nthree\r\n');
  const d = decodeFile(crlf);
  assert.equal(d.eol, 'crlf');
  assert.equal(d.text, 'one\ntwo\nthree\n');
  assert.deepEqual(roundTrip(crlf), crlf);

  const cr = new TextEncoder().encode('a\rb\rc');
  assert.equal(decodeFile(cr).eol, 'cr');
  assert.deepEqual(roundTrip(cr), cr);
});

test('mixed line endings are reported', () => {
  const d = decodeFile(new TextEncoder().encode('a\r\nb\nc\r\n'));
  assert.equal(d.mixedEol, true);
  assert.equal(d.eol, 'crlf');
});

test('no trailing newline stays without one', () => {
  const bytes = new TextEncoder().encode('no newline at end');
  assert.deepEqual(roundTrip(bytes), bytes);
});

test('characters missing from a code page refuse to save', () => {
  assert.throws(() => encodeText('Привет 👍 €', 'koi8-r'), (e) => {
    assert.ok(e instanceof EncodeError);
    assert.deepEqual(e.chars, ['👍', '€']);
    return true;
  });
  // The same text is fine in UTF-8.
  assert.ok(encodeText('Привет 👍 €', 'utf-8').length > 0);
});

test('invalid bytes for a forced encoding are flagged as lossy', () => {
  const cp1251 = legacyBytes(RU, 'windows-1251');
  const d = decodeFile(cp1251, 'utf-8');
  assert.equal(d.lossy, true);
  assert.equal(decodeFile(cp1251).lossy, false);
});

test('binary files are recognised', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
  assert.equal(looksBinary(png, detectEncoding(png)), true);
  assert.equal(decodeFile(new TextEncoder().encode(RU)).binary, false);
  assert.equal(decodeFile(new Uint8Array()).binary, false);
});

test('empty file', () => {
  const d = decodeFile(new Uint8Array());
  assert.equal(d.text, '');
  assert.equal(d.encoding, 'utf-8');
  assert.deepEqual(encodeText('', 'utf-8'), new Uint8Array());
});

test('eolCounts counts each kind of line ending', () => {
  assert.deepEqual(eolCounts('a\r\nb\nc\rd\r\n'), { crlf: 2, lf: 1, cr: 1 });
  assert.deepEqual(eolCounts('one\ntwo\n'), { crlf: 0, lf: 2, cr: 0 });
  assert.deepEqual(eolCounts(''), { crlf: 0, lf: 0, cr: 0 });
});

test('a 30 MB Windows-1251 CRLF file round-trips byte for byte', () => {
  const line = 'Строка номер для проверки большого файла, 0123456789\r\n';
  const chunk = legacyBytes(line, 'windows-1251');
  const bytes = new Uint8Array(Math.floor((30 * 1024 * 1024) / chunk.length) * chunk.length);
  for (let i = 0; i < bytes.length; i += chunk.length) bytes.set(chunk, i);
  const start = Date.now();
  const d = decodeFile(bytes);
  assert.equal(d.encoding, 'windows-1251');
  assert.equal(d.eol, 'crlf');
  assert.equal(d.mixedEol, false);
  assert.deepEqual(encodeText(applyEol(d.text, d.eol), d.encoding, { bom: d.bom }), bytes);
  assert.ok(Date.now() - start < 20000, `took ${Date.now() - start} ms`);
});
