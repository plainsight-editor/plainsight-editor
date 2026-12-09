// Side-effect module: install the Trusted Types default policy. geoview.js imports it before
// Leaflet, because Leaflet already writes an HTML string (a feature test) while loading.
import { installDefaultPolicy } from './safehtml.js';

installDefaultPolicy();
