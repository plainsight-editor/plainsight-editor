// The CodeMirror 6 editor: one view, reconfigured through compartments when a file is
// loaded (language, read-only, line wrapping, prose vs code input hints).

import { EditorState, Compartment } from '@codemirror/state';
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  drawSelection, dropCursor, highlightSpecialChars, rectangularSelection, crosshairCursor,
} from '@codemirror/view';
import { history, historyKeymap, defaultKeymap, indentWithTab } from '@codemirror/commands';
import {
  syntaxHighlighting, defaultHighlightStyle, bracketMatching, indentOnInput, LanguageDescription,
} from '@codemirror/language';
import { search, searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { languages } from '@codemirror/language-data';
import { oneDarkHighlightStyle } from '@codemirror/theme-one-dark';
import { STYLE_NONCE } from './config.js';

const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--fg)', backgroundColor: 'var(--bg)' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.55' },
  '.cm-content': { caretColor: 'var(--fg)', padding: '8px 0 40vh' },
  '.cm-gutters': { backgroundColor: 'var(--bg-soft)', color: 'var(--muted)', border: 'none' },
  '.cm-activeLine': { backgroundColor: 'var(--line)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--line)', color: 'var(--fg)' },
  '&.cm-focused .cm-cursor': { borderLeftColor: 'var(--fg)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: 'var(--sel)' },
  '.cm-content ::selection': { backgroundColor: 'var(--sel)' },
  '.cm-searchMatch': { backgroundColor: 'var(--match)', outline: '1px solid var(--accent)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--match)' },
  '.cm-panels': { backgroundColor: 'var(--bg-soft)', color: 'var(--fg)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border)' },
  '.cm-panel input, .cm-panel button': { font: 'inherit', fontSize: '14px' },
  '.cm-textfield': { backgroundColor: 'var(--bg)', color: 'var(--fg)', border: '1px solid var(--border)', borderRadius: '6px' },
  '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--bg)', color: 'var(--fg)', border: '1px solid var(--border)', borderRadius: '6px' },
});

const PROSE = { spellcheck: 'true', autocorrect: 'on', autocapitalize: 'sentences' };
const CODE = { spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' };

export function createEditor(parent, { onChange, onSave }) {
  const language = new Compartment();
  const wrapping = new Compartment();
  const readOnly = new Compartment();
  const highlight = new Compartment();
  const inputHints = new Compartment();
  const dark = window.matchMedia('(prefers-color-scheme: dark)');
  const highlightStyle = () => syntaxHighlighting(dark.matches ? oneDarkHighlightStyle : defaultHighlightStyle, { fallback: true });

  const extensions = () => [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    bracketMatching(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true }),
    keymap.of([
      { key: 'Mod-s', preventDefault: true, run: () => { onSave(); return true; } },
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      indentWithTab,
    ]),
    EditorView.cspNonce.of(STYLE_NONCE),
    theme,
    highlight.of(highlightStyle()),
    language.of([]),
    wrapping.of(EditorView.lineWrapping),
    readOnly.of([]),
    inputHints.of(EditorView.contentAttributes.of(PROSE)),
    EditorView.contentAttributes.of({ 'aria-label': 'File contents' }),
    EditorView.updateListener.of((u) => { if (u.docChanged) onChange(u); }),
  ];

  const view = new EditorView({ parent, state: EditorState.create({ doc: '', extensions: extensions() }) });
  dark.addEventListener('change', () => view.dispatch({ effects: highlight.reconfigure(highlightStyle()) }));
  let languageRequest = 0;

  return {
    view,
    text: () => view.state.doc.toString(),
    focus: () => view.focus(),

    /** Load a new document; resets undo history. */
    load(text, { readOnly: ro = false, wrap = true } = {}) {
      view.setState(EditorState.create({ doc: text, extensions: extensions() }));
      view.dispatch({
        effects: [
          readOnly.reconfigure(ro ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
          wrapping.reconfigure(wrap ? EditorView.lineWrapping : []),
        ],
      });
    },

    setReadOnly(ro) {
      view.dispatch({ effects: readOnly.reconfigure(ro ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []) });
    },

    setWrap(wrap) {
      view.dispatch({ effects: wrapping.reconfigure(wrap ? EditorView.lineWrapping : []) });
    },

    /** Syntax highlighting from the file name; returns the language name or null. */
    async setLanguage(filename) {
      const request = ++languageRequest;
      // GPX and KML are XML, but CodeMirror's language list doesn't know their extensions.
      const desc = LanguageDescription.matchFilename(languages, filename || '')
        || (/\.(gpx|kml)$/i.test(filename || '') ? LanguageDescription.matchLanguageName(languages, 'xml') : null);
      const prose = !desc || desc.name === 'Markdown';
      view.dispatch({ effects: [language.reconfigure([]), inputHints.reconfigure(EditorView.contentAttributes.of(prose ? PROSE : CODE))] });
      if (!desc) return null;
      try {
        const support = await desc.load();
        if (request === languageRequest) view.dispatch({ effects: language.reconfigure(support) });
      } catch {
        // Highlighting is a nicety; editing works without it.
      }
      return desc.name;
    },
  };
}
