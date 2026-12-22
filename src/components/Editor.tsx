import { useEffect, useImperativeHandle, useMemo, useRef, type Ref, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { Annotation, Compartment, EditorState, Transaction } from '@codemirror/state';
import { EditorView, drawSelection, dropCursor, keymap, panels, placeholder } from '@codemirror/view';
import { defaultKeymap, history, historyField, historyKeymap, indentWithTab, redo, undo } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import {
  codeBlockLines,
  completionSources,
  editorTheme,
  markdownHighlight,
  pasteAndDrop,
  proseBrackets,
  type HostRef,
} from '../lib/editorExtensions';
import { indentListItem, insertLink, moveTableCell, setHeading, toggleTask, toggleWrap } from '../lib/editorCommands';
import { livePreview } from '../lib/livePreview';
import { isMac } from '../lib/utils';

export interface EditorHandle {
  view: () => EditorView | null;
  undo: () => void;
  redo: () => void;
  /** Opens the find panel, or goes to it when it's open. */
  find: () => void;
  /**
   * Shows `text` in place of what's there, the cursor staying where it was in the text around it.
   * Another device's version (or that merged with the edits here) is neither an edit to save nor a step
   * to undo; `asEdit` (an upload finishing) is both.
   */
  replaceAll: (text: string, asEdit?: boolean) => void;
}

/** Marks a change that came from elsewhere (see replaceAll): not typed here, so not reported as an edit. */
const fromElsewhere = Annotation.define<boolean>();

/**
 * A note's undo history and cursor while it's shown in Read, by editor key: coming back to edit it can
 * still undo, from where it was. Only while
 * the text is as it was, for the last few notes, and only in memory.
 */
const keptStates = new Map<string, unknown>();
const KEPT_STATES = 5;

/**
 * CodeMirror's standard keys, less Ctrl Alt \ (indent selection) away from a Mac: Windows reports
 * AltGr as Ctrl Alt, and AltGr types \ on German, French, Nordic and many other keyboards, which
 * the binding would swallow (LaTeX would be unwritable there). Tab still indents.
 */
const EDITOR_DEFAULT_KEYMAP = isMac() ? defaultKeymap : defaultKeymap.filter((b) => b.key !== 'Mod-Alt-\\');

const strike = (v: EditorView) => (toggleWrap(v, '~~'), true);

/**
 * Strikethrough has a second key away from a Mac: Ctrl Shift X is often taken before the browser sees
 * it (AMD Radeon Software holds it system-wide, Microsoft Edge has it for Web select, as do Opera and
 * some extensions), and then it does nothing. Alt Shift 5 is Google Docs' key for it there. Not on a
 * Mac, where Option Shift 5 types a character (and ⌘ Shift X is free).
 */
const STRIKE_KEYS = [{ key: 'Mod-Shift-x', run: strike }, ...(isMac() ? [] : [{ key: 'Alt-Shift-5', run: strike }])];

/** CodeMirror's find panel, in the app's words. */
const FIND_PHRASES = EditorState.phrases.of({
  Find: 'Find in note',
  Replace: 'Replace with',
  next: 'Next',
  previous: 'Previous',
  all: 'Select all',
  'match case': 'Match case',
  regexp: 'Regex',
  'by word': 'Whole words',
  replace: 'Replace',
  'replace all': 'Replace all',
  close: 'Close find',
});

const contentAttrs = (spellcheck: boolean) =>
  EditorView.contentAttributes.of({ spellcheck: String(spellcheck), autocorrect: 'on', autocapitalize: 'sentences', 'aria-label': 'Note text' });

/** The smallest single change turning `current` into `next`: what differs between their common start and end. */
function changeBetween(current: string, next: string): { from: number; to: number; insert: string } | null {
  if (current === next) return null;
  let start = 0;
  const max = Math.min(current.length, next.length);
  while (start < max && current.charCodeAt(start) === next.charCodeAt(start)) start++;
  let endA = current.length;
  let endB = next.length;
  while (endA > start && endB > start && current.charCodeAt(endA - 1) === next.charCodeAt(endB - 1)) {
    endA--;
    endB--;
  }
  return { from: start, to: endA, insert: next.slice(start, endB) };
}

interface Props {
  docKey: string;
  value: string;
  onChange: (value: string) => void;
  host: HostRef;
  spellcheck: boolean;
  livePreview: boolean;
  autoFocus?: boolean;
  /** Where the find bar shows: an element of the page outside what scrolls, so it stays in view. */
  findSlot?: RefObject<HTMLElement | null>;
  /** The selected text (all ranges, joined), each time it changes; '' with nothing selected. */
  onSelectionText?: (text: string) => void;
}

// React 19: `ref` is an ordinary prop.
export function Editor({ ref, ...props }: Props & { ref?: Ref<EditorHandle> }) {
  const parentRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  // The text last reported as typed here: coming back as `value`, it needs no comparing with the editor's.
  const emitted = useRef<string | null>(null);
  // Asked while rendering, not in the effect below: by then another letter may have been typed, and this
  // text, one letter behind, would be put back over it.
  const typedHere = props.value === emitted.current;
  const onSelectionRef = useRef(props.onSelectionText);
  onSelectionRef.current = props.onSelectionText;
  const richComp = useMemo(() => new Compartment(), []);
  const attrsComp = useMemo(() => new Compartment(), []);
  const rich = (lp: boolean) => (lp ? livePreview(props.host) : []);

  useEffect(() => {
    const extensions = [
      history(),
      drawSelection(),
      dropCursor(),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      proseBrackets,
      highlightSelectionMatches(),
      search({ top: true }),
      FIND_PHRASES,
      panels({ topContainer: props.findSlot?.current ?? undefined }),
      EditorView.lineWrapping,
      // Its own "address pasted over words makes a link" is off: pasteAndDrop does that, by Lumen's rules.
      markdown({ base: markdownLanguage, codeLanguages: languages, addKeymap: true, pasteURLAsLink: false }),
      syntaxHighlighting(markdownHighlight),
      editorTheme,
      codeBlockLines,
      // The formatting toolbar floats over the bottom of the note: the line being written stays above it. A
      // phone's sits below the note, which has no room to spare with the keyboard up.
      EditorView.scrollMargins.of(() => ({ bottom: window.matchMedia?.('(max-width: 759px)').matches ? 24 : 88 })),
      placeholder('Start writing, or press / for headings, tasks, diagrams and drawings'),
      autocompletion({ override: completionSources(props.host), icons: false, defaultKeymap: true }),
      pasteAndDrop(props.host),
      keymap.of([
        { key: 'Mod-b', run: (v) => (toggleWrap(v, '**'), true) },
        { key: 'Mod-i', run: (v) => (toggleWrap(v, '*'), true) },
        ...STRIKE_KEYS,
        { key: 'Mod-Shift-h', run: (v) => (toggleWrap(v, '=='), true) },
        { key: 'Mod-`', run: (v) => (toggleWrap(v, '`', '`', 'code'), true) },
        { key: 'Mod-Shift-k', run: (v) => (insertLink(v), true) },
        // Ahead of the default Mod-Enter (a blank line below).
        { key: 'Mod-Enter', run: toggleTask },
        // Ctrl/⌘ Alt 1–6 for headings and 0 for plain text, as in Google Docs (Chrome keeps Ctrl 1–8 for tabs).
        ...[0, 1, 2, 3, 4, 5, 6].map((level) => ({ key: `Mod-Alt-${level}`, run: (v: EditorView) => (setHeading(v, level), true) })),
        ...closeBracketsKeymap,
        ...completionKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...EDITOR_DEFAULT_KEYMAP,
        // In a table, from cell to cell (Tab in the last one adds a row); anywhere else, they indent.
        { key: 'Tab', run: (v) => moveTableCell(v, 1) },
        { key: 'Shift-Tab', run: (v) => moveTableCell(v, -1) },
        // On a list item, in under the item above (as far as its text starts) or back out.
        { key: 'Tab', run: (v) => indentListItem(v, 1) },
        { key: 'Shift-Tab', run: (v) => indentListItem(v, -1) },
        indentWithTab,
      ]),
      richComp.of(rich(props.livePreview)),
      attrsComp.of(contentAttrs(props.spellcheck)),
      EditorView.updateListener.of((u) => {
        if (u.docChanged && !u.transactions.some((tr) => tr.annotation(fromElsewhere))) {
          const text = u.state.doc.toString();
          emitted.current = text;
          onChangeRef.current(text);
        }
        if ((u.selectionSet || u.docChanged) && onSelectionRef.current) {
          const ranges = u.state.selection.ranges.filter((r) => !r.empty);
          onSelectionRef.current(ranges.map((r) => u.state.sliceDoc(r.from, r.to)).join('\n'));
        }
      }),
    ];
    // Back to editing with the text as it was left: its undo history and cursor come back too.
    const kept = keptStates.get(props.docKey) as { doc?: unknown } | undefined;
    keptStates.delete(props.docKey);
    let state: EditorState | null = null;
    if (kept && kept.doc === props.value.replace(/\r\n?/g, '\n')) {
      try {
        state = EditorState.fromJSON(kept, { extensions }, { history: historyField });
      } catch {
        /* a fresh start, as if it hadn't been kept */
      }
    }
    const view = new EditorView({ parent: parentRef.current!, state: state ?? EditorState.create({ doc: props.value, extensions }) });
    madeOne = true;
    viewRef.current = view;
    if (props.autoFocus) {
      requestAnimationFrame(() => {
        view.focus();
        view.dispatch({ selection: { anchor: view.state.doc.length } });
      });
    }
    return () => {
      // Nothing is selected in an editor that's gone.
      onSelectionRef.current?.('');
      keptStates.delete(props.docKey);
      keptStates.set(props.docKey, view.state.toJSON({ history: historyField }));
      while (keptStates.size > KEPT_STATES) keptStates.delete(keptStates.keys().next().value!);
      view.destroy();
      viewRef.current = null;
    };
    // The editor is recreated per note; later prop changes are applied below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.docKey]);

  // A phone's keyboard coming up shrinks what's visible: the line being written is brought back into view.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    let raf = 0;
    let height = vv.height;
    const onResize = () => {
      const shrank = vv.height < height - 1;
      height = vv.height;
      const view = viewRef.current;
      if (!shrank || !view?.hasFocus) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: 'nearest', yMargin: 24 }) }));
    };
    vv.addEventListener('resize', onResize);
    return () => {
      cancelAnimationFrame(raf);
      vv.removeEventListener('resize', onResize);
    };
  }, []);

  // A text set before the editor was ready to take it (see replaceContent in NoteView).
  useEffect(() => {
    const view = viewRef.current;
    // What was just typed here, handed back: nothing to compare (on a long note, that's every keystroke).
    if (!view || typedHere) return;
    // The editor keeps "\n" line breaks: a note written with Windows ones ("\r\n") isn't a change.
    const change = changeBetween(view.state.doc.toString(), props.value.replace(/\r\n?/g, '\n'));
    if (change) view.dispatch({ changes: change });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.value]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: richComp.reconfigure(rich(props.livePreview)) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.livePreview, richComp]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: attrsComp.reconfigure(contentAttrs(props.spellcheck)) });
  }, [props.spellcheck, attrsComp]);

  useImperativeHandle(
    ref,
    () => ({
      view: () => viewRef.current,
      undo: () => {
        const v = viewRef.current;
        if (v) undo(v);
      },
      redo: () => {
        const v = viewRef.current;
        if (v) redo(v);
      },
      find: () => {
        const v = viewRef.current;
        if (v) openSearchPanel(v);
      },
      replaceAll: (text, asEdit = false) => {
        const v = viewRef.current;
        const change = v && changeBetween(v.state.doc.toString(), text.replace(/\r\n?/g, '\n'));
        if (!v || !change) return;
        v.dispatch({ changes: change, annotations: asEdit ? [] : [fromElsewhere.of(true), Transaction.addToHistory.of(false)] });
      },
    }),
    [],
  );

  return <div className="editor-host" ref={parentRef} />;
}

