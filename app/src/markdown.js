// Markdown preview. File contents are untrusted (a file someone shared with you can say
// anything), so: markdown-it with raw HTML off, then DOMPurify on its output, then a
// Trusted Types policy as the only way into innerHTML. The page's CSP blocks scripts,
// remote images and every other network destination on top of that.
// Loaded on demand: plain .txt files never download this code.

import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';

const md = new MarkdownIt({ html: false, linkify: true, typographer: false });

// Table alignment comes out as style="text-align:…", which the CSP (rightly) refuses;
// turn it into a class instead.
md.core.ruler.push('align_class', (state) => {
  for (const token of state.tokens) {
    if (token.type !== 'th_open' && token.type !== 'td_open') continue;
    const style = token.attrGet('style');
    if (!style) continue;
    token.attrs = token.attrs.filter(([name]) => name !== 'style');
    const m = /text-align:\s*(left|right|center)/.exec(style);
    if (m) token.attrJoin('class', `align-${m[1]}`);
  }
});

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    const href = node.getAttribute('href') || '';
    // Absolute web and mail links open in a new tab; relative links would point into
    // Plainsight itself, so they stay plain text-like anchors.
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

const SANITIZE = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'svg', 'math'],
  FORBID_ATTR: ['style'],
  RETURN_TRUSTED_TYPE: true,
};

export function renderInto(element, text) {
  element.innerHTML = DOMPurify.sanitize(md.render(text), SANITIZE);
}
