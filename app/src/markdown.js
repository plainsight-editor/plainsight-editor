// Markdown preview. File contents are untrusted (a file someone shared with you can say
// anything), so: markdown-it with raw HTML off, then DOMPurify on its output (safehtml.js),
// then a Trusted Types policy as the only way into innerHTML. The page's CSP blocks scripts,
// remote images and every other network destination on top of that.
// Loaded on demand: plain .txt files never download this code.

import MarkdownIt from 'markdown-it';
import { sanitizeRich } from './safehtml.js';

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

export function renderInto(element, text) {
  element.innerHTML = sanitizeRich(md.render(text));
}
