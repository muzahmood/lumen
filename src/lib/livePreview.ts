/** Live preview: the text stays Markdown; markup hides off the cursor's lines, rich pieces render in place. */
import { EditorState, StateEffect, StateField, type Extension, type Range, type Transaction } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
  showTooltip,
  type DecorationSet,
  type Tooltip,
  type ViewUpdate,
} from '@codemirror/view';
import { completionStatus } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode, SyntaxNodeRef } from '@lezer/common';
import { linesOutsideCode } from '../../shared/noteText';
import { decryptingAssets, hydrateAssets, setAssetSrc } from './assets';
import type { HostRef } from './editorExtensions';
import { openRemoteImage, remoteImagesNow } from './imagePolicy';
import { CALLOUT_KIND, calloutIcon, codeToCopy, fenceCodes, fillMath, renderMarkdown, type RenderEnv } from './markdown';
import { cellCaret, findTables, tableCells, type TableBlock } from './mdTables';
import { toast } from './store';
import { tickTaskLine } from './tasks';
import { todayIso } from './utils';
import { isRemoteUrl, showsAsPicture } from './htmlSafety';
import { findMathBlocks, scanInlineMath, type MathBlock } from './mathSyntax';
import { knownDiagramHeight, OFFLINE_DIAGRAM_MESSAGE, rememberDiagramHeight, renderMermaid } from './mermaid';
import { isChunkError } from './recovery';

/* ------------------------------------------------------------ helpers --- */

// An unfocused editor still has a selection (at the start), so Markdown is revealed only while focused.
const setFocus = StateEffect.define<boolean>();
const focusField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setFocus)) value = e.value;
    return value;
  },
});
const focusTracker = EditorView.focusChangeEffect.of((_state, focusing) => setFocus.of(focusing));
const focusChanged = (trs: readonly Transaction[]) => trs.some((t) => t.effects.some((e) => e.is(setFocus)));
const hasFocus = (state: EditorState) => state.field(focusField, false) ?? false;

// Whether the selection last moved by pointer: a click beside a rendered thing only places the cursor
// (clicking at the end of a line ending in a formula mustn't open it), unlike arriving by keyboard.
const pointerSelect = StateField.define<boolean>({
  create: () => false,
  update: (value, tr) => (tr.selection ? tr.isUserEvent('select.pointer') : value),
});

/** Whether the selection reveals the source of [from, to]: touching it from the keyboard, inside it from a click. */
function reveals(state: EditorState, from: number, to: number) {
  if (!hasFocus(state)) return false;
  const pointer = state.field(pointerSelect, false) ?? false;
  return state.selection.ranges.some((r) => (pointer ? r.from < to && r.to > from : r.from <= to && r.to >= from));
}

/** A press on a scrollbar inside `root` (a wide formula's), which should scroll, not open anything. */
function onScrollbar(root: HTMLElement, e: MouseEvent) {
  for (let el = e.target as HTMLElement | null; el; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight) {
      const r = el.getBoundingClientRect();
      if (e.clientY > r.top + el.clientTop + el.clientHeight || e.clientX > r.left + el.clientLeft + el.clientWidth) return true;
    }
    if (el === root) break;
  }
  return false;
}

// One click does `single` (or nothing), two quickly do `double`, on any device. These widgets ignore the
// editor's handling (ignoreEvent), so neither moves the cursor; scrollbar and button presses are left alone.
function onClicks(el: HTMLElement, double: (e: MouseEvent) => void, single?: (e: MouseEvent) => void) {
  let timer = 0;
  let last = 0;
  el.addEventListener('mousedown', (e) => {
    if (onScrollbar(el, e) || (e.target as Element).closest('button')) return;
    // No caret or text selection inside the rendering; the editor's selection stays put.
    e.preventDefault();
  });
  el.addEventListener('click', (e) => {
    if (onScrollbar(el, e) || (e.target as Element).closest('button')) return;
    e.preventDefault();
    const now = Date.now();
    if (now - last < 350) {
      last = 0;
      window.clearTimeout(timer);
      double(e);
      return;
    }
    last = now;
    // Wait to see whether a second click follows, so a double-click never also does the single action.
    if (single) timer = window.setTimeout(() => single(e), 300);
  });
}

/** Opens the source of a rendered thing: puts the cursor at `pos`, as if moved there with the keyboard. */
function openSource(view: EditorView, pos: number) {
  view.dispatch({ selection: { anchor: Math.min(view.state.doc.length, pos) }, scrollIntoView: true, userEvent: 'select' });
  view.focus();
}

function activeLines(state: EditorState): Set<number> {
  const set = new Set<number>();
  if (!hasFocus(state)) return set;
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    const b = state.doc.lineAt(r.to).number;
    for (let n = a; n <= b && n - a < 5000; n++) set.add(n);
  }
  return set;
}

function touches(state: EditorState, from: number, to: number) {
  return hasFocus(state) && state.selection.ranges.some((r) => r.from <= to && r.to >= from);
}

const hide = Decoration.replace({});

/* ------------------------------------------------------------ widgets --- */

class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  // Where it is isn't part of it (that's read when it's clicked), so typing above a task list doesn't
  // draw every box in view again.
  eq(o: CheckboxWidget) {
    return o.checked === this.checked;
  }
  toDOM(view: EditorView) {
    const box = document.createElement('span');
    box.className = `cm-lp-task${this.checked ? ' is-done' : ''}`;
    box.setAttribute('role', 'checkbox');
    box.setAttribute('aria-checked', String(this.checked));
    box.setAttribute('aria-label', this.checked ? 'Mark task not done' : 'Mark task done');
    box.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      // The box stands in for "[ ]" (and the space after it): it starts where the marker does.
      const from = view.posAtDOM(box);
      if (!/^\[[ xX]\]$/.test(view.state.sliceDoc(from, from + 3))) return;
      // Dated, and a repeating task's next one added above it (see tickTaskLine).
      const line = view.state.doc.lineAt(from);
      const { line: text, next } = tickTaskLine(line.text, !this.checked, todayIso());
      if (text === line.text && next === null) {
        view.dispatch({ changes: { from, to: from + 3, insert: this.checked ? '[ ]' : '[x]' } });
        return;
      }
      view.dispatch({ changes: { from: line.from, to: line.to, insert: next === null ? text : `${next}\n${text}` }, userEvent: 'input.toggle' });
    });
    return box;
  }
  ignoreEvent() {
    return true;
  }
}

