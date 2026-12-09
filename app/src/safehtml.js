// The one place HTML from outside gets cleaned: Markdown previews, KML descriptions, and
// (through the Trusted Types default policy) the HTML strings Leaflet writes itself.

import DOMPurify from 'dompurify';

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    const href = node.getAttribute('href') || '';
    // Web and mail links open in a new tab; anything else (relative links would point into
    // Plainsight itself) loses its href.
    if (/^(https?:|mailto:)/i.test(href)) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    } else if (!href.startsWith('#')) {
      node.removeAttribute('href');
    }
  }
  if (node.tagName === 'IMG') {
    node.setAttribute('loading', 'lazy');
    node.setAttribute('referrerpolicy', 'no-referrer');
  }
});

const RICH = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'svg', 'math'],
  FORBID_ATTR: ['style'],
};

/** Clean untrusted HTML into a TrustedHTML value for innerHTML. */
export const sanitizeRich = (html) => DOMPurify.sanitize(html, { ...RICH, RETURN_TRUSTED_TYPE: true });

let defaultInstalled = false;

/**
 * Trusted Types "default" policy, for third-party code (Leaflet) that assigns HTML strings to
 * innerHTML. Without it those assignments throw under the page's CSP; with it they are
 * cleaned by DOMPurify first. Script and script-URL sinks stay blocked.
 */
export function installDefaultPolicy() {
  if (defaultInstalled || !window.trustedTypes?.createPolicy) return;
  defaultInstalled = true;
  window.trustedTypes.createPolicy('default', {
    createHTML: (html) => DOMPurify.sanitize(html, { FORBID_TAGS: ['style'], FORBID_ATTR: ['style'] }),
  });
}
