// Build Plainsight into dist/: bundle with esbuild, write index.html with the
// Content-Security-Policy, and collect the licences of every bundled package.
//
//   npm run build                          # client ID from plainsight.config.json
//   PLAINSIGHT_CLIENT_ID=… npm run build   # override (the e2e tests use a fake one)
//   PLAINSIGHT_OUTDIR=dist-test            # build somewhere else (the e2e tests do)

import * as esbuild from 'esbuild';
import { readFile, writeFile, rm, mkdir, copyFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const OUT = process.env.PLAINSIGHT_OUTDIR || 'dist';
const config = JSON.parse(await readFile('plainsight.config.json', 'utf8'));
const clientId = process.env.PLAINSIGHT_CLIENT_ID ?? config.clientId ?? '';
if (clientId && !/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(clientId)) {
  throw new Error(`Not a Google OAuth client ID: ${clientId}`);
}
if (!clientId) console.warn('warning: no Google client ID; the page will say it is not configured');
const apiKey = process.env.PLAINSIGHT_API_KEY ?? config.apiKey ?? '';
if (apiKey && !/^AIza[0-9A-Za-z_-]{35}$/.test(apiKey)) throw new Error('Not a Google API key');
const projectNumber = String(config.projectNumber ?? '');
if (!/^\d{6,20}$/.test(projectNumber)) throw new Error('projectNumber must be the Cloud project number');
if (!apiKey) console.warn('warning: no API key; sharing links to public files and the file picker are off');

// CodeMirror injects its styles as <style> elements; they carry this nonce so the CSP can
// let them in while still refusing any other <style> element. It is not a secret (it is
// in the page source); it is new on every build.
const STYLE_NONCE = randomBytes(18).toString('base64');

// The page's whole security policy. Only our own scripts and Google's sign-in library may
// run; data may go only to the Drive API and Google sign-in. No inline script or style,
// no plugins, no <base>, no form posts, and innerHTML only through the DOMPurify policy.
const CSP = [
  "default-src 'none'",
  // apis.google.com: the loader for Google's file picker (sharing), only fetched when needed.
  "script-src 'self' https://accounts.google.com/gsi/client https://apis.google.com",
  `style-src 'self' 'nonce-${STYLE_NONCE}' https://accounts.google.com/gsi/style`,
  // Map tiles for GPX/KML come from OpenStreetMap's tile server, and only from there.
  "img-src 'self' data: https://tile.openstreetmap.org",
  "font-src 'self'",
  'connect-src https://www.googleapis.com https://accounts.google.com/gsi/',
  // docs.google.com: Google's file picker runs in an iframe from there.
  'frame-src https://accounts.google.com/gsi/ https://docs.google.com',
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
  "require-trusted-types-for 'script'",
  // dompurify: sanitized HTML; goog#html: Google's sign-in library; default: cleans the
  // HTML strings Leaflet writes (safehtml.js); plainsight-xml: parsing GPX/KML as XML only.
  // plainsight-script: loads exactly one script URL, the picker loader (picker.js); gapi#gapi:
  // that loader's own policy for the picker scripts it fetches from apis.google.com.
  "trusted-types dompurify goog#html default plainsight-xml plainsight-script gapi#gapi",
].join('; ');

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });

const result = await esbuild.build({
  entryPoints: ['src/main.js'],
  bundle: true,
  splitting: true,
  format: 'esm',
  minify: true,
  target: ['es2022', 'chrome111', 'firefox115', 'safari16.4'],
  outdir: OUT,
  entryNames: 'assets/[name]-[hash]',
  chunkNames: 'assets/[name]-[hash]',
  define: {
    __PLAINSIGHT_CLIENT_ID__: JSON.stringify(clientId),
    __PLAINSIGHT_STYLE_NONCE__: JSON.stringify(STYLE_NONCE),
    __PLAINSIGHT_API_KEY__: JSON.stringify(apiKey),
    __PLAINSIGHT_PROJECT_NUMBER__: JSON.stringify(projectNumber),
  },
  legalComments: 'none',
  metafile: true,
  // Leaflet's stylesheet refers to a few PNGs (layer and marker icons).
  loader: { '.png': 'file' },
  assetNames: 'assets/[name]-[hash]',
  logLevel: 'warning',
});

const outputs = Object.entries(result.metafile.outputs);
const [mainJs, mainOut] = outputs.find(([, o]) => o.entryPoint === 'src/main.js');
// Relative paths: GitHub Pages serves this repo under /plainsight-editor/, not at the root.
const rel = (p) => path.relative(OUT, p).split(path.sep).join('/');

const html = (await readFile('src/index.html', 'utf8'))
  .replace('%CSP%', CSP)
  .replace('%CSS%', rel(mainOut.cssBundle))
  .replace('%JS%', rel(mainJs));
await writeFile(`${OUT}/index.html`, html);
await copyFile('icons/icon.svg', `${OUT}/icon.svg`);
// The privacy page is static: no scripts, its own stylesheet.
await copyFile('src/privacy.html', `${OUT}/privacy.html`);
await copyFile('src/privacy.css', `${OUT}/privacy.css`);
// GitHub Pages: serve files as they are, no Jekyll processing.
await writeFile(`${OUT}/.nojekyll`, '');

// Licence texts of everything that ends up in the bundle (MIT/BSD/Apache require it).
const packages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
  const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
  if (m) packages.set(m[1], `node_modules/${m[1]}`);
}
const sections = [];
for (const [name, dir] of [...packages].sort()) {
  const pkg = JSON.parse(await readFile(`${dir}/package.json`, 'utf8'));
  const licenseFile = (await readdir(dir)).find((f) => /^(licen[cs]e|copying)/i.test(f));
  const text = licenseFile ? await readFile(`${dir}/${licenseFile}`, 'utf8') : `License: ${pkg.license}`;
  sections.push(`${name} ${pkg.version} (${pkg.license})\n${'-'.repeat(60)}\n${text.trim()}\n`);
}
await writeFile(`${OUT}/third-party-licenses.txt`,
  `Plainsight bundles the following open-source packages.\n\n${sections.join('\n\n')}`);

const size = outputs.reduce((sum, [, o]) => sum + o.bytes, 0);
console.log(`built ${OUT}/ (${outputs.length} files, ${(size / 1024).toFixed(0)} KiB, ${packages.size} packages)${existsSync(`${OUT}/index.html`) ? '' : ' — index.html missing!'}`);
