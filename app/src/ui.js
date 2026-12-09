// Small DOM helpers. Everything is built with createElement/textContent: no innerHTML
// anywhere except the sanitized Markdown preview (Trusted Types enforce that).

export const $ = (selector) => document.querySelector(selector);

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat()) if (child != null && child !== false) node.append(child);
  return node;
}

/** Show exactly one of the page sections. */
export function showPage(id) {
  for (const page of document.querySelectorAll('[data-page]')) page.hidden = page.id !== id;
  // The header (file name, status, tools) only means something while a file is open.
  document.body.classList.toggle('editing', id === 'workspace');
}

/** Full-page message (loading, errors, sign-in gate) with optional buttons. */
export function message(title, text, actions = []) {
  const box = $('#message');
  box.replaceChildren(
    el('h1', { text: title }),
    ...(Array.isArray(text) ? text : [text]).filter(Boolean).map((t) => (typeof t === 'string' ? el('p', { text: t }) : t)),
    actions.length ? el('div', { class: 'actions' }, actions.map(button)) : null,
  );
  showPage('message');
  box.querySelector('button.primary')?.focus();
}

export function button({ label, run, primary = false, href }) {
  if (href) return el('a', { class: `btn${primary ? ' primary' : ''}`, href, target: '_blank', rel: 'noopener noreferrer', text: label });
  return el('button', { type: 'button', class: primary ? 'primary' : null, text: label, onclick: run });
}

const banners = new Map();

/** Persistent notice above the editor, keyed so it can be replaced or cleared. */
export function setBanner(key, { kind = 'info', text, actions = [], dismissible = true }) {
  const node = el('div', { class: `banner ${kind}`, role: kind === 'error' ? 'alert' : 'status' },
    el('span', { text }),
    actions.length ? el('span', { class: 'actions' }, actions.map(button)) : null,
    dismissible ? el('button', { type: 'button', class: 'close', 'aria-label': 'Dismiss', text: '×', onclick: () => clearBanner(key) }) : null);
  banners.get(key)?.remove();
  banners.set(key, node);
  $('#banners').append(node);
}

export function clearBanner(key) {
  banners.get(key)?.remove();
  banners.delete(key);
}

/**
 * Modal question. Resolves to the clicked button's value, the input's text for the
 * primary button when `input` is given, or null when dismissed.
 */
export function ask({ title, text, input, buttons }) {
  const dialog = $('#dialog');
  return new Promise((resolve) => {
    const field = input != null ? el('input', { type: 'text', value: input, spellcheck: 'false', 'aria-label': title }) : null;
    const finish = (value) => {
      dialog.close();
      resolve(value);
    };
    const row = el('div', { class: 'actions' }, buttons.map((b) => el('button', {
      type: 'button',
      class: b.primary ? 'primary' : null,
      text: b.label,
      onclick: () => finish(field && b.primary ? field.value.trim() || null : b.value),
    })));
    field?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(field.value.trim() || null);
      }
    });
    dialog.replaceChildren(el('h2', { text: title }), text ? el('p', { text }) : null, field, row);
    dialog.oncancel = (e) => {
      e.preventDefault();
      finish(null);
    };
    dialog.showModal();
    if (field) {
      field.focus();
      const dot = field.value.lastIndexOf('.');
      field.setSelectionRange(0, dot > 0 ? dot : field.value.length);
    } else {
      dialog.querySelector('button.primary')?.focus();
    }
  });
}

export function setStatus(kind, text) {
  const node = $('#status');
  node.dataset.kind = kind;
  node.textContent = text;
}
