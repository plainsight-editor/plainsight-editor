# Plainsight

A plain-text editor for Google Drive. Open `.txt`, `.md` and other text files from Drive's
**Open with** menu, edit them, and they are saved back to the same file. Drive's **New**
menu can create a new text file in the current folder.

Live at <https://plainsight-editor.github.io/plainsight-editor/>, served by GitHub Pages from this repo.

- Editor: [CodeMirror 6](https://codemirror.net/), with syntax highlighting chosen by file
  name, search (Ctrl+F), and an Edit / Split / Preview view for Markdown.
- Character sets: the editor detects UTF-8 (with or without a BOM), UTF-16, Windows-1251, KOI8-R,
  CP866 and Windows-1252, and saves in the same encoding with the same line endings.
  Characters that don't exist in the file's encoding are never silently dropped: saving stops
  and offers UTF-8 instead. **⋯ → Reopen as** fixes a wrong guess.
- Saving: only when you press **Save** or Ctrl+S. Nothing is saved automatically, and closing
  the tab with unsaved changes asks first. Before each save it checks whether the file changed
  in Drive since it was opened (another device, another person), and if so asks instead of
  overwriting.
- Maps: GPX, KML and KMZ files open in a **Map** view (Map / Split / Edit). It shows the
  tracks, routes and places on OpenStreetMap, start and end markers, and stats: distance, time,
  moving time, speed, climb and elevation range. Below the map are **elevation and speed charts**,
  stacked and sharing one axis that switches between **distance and time**. Hovering a chart
  marks the spot on the map and reads out every value there. **Colour** (top right of the
  map) colours the track by elevation (blue by default) or speed (orange by default) in five
  bins. Other palettes are available: green, purple and grey (single hue), plus Viridis,
  Cividis (colour-blind safe), Magma and Heat. **⇄** reverses a palette, and each measure
  remembers its own palette. The lowest and highest values can be edited, and **Auto**
  resets them. The single-hue palettes pass the dataviz ordinal-ramp checks against OSM's land
  colour. The multi-hue ones have a light end that is faint on the map, so the dark casing
  under coloured tracks carries it. There are no rainbow palettes, because rainbows show
  bands that aren't in the data. Speed is averaged over 30 s
  windows, so GPS jitter doesn't show as spikes, and its automatic colour range spans the
  5th to 95th percentile. **Units** (end of the stats line) chooses distance (km, statute
  miles, nautical miles), speed (km/h, mph, knots) and elevation (metres, feet) separately. The
  choice is remembered and applies to the stats, charts, readouts, colour range, popups and scale
  bar. Leaflet's scale bar has no nautical miles, so it stays metric for NM. In Split view the map
  follows the text as you edit. KMZ (zipped KML, e.g. from Google My Maps) is view-only.
- Sharing: **⋯ → Copy share link** copies `…/plainsight-editor/?file=<id>`. The link has no
  account ID in it, and on a phone it opens the share sheet instead. When someone opens it:
  - A file shared in Drive as "Anyone with the link" opens **without signing in**, view-only
    (read with the API key), with **Sign in to edit**.
  - Otherwise they sign in. If Plainsight hasn't been given that file in their account yet
    (Google's `drive.file` rule), **Google's file picker** opens showing just that file, and
    one click grants Plainsight access to it.
  - If Plainsight already has the file, it opens directly.

  Who may open or edit is always decided by the file's sharing in Drive.
- Large files: up to 250 MB on a computer and 50 MB on a phone. The browser holds a file
  several times over (bytes, decoded text, the editor's copy), roughly 5-7x its size. Above
  20 MB a file opens view-only, and **Edit anyway** unlocks it (every save of it uploads the
  whole file). Saves over 5 MB use Drive's resumable
  upload (Drive documents simple uploads for up to 5 MB). Markdown preview is off for such files.

## How it works

There is no server. GitHub Pages hands out static files; everything else happens in the
browser:

```
 Drive "Open with"  ──redirect──►  plainsight-editor.github.io/plainsight-editor/?state={"ids":[…],"action":"open"}
                                      │  (static page, no backend)
                                      │ Google sign-in pop-up (Google Identity Services)
                                      ▼
                     access token (1 h, in this browser only)
                                      │
                                      ▼
                     www.googleapis.com/drive/v3  ◄── read / write the one file
```

- **Sign-in:** Google Identity Services' token model. The page gets a one-hour access token
  from a Google pop-up. There is no refresh token, no client secret and no backend to keep
  them. The token is cached in `localStorage` until shortly before it expires, so the next
  file opened that hour needs no new sign-in.
- **Scopes:** `drive.file` (only files opened or created with Plainsight, never the rest of
  Drive) and `drive.install` (puts Plainsight in Drive's Open with / New menus). Both are
  Google's *non-sensitive* scopes, so the app needs no Google verification.
- **Who can sign in:** the OAuth app stays in Google's *Testing* mode, so only the test
  users listed in the Google Cloud console can sign in at all.

## Security

The page handles private files and a Drive access token, and it is on the public internet,
so it is locked down even though there is nothing on the server to attack:

- **Own origin.** `plainsight-editor.github.io` belongs to a GitHub organisation that serves
  nothing else, so no other site shares its `localStorage` or its registration as the
  OAuth client's JavaScript origin. **Keep it that way:** every Pages site of this
  organisation's repos is served from that same origin, so don't publish Pages from any
  other repo here.
- **Content-Security-Policy** (a `<meta>` tag, since Pages can't send headers; see
  `app/build.mjs`):
  - Scripts may come only from this origin and Google's sign-in library, and no inline script runs.
  - Network requests may go only to the Drive API and Google sign-in. Even a bug can't send a file anywhere else.
  - `<style>` elements need the per-build nonce that CodeMirror uses. No plugins, no `<base>`, no form posts.
  - Images are allowed only from this origin, `data:` and OpenStreetMap's tile server, so remote images in a Markdown file don't load and can't be used as tracking pixels.
- **Trusted Types** are required: `innerHTML` and its relatives refuse plain strings. Our own
  UI is built with `textContent`; untrusted HTML goes through DOMPurify's policy. Two more policies
  exist only for the map:
  - `default` runs the HTML strings Leaflet writes itself (zoom buttons, attribution) through DOMPurify;
  - `plainsight-xml` lets `DOMParser` read GPX/KML as XML, which is inert and never part of the page.

  Script sinks stay blocked.
- **Markdown preview:** markdown-it with raw HTML off, then DOMPurify (no `style`, forms,
  SVG, iframes). `javascript:` links are dropped, relative links are disarmed, and web links open
  with `noopener noreferrer`. The end-to-end tests feed it script tags, `onerror` handlers and
  `javascript:` links.
- **Maps:** the only outside host besides Google is `tile.openstreetmap.org`, run by the
  OpenStreetMap Foundation. It gets the map tiles for the area on screen, so it learns roughly
  where you look and your IP address. The referrer is just the origin, and the file never
  leaves the browser. If OSM doesn't answer within 10 s, the track is drawn on a plain
  background with a Retry button. KML names are shown as text; descriptions (HTML) go through
  DOMPurify. KMZ unzipping is capped at 200 MB per KML. Leaflet, toGeoJSON and fflate are
  bundled, not loaded from a CDN.
- **Sharing:** the API key is public by design: it is in the page. It is restricted in the
  Cloud console to this site (plus `docs.google.com`, which the picker needs) and to the Drive and
  Picker APIs. Anonymous requests carry only the key and work only for public files. The
  picker's loader comes from `apis.google.com` (in `script-src`), is fetched only when needed
  through a Trusted Types policy that allows exactly that one URL (`plainsight-script`), and
  uses its own policy `gapi#gapi`. The picker iframe is the only new `frame-src`
  (`docs.google.com`).
- **Clickjacking:** Pages can't send `frame-ancestors`, so the stylesheet hides the page and
  the script reveals it only when it is the top window. Inside a frame it stays invisible
  even with scripts blocked.
- **Referrers:** the page uses `strict-origin`, and Drive calls send no referrer, so file IDs
  in the URL don't leak to other sites.
- **Supply chain:** dependencies are pinned in `package-lock.json` and installed with
  `--ignore-scripts`. GitHub Actions are pinned to commit SHAs. The deploy job alone has
  `pages: write`, and only after the tests pass.
- **What GitHub sees:** requests for the page, including the Drive file IDs in its URL.
  It never sees file contents or the Google token.

Known, accepted CSP reports. Each one is blocked, and nothing runs:
- Google's sign-in library tries to inject styles for its "Sign in with Google" button,
  which Plainsight doesn't use.
- When a KML description contains an inline event handler (`onerror=…`), Chrome reports it
  while DOMPurify's inert parser reads it, before DOMPurify strips it.
- Replacing a multi-line selection in a syntax-highlighted file can make Chrome's own editing
  code try an inline style. CodeMirror redraws from its own state.

## Setup (once)

### GitHub

1. The organisation `plainsight-editor` holds the repo `plainsight-editor` (the site is its
   project page, under `/plainsight-editor/`; every path in the page is relative).
2. Repo → Settings → Pages → Source: **GitHub Actions**.

### Google Cloud console (project "Plainsight")

The app is published (Audience: **In production**). It asks only for non-sensitive scopes, so
Google requires no verification. The Branding page links the home page
`https://plainsight-editor.github.io/plainsight-editor/` and the privacy policy
`https://plainsight-editor.github.io/plainsight-editor/privacy.html` (`app/src/privacy.html`,
a static page without scripts). Keep that page true when what the app does changes.

1. **APIs & Services → Library:** enable the **Google Drive API**.
2. **Google Auth Platform:**
   - **Branding:** app name `Plainsight`, a support email. Don't upload a logo: a logo makes Google
     require brand verification.
   - **Audience:** External, publishing status **Testing**. Test users = everyone allowed to use it.
   - **Data access:** add `https://www.googleapis.com/auth/drive.file` and
     `https://www.googleapis.com/auth/drive.install`.
3. **APIs & Services → Library:** enable the **Google Picker API** too (sharing).
   **Credentials → Create credentials → API key**, restricted:
   - Application restrictions → **Websites**: `https://plainsight-editor.github.io/*` and
     `https://docs.google.com/*` (the picker runs there and fails without it).
   - API restrictions: **Google Picker API** and **Google Drive API** only.

   Put the key in `app/plainsight.config.json` as `apiKey`. `projectNumber` is the
   project number, which the picker uses as its app ID; it's the first part of the client ID.
   Without a key, public links and the picker are off.
4. **Clients → Create client → Web application:** authorized JavaScript origin
   `https://plainsight-editor.github.io`, no redirect URIs. Put the client ID into
   `app/plainsight.config.json` (it is public by design).
5. **APIs & Services → Google Drive API → Drive UI integration:**

   | field | value |
   | --- | --- |
   | Application name | `Plainsight` |
   | Short description | `Plain-text editor` |
   | Application icons | `app/icons/png/plainsight-*.png` |
   | Open URL | `https://plainsight-editor.github.io/plainsight-editor/` |
   | Default MIME types | `text/plain`, `text/markdown`, `application/gpx+xml`, `application/vnd.google-earth.kml+xml`, `application/vnd.google-earth.kmz` |
   | Default file extensions | `txt`, `md`, `markdown`, `gpx`, `kml`, `kmz` |
   | Secondary MIME types | `text/x-markdown`, `text/csv`, `application/json`, `text/xml`, `text/html`, `text/css`, `text/javascript`, `application/x-yaml` |
   | Secondary file extensions | `log`, `csv`, `tsv`, `json`, `yaml`, `yml`, `toml`, `ini`, `conf`, `cfg`, `xml`, `html`, `css`, `js`, `ts`, `py`, `sh`, `srt`, `tex` |
   | Creating files | ticked, New URL `https://plainsight-editor.github.io/plainsight-editor/` |

6. Open <https://plainsight-editor.github.io/plainsight-editor/>, press **Connect Google Drive** once per Google
   account. That grants `drive.install`, and Plainsight then appears under Open with (it can
   take a few minutes, and icons up to 24 h).

## Development

```sh
cd app
npm ci --ignore-scripts
npm run build        # -> dist/
npm run test:unit    # encoding detection and round trips (Node's test runner)
npm run test:e2e     # the built page in Chromium, Google faked; OFFLINE=1 skips the real-GIS check
```

The end-to-end tests serve the build like GitHub Pages (no headers) and replace Google
inside the browser: a fake Google Identity Services script and an in-memory Drive API
(`app/test/e2e/harness.js`). The CSP is not bypassed, and a test fails on any CSP
violation it doesn't expect. One test loads Google's *real* sign-in library to catch
changes on Google's side that would clash with the CSP or Trusted Types.

Pushing to `main` runs the tests and deploys (`.github/workflows/pages.yml`).

## Layout

| path | what |
| --- | --- |
| `app/src/main.js` | the flow: Drive request → sign-in → open → edit → save; conflicts, errors |
| `app/src/encoding.js` | encoding detection, decoding, encoding back byte for byte |
| `app/src/auth.js` | Google Identity Services token client, token cache |
| `app/src/drive.js` | the Drive API calls (fetch, no Google client library), signed in or anonymous for public files |
| `app/src/picker.js` | Google's file picker, loaded on demand, to grant access to a shared file |
| `app/src/editor.js` | CodeMirror setup |
| `app/src/markdown.js` | sanitized Markdown preview (loaded only for Markdown files) |
| `app/src/safehtml.js` | DOMPurify setup shared by previews and map popups; the Trusted Types default policy |
| `app/src/geo.js` | track maths: distance, climb, time, elevation profile, formatting |
| `app/src/geoview.js` | map view: GPX/KML/KMZ parsing, Leaflet, OSM tiles and the fallback, stats, profile |
| `app/build.mjs` | esbuild bundle, CSP, third-party licence file |
| `app/icons/` | icon (SVG for the page, PNGs for Google's Drive settings) |