let madeOne = false;
const WARM_KEY = '\u0000warm';
/** Some of everything drawn in place, so that code has run once too. */
const WARM_TEXT = '# Lumen\n\nSome **bold**, *italic*, a [link](https://example.com) and `code`, [[a note]] and a #tag.\n\n## More\n\n- [ ] a task\n- [x] done\n1. one\n> a quote\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nconst x = 1;\n```\n';
/** Answers every question an editor asks its note with nothing. */
const NO_HOST = { current: new Proxy({}, { get: (_, k) => (k === 'noteTitles' || k === 'templates' ? () => [] : () => null) }) } as unknown as HostRef;

/**
 * The first editor in a page costs about twice what later ones do (its styles go in, its code runs for
 * the first time): some 150 ms more on a phone. One made unseen while the browser is idle spares the
 * first note opened that.
 */
export function warmEditor() {
  if (madeOne || typeof document === 'undefined') return;
  madeOne = true;
  const el = document.createElement('div');
  el.setAttribute('aria-hidden', 'true');
  el.style.cssText = 'position:fixed;left:-10000px;top:0;width:640px;height:400px;visibility:hidden';
  document.body.append(el);
  const root = createRoot(el);
  try {
    flushSync(() => root.render(<Editor docKey={WARM_KEY} value={WARM_TEXT} onChange={() => {}} host={NO_HOST} spellcheck={false} livePreview />));
  } finally {
    // After a frame, so its first layout and measuring are part of the warming.
    requestAnimationFrame(() => {
      root.unmount();
      el.remove();
      keptStates.delete(WARM_KEY);
    });
  }
}