/** Where a list item's text starts, from its marker's left edge, and so how far each level moves in (em; .cm-lp-marker). */
const LIST_EDGE = 1.55;

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-lp-bullet';
    s.setAttribute('aria-hidden', 'true');
    return s;
  }
}

/** A callout's icon, and its kind as the title when it has none of its own, in place of "[!tip]". */
class CalloutWidget extends WidgetType {
  constructor(
    readonly kind: string,
    readonly label: string,
  ) {
    super();
  }
  eq(o: CalloutWidget) {
    return o.kind === this.kind && o.label === this.label;
  }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-lp-callout-title';
    s.innerHTML = calloutIcon(this.kind);
    s.append(this.label);
    return s;
  }
}

class RuleWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-lp-hr';
    return s;
  }
}

/** A code block's language and Copy button, in place of its opening fence. */
class CodeLangWidget extends WidgetType {
  constructor(readonly lang: string) {
    super();
  }
  eq(o: CodeLangWidget) {
    return o.lang === this.lang;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('span');
    const label = document.createElement('span');
    label.className = 'cm-lp-code-lang';
    label.textContent = this.lang;
    const tools = document.createElement('span');
    tools.className = 'cm-lp-code-tools';
    // Each acts when pressed, on the block as it is then; the buttons stay put while the code changes.
    const button = (text: string, cls: string, name: string, run: (at: number) => void) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.textContent = text;
      b.setAttribute('aria-label', name);
      b.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        run(view.posAtDOM(wrap));
      });
      tools.appendChild(b);
    };
    button('Copy', 'cm-lp-code-copy', 'Copy code', (at) => {
      const code = fenceCodes(view.state.doc.toString()).get(view.state.doc.lineAt(at).number - 1);
      if (code === undefined) return;
      const copied = navigator.clipboard?.writeText(codeToCopy(code));
      if (!copied) return void toast('Couldn’t copy to the clipboard', { kind: 'error' });
      copied.then(
        () => toast('Code copied'),
        () => toast('Couldn’t copy to the clipboard', { kind: 'error' }),
      );
    });
    wrap.append(label, tools);
    return wrap;
  }
  // A click on the label places the cursor on its line, which brings the fence back; the buttons just act.
  ignoreEvent(e: Event) {
    return e.target instanceof Element && !!e.target.closest('button');
  }
}

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly width: string | null,
    readonly host: HostRef,
  ) {
    super();
  }
  eq(o: ImageWidget) {
    return o.src === this.src && o.alt === this.alt && o.width === this.width;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('span');
    wrap.className = 'cm-lp-image';
    // An image from another website, with Settings → Security set to ask first: a button that opens it.
    if (remoteImagesNow() === 'ask' && isRemoteUrl(this.src)) {
      const ask = document.createElement('button');
      ask.type = 'button';
      ask.className = 'cm-lp-remote';
      ask.textContent = `${this.alt ? `${this.alt}: image` : 'Image'} from ${new URL(this.src, location.href).host}. Click to open`;
      ask.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openRemoteImage(this.src);
      });
      wrap.appendChild(ask);
      return wrap;
    }
    this.fill(view, wrap);
    return wrap;
  }

  private fill(view: EditorView, wrap: HTMLElement) {
    const img = document.createElement('img');
    img.alt = this.alt;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    if (this.width) img.style.width = `${this.width}px`;
    img.onload = () => view.requestMeasure();
    const broken = (message: string) => {
      wrap.classList.add('is-broken');
      wrap.textContent = `${message}: ${this.alt || this.src}`;
      view.requestMeasure();
    };
    img.onerror = () => broken('Image not found');
    // Straight from its address, or (in an encrypted library) decrypted first.
    setAssetSrc(img, this.host.current.assetUrl(this.src), broken);
    wrap.appendChild(img);
    const drawing = /^\/api\/drawings\/([A-Za-z0-9_-]+)\.svg/.exec(this.src);
    if (drawing) {
      wrap.classList.add('is-drawing');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cm-lp-chip';
      btn.textContent = 'Edit drawing';
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.host.current.editDrawing(drawing[1]);
      });
      wrap.appendChild(btn);
    }
    // As in reading view: click enlarges; double-click edits (a drawing in its editor, an image as Markdown).
    wrap.title = drawing ? 'Click to enlarge, double-click to edit' : 'Click to enlarge, double-click to edit its Markdown';
    onClicks(
      wrap,
      () => (drawing ? this.host.current.editDrawing(drawing[1]) : openSource(view, view.posAtDOM(wrap) + 2)),
      () => {
        if (!wrap.classList.contains('is-broken') && img.getAttribute('src')) this.host.current.viewImage(img.currentSrc || img.src, this.alt);
      },
    );
  }
  get estimatedHeight() {
    return 240;
  }
  ignoreEvent() {
    return true;
  }
}

/** The code each diagram's element is drawing: a drawing finished after newer code was typed is dropped. */
const drawingCode = new WeakMap<HTMLElement, string>();

class MermaidWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly host: HostRef,
    /** Drawn under its code while that's being edited, rather than in its place. */
    readonly preview = false,
  ) {
    super();
  }
  // Not where it is: a line added above a diagram doesn't draw it again (nor rerun one that has an error).
  eq(o: MermaidWidget) {
    return o.code === this.code && o.preview === this.preview;
  }
  get estimatedHeight() {
    return knownDiagramHeight(this.code, 'editor') ?? 280;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = this.preview ? 'cm-lp-mermaid is-preview' : 'cm-lp-mermaid';
    const inner = document.createElement('div');
    inner.className = 'cm-lp-mermaid-body is-loading';
    inner.textContent = 'Drawing diagram…';
    // The height it drew at last time, kept while it draws, so the lines below don't jump.
    const known = knownDiagramHeight(this.code, 'editor');
    if (known) inner.style.minHeight = `${known}px`;
    wrap.appendChild(inner);
    this.draw(view, inner, 0);
    if (this.preview) {
      wrap.setAttribute('aria-hidden', 'true');
      return wrap;
    }
    // Onto the first line of code inside the fence.
    const openCode = () => openSource(view, view.state.doc.lineAt(view.posAtDOM(wrap)).to + 1);
    // As in reading view: click enlarges, double-click edits; one that didn't draw goes straight to its code.
    wrap.title = 'Click to enlarge, double-click to edit the code';
    onClicks(wrap, openCode, () => {
      const img = inner.querySelector('img');
      if (img) this.host.current.viewImage(img.src, img.alt);
      else openCode();
    });
    return wrap;
  }
  // As its code is typed, the drawing there stays until the new one is ready: no flicker, no jump.
  updateDOM(dom: HTMLElement, view: EditorView) {
    if (!this.preview || !dom.classList.contains('is-preview')) return false;
    this.draw(view, dom.firstElementChild as HTMLElement, 300);
    return true;
  }
  /** Draws once `wait` ms pass with no newer code (typing draws when it pauses, not for every key). */
  private draw(view: EditorView, inner: HTMLElement, wait: number) {
    drawingCode.set(inner, this.code);
    const current = () => drawingCode.get(inner) === this.code;
    const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    setTimeout(() => {
      if (!current()) return;
      renderMermaid(this.code, theme)
        .then((img) => {
          if (!current()) return;
          inner.className = 'cm-lp-mermaid-body';
          inner.innerHTML = img;
          inner.style.minHeight = '';
          if (inner.isConnected) rememberDiagramHeight(this.code, 'editor', inner.offsetHeight);
          view.requestMeasure();
        })
        .catch((err) => {
          if (!current()) return;
          // A line half written is an error for a moment: the last drawing stays, faded, until it's whole.
          if (this.preview && inner.querySelector('img')) return void inner.classList.add('is-stale');
          inner.style.minHeight = '';
          inner.className = 'cm-lp-mermaid-body is-error';
          const empty = this.preview ? 'Type Mermaid above; the diagram shows here.' : 'Empty diagram. Click to write it.';
          const wrong = `This diagram has a syntax error.${this.preview ? '' : ' Click to edit the code.'}`;
          inner.textContent = isChunkError(err) ? OFFLINE_DIAGRAM_MESSAGE : this.code.trim() ? wrong : empty;
          view.requestMeasure();
        });
    }, wait);
  }
  ignoreEvent() {
    return true;
  }
}

/* --------------------------------------------------------------- math --- */

/** Display-math blocks ($$…$$ and ```math), kept up to date as the note changes. */
const mathBlocksField = StateField.define<MathBlock[]>({
  create: (state) => findMathBlocks(state.doc.toString()),
  update: (blocks, tr) => (tr.docChanged ? findMathBlocks(tr.state.doc.toString()) : blocks),
});

function mathBlockAtLine(state: EditorState, line: number): MathBlock | undefined {
  return state.field(mathBlocksField, false)?.find((b) => line >= b.start && line <= b.end);
}

class InlineMathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly display: boolean,
  ) {
    super();
  }
  eq(o: InlineMathWidget) {
    return o.tex === this.tex && o.display === this.display;
  }
  toDOM(view: EditorView) {
    const span = document.createElement('span');
    span.className = `cm-lp-math${this.display ? ' is-display' : ''}`;
    fillMath(span, this.tex, this.display, () => view.requestMeasure());
    span.title = 'Double-click to edit';
    // Its TeX opens with the cursor just after the opening $ (or $$).
    onClicks(span, () => openSource(view, view.posAtDOM(span) + (this.display ? 2 : 1)));
    return span;
  }
  ignoreEvent() {
    return true;
  }
}

class MathBlockWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly lines: number,
  ) {
    super();
  }
  eq(o: MathBlockWidget) {
    return o.tex === this.tex && o.lines === this.lines;
  }
  get estimatedHeight() {
    return 64;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-lp-math-block';
    const empty = !this.tex.trim();
    const body = document.createElement('div');
    body.className = 'cm-lp-math-body';
    if (empty) {
      wrap.classList.add('is-empty');
      body.textContent = 'Empty math block. Click to write it.';
    } else {
      fillMath(body, this.tex, true, () => view.requestMeasure());
    }
    wrap.appendChild(body);
    // Onto the end of the first line of TeX (or just past the $$ of a one-line block).
    const open = () => {
      const first = view.state.doc.lineAt(view.posAtDOM(wrap));
      openSource(view, this.lines > 1 && first.number < view.state.doc.lines ? view.state.doc.line(first.number + 1).to : first.from + 2);
    };
    if (!empty) {
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'cm-lp-chip';
      edit.textContent = 'Edit';
      edit.setAttribute('aria-label', 'Edit this formula');
      edit.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        open();
      });
      wrap.appendChild(edit);
      wrap.title = 'Double-click to edit';
    }
    // One click leaves the formula be, so reading or scrolling past never opens it; an empty one has nothing to read.
    onClicks(wrap, open, empty ? open : undefined);
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

/** Shown under a math block while its TeX is being edited, so the result updates as you type. */
class MathPreviewWidget extends WidgetType {
  constructor(readonly tex: string) {
    super();
  }
  eq(o: MathPreviewWidget) {
    return o.tex === this.tex;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-lp-math-preview';
    wrap.setAttribute('aria-hidden', 'true');
    if (this.tex.trim()) fillMath(wrap, this.tex, true, () => view.requestMeasure());
    else wrap.textContent = 'Type TeX above; the result shows here.';
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

/** The inline formula the cursor is in, if any, with document positions. */
function inlineMathAtCursor(state: EditorState): { from: number; to: number; tex: string; display: boolean } | null {
  const r = state.selection.main;
  if (!r.empty || !hasFocus(state)) return null;
  const line = state.doc.lineAt(r.head);
  if (!line.text.includes('$') || mathBlockAtLine(state, line.number)) return null;
  for (const m of scanInlineMath(line.text)) {
    const from = line.from + m.from;
    const to = line.from + m.to;
    if (!reveals(state, from, to)) continue;
    if (inCodeAt(state, from)) return null;
    return { from, to, tex: m.tex, display: m.display };
  }
  return null;
}

function inCodeAt(state: EditorState, pos: number) {
  for (let n: ReturnType<ReturnType<typeof syntaxTree>['resolveInner']> | null = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) {
    if (/Code|HTML|Comment/.test(n.name)) return true;
  }
  return false;
}

/** While the cursor is in an inline formula (so its TeX shows), preview the result above the line. */
function mathTips(state: EditorState): readonly Tooltip[] {
  const m = inlineMathAtCursor(state);
  if (!m || !m.tex.trim()) return [];
  return [
    {
      pos: m.from,
      above: true,
      strictSide: false,
      arrow: false,
      create: (view) => {
        const dom = document.createElement('div');
        dom.className = 'cm-math-tip';
        dom.setAttribute('aria-hidden', 'true');
        fillMath(dom, m.tex, m.display, () => view.requestMeasure());
        return { dom, offset: { x: 0, y: 6 } };
      },
    },
  ];
}

/** Escape in a formula's TeX: the cursor goes just after it, so it's typeset again (after a block, onto a new line if needed). */
function leaveMath(view: EditorView): boolean {
  const { state } = view;
  if (!state.selection.main.empty) return false;
  const line = state.doc.lineAt(state.selection.main.head);
  const block = mathBlockAtLine(state, line.number);
  if (block) {
    if (block.end < state.doc.lines) {
      view.dispatch({ selection: { anchor: state.doc.line(block.end + 1).from }, scrollIntoView: true, userEvent: 'select.pointer' });
    } else {
      view.dispatch({ changes: { from: state.doc.length, insert: '\n' }, selection: { anchor: state.doc.length + 1 }, scrollIntoView: true });
    }
    return true;
  }
  const inline = inlineMathAtCursor(state);
  if (!inline) return false;
  // Placed like a click, so being right beside the formula doesn't open it again.
  view.dispatch({ selection: { anchor: inline.to }, userEvent: 'select.pointer' });
  return true;
}

const mathTipField = StateField.define<readonly Tooltip[]>({
  create: mathTips,
  update: (tips, tr) => (tr.docChanged || tr.selection || focusChanged([tr]) ? mathTips(tr.state) : tips),
  provide: (f) => showTooltip.computeN([f], (s) => s.field(f)),
});

/* ------------------------------------------------- code block fences --- */

// Fences tuck away while the cursor is outside; both lines stay (as the block's edges) so the code doesn't
// move when they come back. Diagrams and display math are drawn whole instead (buildBlocks).
function tuckFences(state: EditorState, block: SyntaxNode, decos: Range<Decoration>[]) {
  const doc = state.doc;
  const marks = block.getChildren('CodeMark');
  if (!marks.length) return;
  const first = doc.lineAt(marks[0].from);
  const closing = marks.length > 1 ? marks[marks.length - 1] : null;
  const last = doc.lineAt(closing ? closing.from : block.to);
  if (touches(state, first.from, last.to)) return;
  const infoNode = block.getChild('CodeInfo');
  const info = infoNode ? doc.sliceString(infoNode.from, infoNode.to).trim() : '';
  if ((closing && /^mermaid(?:\s|$)/i.test(info) &&/^\s*[`~]/.test(first.text)) || mathBlockAtLine(state, first.number)) return;
  decos.push(Decoration.line({ class: 'cm-lp-code-bar' }).range(first.from));
  decos.push(Decoration.replace({ widget: new CodeLangWidget(info.split(/\s+/)[0].toLowerCase() || 'text') }).range(marks[0].from, first.to));
  if (closing && last.number > first.number) decos.push(hide.range(closing.from, last.to));
}

/* ------------------------------------------------- inline decorations --- */

/** Markdown constructs whose live-preview styling would mangle TeX if applied inside a formula. */
const MATH_SENSITIVE = new Set([
  'HeaderMark',
  'ATXHeading1',
  'ATXHeading2',
  'ATXHeading3',
  'ATXHeading4',
  'ATXHeading5',
  'ATXHeading6',
  'EmphasisMark',
  'StrikethroughMark',
  'InlineCode',
  'Link',
  'Image',
  'Blockquote',
  'QuoteMark',
  'ListMark',
  'TaskMarker',
  'HorizontalRule',
  'Table',
]);

function buildInline(view: EditorView, host: HostRef): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const active = activeLines(state);
  const decos: Range<Decoration>[] = [];
  const tree = syntaxTree(state);
  const lineOf = (pos: number) => doc.lineAt(pos).number;

  // Formulas first: Markdown syntax inside them is TeX, so the passes below leave anything in a formula alone.
  const mathRanges: Array<{ from: number; to: number }> = [];
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to; ) {
      const line = doc.lineAt(pos);
      pos = line.to + 1;
      if (!line.text.includes('$') || mathBlockAtLine(state, line.number)) continue;
      for (const m of scanInlineMath(line.text)) {
        const a = line.from + m.from;
        const b = line.from + m.to;
        if (inCodeAt(state, a)) continue;
        mathRanges.push({ from: a, to: b });
        if (reveals(state, a, b)) decos.push(Decoration.mark({ class: 'cm-lp-math-src' }).range(a, b));
        else decos.push(Decoration.replace({ widget: new InlineMathWidget(m.tex, m.display) }).range(a, b));
      }
    }
  }
  const inMath = (pos: number) =>
    mathRanges.some((r) => pos >= r.from && pos < r.to) || !!mathBlockAtLine(state, lineOf(pos));
  // A code block spanning two visible ranges is met twice; its fences are tucked once.
  const fenced = new Set<number>();

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter: (node: SyntaxNodeRef) => {
        const name = node.name;
        if (MATH_SENSITIVE.has(name) && inMath(node.from)) return false;
        switch (name) {
          case 'FencedCode':
            // The code itself is left exactly as written.
            if (!fenced.has(node.from)) {
              fenced.add(node.from);
              tuckFences(state, node.node, decos);
            }
            return false;
          case 'CodeBlock':
          case 'HTMLBlock':
          case 'CommentBlock':
            return false;
          case 'Table': {
            // Tables stay as text, set in monospace so the columns line up.
            const first = doc.lineAt(node.from).number;
            const last = doc.lineAt(node.to).number;
            for (let n = first; n <= last; n++) {
              decos.push(Decoration.line({ class: 'cm-lp-table' }).range(doc.line(n).from));
            }
            return false;
          }
          case 'HeaderMark': {
            const parent = node.node.parent;
            if (!parent || !parent.name.startsWith('ATXHeading')) return;
            if (active.has(lineOf(node.from))) return;
            if (node.from === parent.from) {
              let end = node.to;
              while (doc.sliceString(end, end + 1) === ' ') end++;
              decos.push(hide.range(node.from, end));
            } else {
              decos.push(hide.range(node.from, node.to)); // closing #'s
            }
            return;
          }
          case 'ATXHeading1':
          case 'ATXHeading2':
          case 'ATXHeading3':
          case 'ATXHeading4':
          case 'ATXHeading5':
          case 'ATXHeading6': {
            const line = doc.lineAt(node.from);
            decos.push(Decoration.line({ class: `cm-lp-h cm-lp-h${name.slice(-1)}` }).range(line.from));
            return;
          }
          case 'EmphasisMark':
          case 'StrikethroughMark': {
            const parent = node.node.parent;
            if (parent && !touches(state, parent.from, parent.to) && !active.has(lineOf(node.from))) {
              decos.push(hide.range(node.from, node.to));
            }
            return;
          }
          case 'InlineCode': {
            decos.push(Decoration.mark({ class: 'cm-lp-code' }).range(node.from, node.to));
            if (!touches(state, node.from, node.to) && !active.has(lineOf(node.from))) {
              const marks = node.node.getChildren('CodeMark');
              for (const m of marks) decos.push(hide.range(m.from, m.to));
            }
            return false;
          }
          case 'Link': {
            // Skip the inner [Title] of a [[wikilink]]; handled by the regex pass below.
            if (doc.sliceString(node.from - 1, node.from) === '[' || doc.sliceString(node.to, node.to + 1) === ']') return false;
            const marks = node.node.getChildren('LinkMark');
            const url = node.node.getChild('URL');
            if (!url || marks.length < 2) return false;
            const textFrom = marks[0].to;
            const textTo = marks[1].from;
            if (textTo <= textFrom) return false;
            decos.push(
              Decoration.mark({
                class: 'cm-lp-link',
                attributes: { title: `${doc.sliceString(url.from, url.to)}  (Ctrl/⌘-click to open)` },
              }).range(textFrom, textTo),
            );
            // A link written over two lines ("[a](url\n"title")) keeps its Markdown: what's hidden can't cross a line break.
            if (!touches(state, node.from, node.to) && !active.has(lineOf(node.from)) && lineOf(node.to) === lineOf(node.from)) {
              decos.push(hide.range(node.from, textFrom));
              decos.push(hide.range(textTo, node.to));
            }
            return false;
          }
          case 'Image': {
            const line = doc.lineAt(node.from);
            // Markdown shows with the cursor on its line (or clicked inside it), and always if it spans two lines.
            if (node.to > line.to) return false;
            if (state.field(pointerSelect, false) ? reveals(state, node.from, node.to) : active.has(line.number)) return false;
            const url = node.node.getChild('URL');
            const marks = node.node.getChildren('LinkMark');
            if (!url || marks.length < 2) return false;
            const src = doc.sliceString(url.from, url.to);
            // Not this site's other addresses (as reading view): an image of /cdn-cgi/access/logout would sign out.
            if (!showsAsPicture(src)) return false;
            let alt = doc.sliceString(marks[0].to, marks[1].from);
            let width: string | null = null;
            // Unambiguous (spaces before the bar trimmed after), so a long run of spaces can't make it slow.
            const size = /^(.*?)\|\s*(\d{1,4})(?:x\d{1,4})?$/.exec(alt);
            if (size) {
              alt = size[1].trimEnd();
              width = size[2];
            }
            decos.push(Decoration.replace({ widget: new ImageWidget(src, alt, width, host) }).range(node.from, node.to));
            return false;
          }
          case 'Blockquote': {
            const first = doc.lineAt(node.from);
            const last = doc.lineAt(node.to);
            const callout = /^\s*>\s*\[!([A-Za-z-]+)\]/.exec(first.text);
            const kind = callout ? CALLOUT_KIND[callout[1].toLowerCase()] ?? 'note' : null;
            for (let n = first.number; n <= last.number; n++) {
              const l = doc.line(n);
              const cls = kind
                ? `cm-lp-quote cm-lp-callout cm-lp-callout-${kind}${n === first.number ? ' is-first' : ''}${n === last.number ? ' is-last' : ''}`
                : 'cm-lp-quote';
              decos.push(Decoration.line({ class: cls }).range(l.from));
            }
            if (callout) {
              const start = first.from + first.text.indexOf('[!');
              const end = first.from + first.text.indexOf(']', start - first.from) + 1;
              if (end <= start) return;
              if (active.has(first.number)) {
                decos.push(Decoration.mark({ class: 'cm-lp-callout-tag' }).range(start, end));
                return;
              }
              // As reading view titles it (markdown.ts): the text after "[!tip]" (and a "+" or "-"), or its kind.
              const title = end + /^[+-]?[ \t]*/.exec(doc.sliceString(end, first.to))![0].length;
              const type = callout[1].toLowerCase();
              const label = title < first.to ? '' : type.charAt(0).toUpperCase() + type.slice(1);
              decos.push(Decoration.replace({ widget: new CalloutWidget(kind!, label) }).range(start, title));
              if (!label) decos.push(Decoration.mark({ class: 'cm-lp-callout-title' }).range(title, first.to));
            }
            return;
          }
          case 'QuoteMark': {
            if (active.has(lineOf(node.from))) return;
            let end = node.to;
            if (doc.sliceString(end, end + 1) === ' ') end++;
            decos.push(hide.range(node.from, end));
            return;
          }
          case 'ListMark': {
            const item = node.node.parent;
            const list = item?.parent;
            const task = item?.getChild('Task');
            const line = doc.lineAt(node.from);
            const isActiveLine = active.has(line.number);
            // One text edge per level, for bullets, numbers and boxes alike, on the cursor's line too (so
            // nothing jumps as it comes and goes): the marker sits in a box (.cm-lp-marker) that hangs left
            // of it, in from the level above by the width of its spaces (.cm-lp-indent).
            if (item && doc.lineAt(item.from).number === line.number) {
              let depth = 0;
              for (let up = list?.parent; up; up = up.parent) if (up.name === 'ListItem') depth++;
              const box = Math.max(LIST_EDGE, list?.name === 'OrderedList' ? (node.to - node.from) * 0.58 + 0.35 : 0);
              const em = (depth * LIST_EDGE + box).toFixed(2);
              const [, quote, spaces] = /^(.*> ?)?(\s*)$/.exec(line.text.slice(0, node.from - line.from)) ?? [];
              const left = quote ? `calc(16px + ${em}em)` : `${em}em`;
              decos.push(Decoration.line({ attributes: { style: `padding-left:${left};text-indent:-${em}em` } }).range(line.from));
              if (depth && spaces) {
                const indent = { class: 'cm-lp-indent', attributes: { style: `width:${(depth * LIST_EDGE).toFixed(2)}em` } };
                decos.push(Decoration.mark(indent).range(node.from - spaces.length, node.from));
              }
              const text = task?.getChild('TaskMarker')?.to ?? node.to;
              const gap = /^[ \t]*/.exec(doc.sliceString(text, line.to))![0].length;
              // Inclusive, so it goes around a bullet or box drawn over the same place, not beside it.
              const marker = { class: `cm-lp-marker${task && isActiveLine ? ' is-task' : ''}`, inclusiveStart: true, inclusiveEnd: !isActiveLine };
              decos.push(Decoration.mark(marker).range(node.from, text + Math.min(gap, 1)));
            }
            if (isActiveLine) return;
            if (task) {
              const marker = task.getChild('TaskMarker');
              if (!marker) return;
              let end = node.to;
              while (end < marker.from && doc.sliceString(end, end + 1) === ' ') end++;
              decos.push(hide.range(node.from, end));
              return;
            }
            if (list?.name === 'BulletList') {
              decos.push(Decoration.replace({ widget: new BulletWidget() }).range(node.from, node.to));
            }
            return;
          }
          case 'TaskMarker': {
            const text = doc.sliceString(node.from, node.to);
            const checked = /x/i.test(text);
            const line = doc.lineAt(node.from);
            if (checked && line.to > node.to + 1) {
              decos.push(Decoration.mark({ class: 'cm-lp-done' }).range(node.to + 1, line.to));
            }
            if (active.has(line.number)) return;
            let end = node.to;
            if (doc.sliceString(end, end + 1) === ' ') end++;
            decos.push(Decoration.replace({ widget: new CheckboxWidget(checked) }).range(node.from, end));
            return;
          }
          case 'HorizontalRule': {
            if (active.has(lineOf(node.from))) return;
            decos.push(Decoration.replace({ widget: new RuleWidget() }).range(node.from, node.to));
            return;
          }
          default:
            return;
        }
      },
    });

    // Patterns the Markdown grammar doesn't know: ==highlight== and [[wikilinks]].
    for (let pos = from; pos <= to; ) {
      const line = doc.lineAt(pos);
      pos = line.to + 1;
      if (!line.text.includes('==') && !line.text.includes('[[')) continue;
      const isActive = active.has(line.number);
      // "==" paired as reading view pairs them (markdown.ts), outside code, math and escapes: `a == b` stays.
      const text = line.text;
      let open = -1;
      for (let i = text.indexOf('=='); i >= 0; i = text.indexOf('==', i + 2)) {
        const at = line.from + i;
        if (text[i - 1] === '\\' || inCodeAt(state, at) || inMath(at)) continue;
        const closes = open >= 0 && i > open + 2 && !/\s/.test(text[i - 1]);
        if (closes) {
          const a = line.from + open;
          const b = at + 2;
          decos.push(Decoration.mark({ class: 'cm-lp-highlight' }).range(a + 2, b - 2));
          if (!isActive) {
            decos.push(hide.range(a, a + 2));
            decos.push(hide.range(b - 2, b));
          }
          open = -1;
        } else if (i + 2 < text.length && !/\s/.test(text[i + 2])) {
          open = i;
        }
      }
      let m: RegExpExecArray | null;
      const wl = /\[\[([^\][\n]+)\]\]/g;
      while ((m = wl.exec(line.text))) {
        const a = line.from + m.index;
        const b = a + m[0].length;
        if (inCodeAt(state, a) || inMath(a)) continue;
        const inner = m[1];
        const pipe = inner.indexOf('|');
        if (!isActive) {
          decos.push(hide.range(a, a + 2 + (pipe >= 0 ? pipe + 1 : 0)));
          decos.push(hide.range(b - 2, b));
        }
        const labelFrom = isActive || pipe < 0 ? a + 2 : a + 3 + pipe;
        const title = (pipe >= 0 ? inner.slice(0, pipe) : inner).split('#')[0].trim();
        // "[[Note|]]" (an alias still to be typed) has no label to mark.
        if (b - 2 > labelFrom) {
          decos.push(
            Decoration.mark({
              class: host.current.noteExists(title) ? 'cm-lp-wikilink' : 'cm-lp-wikilink is-missing',
              attributes: { title: 'Ctrl/⌘-click to open' },
            }).range(labelFrom, b - 2),
          );
        }
      }
    }
  }
  // One range CodeMirror refuses would switch live preview off for the session: drop replaces across a
  // line break and empty marks.
  const safe = decos.filter((r) => {
    const d = r.value as Decoration & { isReplace?: boolean };
    if (d.isReplace) return r.from === r.to || r.to <= doc.lineAt(r.from).to;
    return d.point || r.to > r.from;
  });
  return Decoration.set(safe, true);
}

function inlinePlugin(host: HostRef) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildInline(view, host);
      }
      update(u: ViewUpdate) {
        if (
          u.docChanged ||
          u.selectionSet ||
          u.viewportChanged ||
          focusChanged(u.transactions) ||
          syntaxTree(u.startState) !== syntaxTree(u.state)
        ) {
          this.decorations = buildInline(u.view, host);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
}

/* -------------------------------------------------------------- tables --- */

/** The note's tables (see mdTables.ts), found again only when the text changes, not as the cursor moves. */
const tableBlocksField = StateField.define<TableBlock[]>({
  create: (state) => tablesIn(state),
  update: (tables, tr) => (tr.docChanged ? tablesIn(tr.state) : tables),
});

function tablesIn(state: EditorState): TableBlock[] {
  return findTables(state.doc.toString(), state.field(mathBlocksField, false) ?? []);
}

/** A table drawn as reading view draws it; a click puts the cursor at the end of the clicked cell's text. */
class TableWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly rows: number,
    readonly host: HostRef,
  ) {
    super();
  }
  eq(o: TableWidget) {
    return o.source === this.source;
  }
  get estimatedHeight() {
    return 16 + this.rows * 36;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-lp-table-block kb-prose';
    const fill = () => {
      const env: RenderEnv = { resolveTitle: (t) => this.host.current.resolveTitle?.(t) ?? null };
      wrap.innerHTML = renderMarkdown(this.source, env, { remoteImages: remoteImagesNow(), assets: decryptingAssets() ? 'decrypt' : 'load' });
      wrap.querySelectorAll('a').forEach((a) => (a.title = 'Ctrl/⌘-click to open'));
      hydrateAssets(wrap);
      return env.pending;
    };
    // Maths or code in a cell before KaTeX or highlight.js has loaded: drawn again once they're in.
    fill()?.then(
      () => {
        if (!wrap.isConnected) return;
        fill();
        view.requestMeasure();
      },
      () => undefined, // offline: the TeX and plain code stay
    );
    // No caret or text selection inside the drawing; the editor's selection stays put until a click lands.
    wrap.addEventListener('mousedown', (e) => {
      if (!onScrollbar(wrap, e)) e.preventDefault();
    });
    wrap.addEventListener('click', (e) => {
      if (onScrollbar(wrap, e)) return;
      e.preventDefault();
      const target = e.target as HTMLElement;
      const link = target.closest('a');
      if (link && (e.metaKey || e.ctrlKey)) {
        const title = link.dataset.wikilinkNew;
        if (title) this.host.current.openWikilink(title);
        else this.host.current.openLink(link.getAttribute('href') ?? '');
        return;
      }
      // An image from another website held back by Settings → Security: this click opens it.
      const held = target.closest<HTMLImageElement>('img[data-remote-src]');
      if (held) {
        openRemoteImage(held.dataset.remoteSrc!);
        return;
      }
      this.openCell(view, wrap, target);
    });
    return wrap;
  }
  /** Puts the cursor in the source of the cell `target` is in (each row carries its line in the table). */
  private openCell(view: EditorView, wrap: HTMLElement, target: HTMLElement) {
    const doc = view.state.doc;
    const first = doc.lineAt(view.posAtDOM(wrap));
    const cell = target.closest('td, th');
    const row = cell?.parentElement;
    if (!cell || !row || !wrap.contains(row)) {
      openSource(view, first.to);
      return;
    }
    const offset = Number(row.dataset.line);
    const line = doc.line(Math.min(first.number + (Number.isFinite(offset) ? offset : 0), doc.lines));
    const cells = tableCells(line.text);
    const index = Array.prototype.indexOf.call(row.children, cell) as number;
    openSource(view, index >= 0 && index < cells.length ? line.from + cellCaret(cells[index]) : line.to);
  }
  ignoreEvent() {
    return true;
  }
}

/* ---------------------------------------------------- block diagrams ---- */

interface DiagramBlock {
  /** 1-based lines of the opening and closing fence. */
  start: number;
  end: number;
  code: string;
}

/** The note's ```mermaid blocks, found again only when the text changes, not as the cursor moves. */
const diagramBlocksField = StateField.define<DiagramBlock[]>({
  create: diagramsIn,
  update: (blocks, tr) => (tr.docChanged ? diagramsIn(tr.state) : blocks),
});

function diagramsIn(state: EditorState): DiagramBlock[] {
  const doc = state.doc;
  const out: DiagramBlock[] = [];
  // Fenced blocks as reading view reads them (a ```mermaid inside a ````md block is code); one in a list or quote stays code here.
  linesOutsideCode(
    doc.toString(),
    () => {},
    (info, start, end, closed) => {
      if (!closed || !/^mermaid(?:\s|$)/i.test(info.trim()) || !/^\s*[`~]/.test(doc.line(start + 1).text)) return;
      out.push({ start: start + 1, end: end + 1, code: end > start + 1 ? doc.sliceString(doc.line(start + 2).from, doc.line(end).to) : '' });
    },
  );
  return out;
}

function buildBlocks(state: EditorState, host: HostRef): DecorationSet {
  const doc = state.doc;
  const active = activeLines(state);
  const decos: Range<Decoration>[] = [];
  // Diagrams: drawn in place, or (while the cursor is in one) its code with the drawing below.
  for (const block of state.field(diagramBlocksField, false) ?? []) {
    let isActive = false;
    for (let i = block.start; i <= block.end && !isActive; i++) isActive = active.has(i);
    const last = doc.line(block.end);
    if (isActive) decos.push(Decoration.widget({ widget: new MermaidWidget(block.code, host, true), block: true, side: 1 }).range(last.to));
    else decos.push(Decoration.replace({ widget: new MermaidWidget(block.code, host), block: true }).range(doc.line(block.start).from, last.to));
  }

  // Display math: typeset in place, or (while the cursor is in it) its TeX with a preview below.
  for (const block of state.field(mathBlocksField, false) ?? []) {
    let isActive = false;
    for (let i = block.start; i <= block.end && !isActive; i++) isActive = active.has(i);
    const first = doc.line(block.start);
    const last = doc.line(block.end);
    if (!isActive) {
      decos.push(
        Decoration.replace({ widget: new MathBlockWidget(block.tex, block.end - block.start + 1), block: true }).range(first.from, last.to),
      );
      continue;
    }
    for (let i = block.start; i <= block.end; i++) decos.push(Decoration.line({ class: 'cm-lp-math-line' }).range(doc.line(i).from));
    decos.push(Decoration.widget({ widget: new MathPreviewWidget(block.tex), block: true, side: 1 }).range(last.to));
  }

  // Tables: drawn whole, or (while the cursor is in one) its Markdown, which the inline pass sets in monospace.
  for (const table of state.field(tableBlocksField, false) ?? []) {
    let isActive = false;
    for (let i = table.start; i <= table.end && !isActive; i++) isActive = active.has(i);
    if (isActive) continue;
    const first = doc.line(table.start);
    const last = doc.line(table.end);
    decos.push(
      Decoration.replace({
        widget: new TableWidget(doc.sliceString(first.from, last.to), table.end - table.start, host),
        block: true,
      }).range(first.from, last.to),
    );
  }
  return Decoration.set(decos, true);
}

function blockField(host: HostRef) {
  return StateField.define<DecorationSet>({
    create: (state) => buildBlocks(state, host),
    update: (deco, tr) => (tr.docChanged || tr.selection || focusChanged([tr]) ? buildBlocks(tr.state, host) : deco),
    provide: (f) => EditorView.decorations.from(f),
  });
}

/* ----------------------------------------------------- link opening ----- */

/** What a link at `pos` leads to: a web (or mail) address, or a note named in a [[link]]; and where it starts. */
type LinkTarget = { from: number; href: string; note?: undefined } | { from: number; note: string; href?: undefined };

function linkAt(state: EditorState, pos: number): LinkTarget | null {
  const line = state.doc.lineAt(pos);
  const wl = /\[\[([^\][\n]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = wl.exec(line.text))) {
    const a = line.from + m.index;
    if (pos >= a && pos <= a + m[0].length) {
      if (inCodeAt(state, a)) break;
      const note = m[1].split('|')[0].trim();
      return note ? { from: a, note } : null;
    }
  }
  for (let n: ReturnType<ReturnType<typeof syntaxTree>['resolveInner']> | null = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) {
    if (n.name === 'Link' || n.name === 'Autolink') {
      const url = n.getChild('URL');
      if (url) return { from: n.from, href: state.sliceDoc(url.from, url.to) };
    }
    // An address written as it is (a pasted link): https://…, www.… or an email address.
    if (n.name === 'URL' && !/^(Link|Image|Autolink|LinkReference)$/.test(n.parent?.name ?? '')) {
      let href = state.sliceDoc(n.from, n.to);
      if (/^www\./i.test(href)) href = `https://${href}`;
      else if (!/^[a-z][a-z\d+.-]*:/i.test(href) && href.includes('@')) href = `mailto:${href}`;
      return { from: n.from, href };
    }
  }
  return null;
}

function openTarget(host: HostRef, link: LinkTarget) {
  if (link.note !== undefined) host.current.openWikilink(link.note);
  else host.current.openLink(link.href);
}

function linkClicks(host: HostRef): Extension {
  return EditorView.domEventHandlers({
    mousedown(e, view) {
      if (!(e.metaKey || e.ctrlKey) || e.button !== 0) return false;
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos === null) return false;
      const link = linkAt(view.state, pos);
      if (!link) return false;
      e.preventDefault();
      openTarget(host, link);
      return true;
    },
  });
}

/* ---------------------------------------------------- links on touch ---- */

/** What the chip over a link says it opens: the note, the website, or the email address. */
function linkLabel(link: LinkTarget): string {
  const cut = (s: string) => (s.length > 32 ? `${s.slice(0, 31)}…` : s);
  if (link.note !== undefined) return `Open “${cut(link.note.split('#')[0].trim() || link.note)}”`;
  if (/^mailto:/i.test(link.href)) return `Email ${cut(link.href.slice(7))}`;
  try {
    return `Open ${cut(new URL(link.href, location.href).host || link.href)}`;
  } catch {
    return 'Open link';
  }
}

// Touch screens can't Ctrl/⌘-click, so with the cursor in a link a chip above it opens it.
function linkTips(host: HostRef, state: EditorState): readonly Tooltip[] {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function' || !window.matchMedia('(pointer: coarse)').matches) return [];
  const r = state.selection.main;
  if (!r.empty || state.selection.ranges.length > 1 || !hasFocus(state)) return [];
  // Being written, with the notes it could name offered just there.
  if (completionStatus(state)) return [];
  const link = linkAt(state, r.head);
  if (!link) return [];
  return [
    {
      pos: link.from,
      above: true,
      strictSide: false,
      arrow: false,
      create: () => {
        const dom = document.createElement('div');
        dom.className = 'cm-link-tip';
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = linkLabel(link);
        button.addEventListener('mousedown', (e) => {
          e.preventDefault();
          openTarget(host, link);
        });
        dom.appendChild(button);
        return { dom, offset: { x: 0, y: 6 } };
      },
    },
  ];
}

function linkTipField(host: HostRef) {
  return StateField.define<readonly Tooltip[]>({
    create: (state) => linkTips(host, state),
    update: (tips, tr) =>
      tr.docChanged || tr.selection || focusChanged([tr]) || completionStatus(tr.startState) !== completionStatus(tr.state) ? linkTips(host, tr.state) : tips,
    provide: (f) => showTooltip.computeN([f], (s) => s.field(f)),
  });
}

export function livePreview(host: HostRef): Extension {
  // The block fields and pointerSelect come before the fields that read them.
  return [
    focusField,
    focusTracker,
    pointerSelect,
    mathBlocksField,
    tableBlocksField,
    diagramBlocksField,
    inlinePlugin(host),
    blockField(host),
    mathTipField,
    linkTipField(host),
    linkClicks(host),
    keymap.of([{ key: 'Escape', run: leaveMath }]),
  ];
}
