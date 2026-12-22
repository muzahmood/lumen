import { EditorSelection, EditorState, RangeSetBuilder, type Extension } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { HighlightStyle, syntaxTree } from '@codemirror/language';
import { startCompletion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import type { SyntaxNode } from '@lezer/common';
import { tags as t } from '@lezer/highlight';
import {
  insertBlock,
  insertCodeBlock,
  insertFootnote,
  insertTable,
  insertText,
  setHeading,
  toggleLinePrefix,
  toggleWrap,
} from './editorCommands';
import { findMathBlocks, scanInlineMath } from './mathSyntax';
import { MERMAID_TEMPLATES } from './mermaid';
import { endsWithBlock, markdownForPaste, startsWithBlock } from './pasteHtml';
import { escapeRe, todayIso } from './utils';

export interface EditorHost {
  openDrawing(): void;
  pickImages(): void;
  pickFiles(): void;
  takePhoto(): void;
  uploadFiles(files: File[]): void;
  noteTitles(): string[];
  /** Notes in the Templates folder, for /template; and putting one's text in at the cursor. */
  templates(): Array<{ id: string; title: string }>;
  insertTemplate(id: string): void;
  /** Live preview hooks. */
  editDrawing(id: string): void;
  openLink(href: string): void;
  /** A [[wikilink]] target: "Title", or "Title#Heading" to land on a section. */
  openWikilink(target: string): void;
  noteExists(title: string): boolean;
  /** The id of the note a [[link]] to `title` opens, as reading view resolves it (for tables drawn in place). */
  resolveTitle?(title: string): string | null;
  /** The headings of the note titled `title`, as they'd be written in a [[Note#Heading]] link. */
  headingsOf?(title: string): Promise<string[]> | string[];
  assetUrl(src: string): string;
  /** Show an image (a drawing, a diagram) full size, as clicking one in reading view does. */
  viewImage(src: string, alt: string): void;
}

export type HostRef = { current: EditorHost };

/* ------------------------------------------------------------ styling --- */

export const markdownHighlight = HighlightStyle.define([
  { tag: t.heading1, fontSize: '1.75em', fontWeight: '700', lineHeight: '1.25', letterSpacing: '-0.022em' },
  { tag: t.heading2, fontSize: '1.375em', fontWeight: '650', lineHeight: '1.3', letterSpacing: '-0.016em' },
  { tag: t.heading3, fontSize: '1.15em', fontWeight: '650', letterSpacing: '-0.01em' },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: '650' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through', color: 'var(--text-3)' },
  { tag: t.link, color: 'var(--accent-text)' },
  { tag: t.url, color: 'var(--text-3)' },
  { tag: t.monospace, fontFamily: 'var(--font-mono)', fontSize: '0.88em', color: 'var(--code-text)' },
  { tag: t.quote, color: 'var(--text-2)' },
  { tag: [t.processingInstruction, t.contentSeparator], color: 'var(--text-3)', fontWeight: '400' },
  { tag: t.labelName, color: 'var(--accent-text)' },
  { tag: t.keyword, color: 'var(--syn-keyword)' },
  { tag: [t.string, t.special(t.string), t.regexp], color: 'var(--syn-string)' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--syn-comment)', fontStyle: 'italic' },
  { tag: t.atom, color: 'var(--text-3)' },
  { tag: [t.number, t.bool, t.null], color: 'var(--syn-number)' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: 'var(--syn-fn)' },
  { tag: [t.typeName, t.className, t.namespace], color: 'var(--syn-type)' },
  { tag: [t.tagName, t.angleBracket], color: 'var(--syn-keyword)' },
  { tag: t.attributeName, color: 'var(--syn-type)' },
  { tag: [t.propertyName, t.definition(t.variableName)], color: 'var(--syn-prop)' },
  { tag: t.meta, color: 'var(--text-3)' },
  { tag: t.invalid, color: 'var(--danger)' },
]);

export const editorTheme = EditorView.theme({
  '&': { backgroundColor: 'transparent', color: 'var(--text)', fontSize: 'var(--note-size)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-note)', lineHeight: 'var(--note-leading)', overflow: 'visible' },
  '.cm-content': { padding: '2px 0 40vh', caretColor: 'var(--accent)', width: '100%' },
  '.cm-line': { padding: '0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
    { backgroundColor: 'var(--selection)' },
  '.cm-placeholder': { color: 'var(--text-3)' },
  '.cm-code-line': {
    backgroundColor: 'var(--code-bg)',
    fontFamily: 'var(--font-mono)',
    fontSize: '0.86em',
    lineHeight: '1.65',
    fontVariantLigatures: 'none',
    padding: '0 14px',
    boxShadow: '0 1px 0 var(--code-bg)',
  },
  '.cm-code-first': { borderTopLeftRadius: '10px', borderTopRightRadius: '10px', paddingTop: '6px' },
  '.cm-code-last': {
    borderBottomLeftRadius: '10px',
    borderBottomRightRadius: '10px',
    paddingBottom: '6px',
    boxShadow: 'none',
  },
  '.cm-tooltip': {
    border: '1px solid var(--border)',
    backgroundColor: 'var(--bg-elevated)',
    borderRadius: '12px',
    boxShadow: 'var(--shadow-lg)',
    overflow: 'hidden',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--font-ui)',
    maxHeight: '22em',
    minWidth: '280px',
    padding: '5px',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    padding: '7px 10px !important',
    borderRadius: '7px',
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    color: 'var(--text)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--bg-active)',
    color: 'var(--text)',
  },
  '.cm-completionLabel': { fontSize: '13.5px', fontWeight: '500' },
  '.cm-completionDetail': { marginLeft: 'auto', fontStyle: 'normal', color: 'var(--text-3)', fontSize: '12px' },
  '.cm-completionIcon': { display: 'none' },
  '.cm-completionMatchedText': { textDecoration: 'none', color: 'var(--accent-text)' },
  '.cm-panels': { backgroundColor: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' },
  '.cm-searchMatch': { backgroundColor: 'var(--mark)', outline: 'none' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--mark-strong)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--accent-soft)' },
});

/* -------------------------------------------------- fenced code lines --- */

// Code is left alone by the browser's spelling check and a phone's autocorrect and capitals, which
// would underline every identifier and "correct" them as they're typed.
const asCode = { spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' };
const codeLine = Decoration.line({ class: 'cm-code-line', attributes: asCode });
const codeFirst = Decoration.line({ class: 'cm-code-line cm-code-first', attributes: asCode });
const codeLast = Decoration.line({ class: 'cm-code-line cm-code-last', attributes: asCode });
const codeOnly = Decoration.line({ class: 'cm-code-line cm-code-first cm-code-last', attributes: asCode });

function codeDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  let lastLine = 0;
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter: (node) => {
        if (node.name !== 'FencedCode') return;
        const doc = view.state.doc;
        const first = doc.lineAt(node.from).number;
        const last = doc.lineAt(node.to).number;
        for (let n = Math.max(first, lastLine + 1); n <= last; n++) {
          const line = doc.line(n);
          const deco = first === last ? codeOnly : n === first ? codeFirst : n === last ? codeLast : codeLine;
          builder.add(line.from, line.from, deco);
          lastLine = n;
        }
        return false;
      },
    });
  }
  return builder.finish();
}

export const codeBlockLines = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = codeDecorations(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) {
        this.decorations = codeDecorations(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

/* ---------------------------------------------------- slash commands ---- */

type Action = (view: EditorView, host: EditorHost) => void;

interface SlashItem {
  label: string;
  hint: string;
  keys: string[];
  run: Action;
}

function template(id: string) {
  return MERMAID_TEMPLATES.find((t) => t.id === id)?.code ?? '';
}

/** A Mermaid template; `inside`: with the cursor at the end of its code, so it's written with the drawing below. */
export function mermaidBlock(view: EditorView, id: string, inside = false) {
  const code = template(id);
  const end = '```mermaid\n'.length + code.length;
  insertBlock(view, `\`\`\`mermaid\n${code}\n\`\`\``, inside ? [end, end] : undefined);
}

const today = () =>
  new Date().toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

/** What both the formatting toolbar (Toolbar.tsx) and the slash menu below do, each defined once. */
export const ACTIONS = {
  heading1: (v) => setHeading(v, 1),
  heading2: (v) => setHeading(v, 2),
  heading3: (v) => setHeading(v, 3),
  task: (v) => toggleLinePrefix(v, 'task'),
  bullet: (v) => toggleLinePrefix(v, 'bullet'),
  number: (v) => toggleLinePrefix(v, 'number'),
  quote: (v) => toggleLinePrefix(v, 'quote'),
  image: (_v, h) => h.pickImages(),
  photo: (_v, h) => h.takePhoto(),
  drawing: (_v, h) => h.openDrawing(),
  diagram: (v) => mermaidBlock(v, 'flowchart', true),
  table: (v) => insertTable(v),
  code: (v) => insertCodeBlock(v),
  callout: (v) => insertBlock(v, '> [!note] Note\n> ', [10, 14]),
  mathBlock: (v) => insertBlock(v, '$$\n\n$$', [3, 3]),
  inlineMath: (v) => toggleWrap(v, '$', '$', 'x'),
  toggle: (v) => insertBlock(v, '<details>\n<summary>Summary</summary>\n\nHidden content\n\n</details>', [19, 26]),
  divider: (v) => insertBlock(v, '---'),
  file: (_v, h) => h.pickFiles(),
  footnote: (v) => insertFootnote(v),
} satisfies Record<string, Action>;

export const SLASH_ITEMS: SlashItem[] = [
  { label: 'Heading 1', hint: '#', keys: ['h1', 'heading', 'title'], run: ACTIONS.heading1 },
  { label: 'Heading 2', hint: '##', keys: ['h2', 'heading', 'subtitle'], run: ACTIONS.heading2 },
  { label: 'Heading 3', hint: '###', keys: ['h3', 'heading'], run: ACTIONS.heading3 },
  { label: 'Task list', hint: '- [ ]', keys: ['todo', 'task', 'checkbox', 'check'], run: ACTIONS.task },
  { label: 'Bulleted list', hint: '-', keys: ['bullet', 'list', 'ul'], run: ACTIONS.bullet },
  { label: 'Numbered list', hint: '1.', keys: ['number', 'ordered', 'ol', 'list'], run: ACTIONS.number },
  { label: 'Image', hint: 'Upload', keys: ['image', 'picture', 'photo', 'img'], run: ACTIONS.image },
  { label: 'Take photo', hint: 'Camera', keys: ['camera', 'photo', 'snap'], run: ACTIONS.photo },
  { label: 'Drawing', hint: 'Sketch', keys: ['drawing', 'sketch', 'whiteboard', 'excalidraw', 'draw'], run: ACTIONS.drawing },
  { label: 'Diagram', hint: 'Mermaid', keys: ['diagram', 'mermaid', 'chart'], run: ACTIONS.diagram },
  { label: 'Flowchart', hint: 'Mermaid', keys: ['flowchart', 'flow', 'diagram'], run: (v) => mermaidBlock(v, 'flowchart') },
  { label: 'Sequence diagram', hint: 'Mermaid', keys: ['sequence', 'diagram'], run: (v) => mermaidBlock(v, 'sequence') },
  { label: 'Mind map', hint: 'Mermaid', keys: ['mindmap', 'mind', 'map'], run: (v) => mermaidBlock(v, 'mindmap') },
  { label: 'Gantt chart', hint: 'Mermaid', keys: ['gantt', 'timeline', 'schedule'], run: (v) => mermaidBlock(v, 'gantt') },
  { label: 'Table', hint: '3 × 2', keys: ['table', 'grid'], run: ACTIONS.table },
  { label: 'Code block', hint: '```', keys: ['code', 'snippet', 'pre'], run: ACTIONS.code },
  { label: 'Callout', hint: '> [!note]', keys: ['callout', 'note', 'info', 'admonition'], run: ACTIONS.callout },
  { label: 'Tip callout', hint: '> [!tip]', keys: ['tip', 'callout', 'hint'], run: (v) => insertBlock(v, '> [!tip] Tip\n> ', [9, 12]) },
  { label: 'Warning callout', hint: '> [!warning]', keys: ['warning', 'callout', 'caution'], run: (v) => insertBlock(v, '> [!warning] Warning\n> ', [13, 20]) },
  { label: 'Quote', hint: '>', keys: ['quote', 'blockquote'], run: ACTIONS.quote },
  { label: 'Math block', hint: '$$', keys: ['math', 'latex', 'equation', 'formula', 'block'], run: ACTIONS.mathBlock },
  { label: 'Inline math', hint: '$x$', keys: ['math', 'inline', 'latex', 'formula', 'equation'], run: ACTIONS.inlineMath },
  { label: 'Toggle section', hint: 'Collapsible', keys: ['toggle', 'details', 'collapse', 'spoiler'], run: ACTIONS.toggle },
  { label: 'Divider', hint: '---', keys: ['divider', 'hr', 'rule', 'line'], run: ACTIONS.divider },
  { label: 'Link to note', hint: '[[', keys: ['link', 'note', 'wiki', 'ref'], run: (v) => { insertText(v, '[[]]', 2); startCompletion(v); } },
  { label: 'File attachment', hint: 'Upload', keys: ['file', 'attach', 'pdf', 'upload'], run: ACTIONS.file },
  { label: 'Footnote', hint: '[^1]', keys: ['footnote', 'cite', 'reference'], run: ACTIONS.footnote },
  { label: 'Today’s date', hint: today(), keys: ['date', 'today', 'now'], run: (v) => insertText(v, today()) },
  // A due date for the Tasks view, which reads YYYY-MM-DD; the date is selected so typing replaces it.
  {
    label: 'Due date',
    hint: '📅 YYYY-MM-DD',
    keys: ['due', 'deadline', 'date', 'by'],
    run: (v) => {
      const date = todayIso();
      const text = `📅 ${date}`;
      const from = v.state.selection.main.from;
      insertText(v, text);
      const start = from + text.length - date.length;
      v.dispatch({ selection: { anchor: start, head: start + date.length } });
    },
  },
];

function slashSource(host: HostRef) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const line = ctx.state.doc.lineAt(ctx.pos);
    const before = line.text.slice(0, ctx.pos - line.from);
    const m = /(?:^|\s)\/([\w-]*)$/.exec(before);
    if (!m) return null;
    for (let node: ReturnType<ReturnType<typeof syntaxTree>['resolveInner']> | null = syntaxTree(ctx.state).resolveInner(ctx.pos, -1); node; node = node.parent) {
      if (/Code|URL|Link|HTML/.test(node.name)) return null;
    }
    const q = m[1].toLowerCase();
    const from = ctx.pos - m[1].length - 1;
    const options = SLASH_ITEMS.filter(
      (it) => !q || it.keys.some((k) => k.startsWith(q)) || it.label.toLowerCase().includes(q),
    ).map((it, i) => ({
      label: it.label,
      detail: it.hint,
      boost: -i,
      apply: (view: EditorView, _c: unknown, f: number, to: number) => {
        view.dispatch({ changes: { from: f, to, insert: '' }, selection: { anchor: f } });
        it.run(view, host.current);
      },
    }));
    // Templates: all of them for "/", "/t" … "/template", or by name ("/meeting", "/templatemeeting").
    const words = 'template'.startsWith(q) ? '' : q.startsWith('template') ? q.slice('template'.length).replace(/^-/, '') : q;
    const templates = host.current.templates().filter((t) => !words || t.title.toLowerCase().includes(words));
    for (const [i, t] of templates.slice(0, 12).entries()) {
      options.push({
        label: `Template: ${t.title || 'Untitled'}`,
        detail: 'Insert',
        boost: -100 - i,
        apply: (view: EditorView, _c: unknown, f: number, to: number) => {
          view.dispatch({ changes: { from: f, to, insert: '' }, selection: { anchor: f } });
          host.current.insertTemplate(t.id);
        },
      });
    }
    if (!options.length) return null;
    return { from, to: ctx.pos, options, filter: false };
  };
}

/** Characters a [[link]] can't hold in a title: # starts a heading, | a label, and brackets end it. */
const UNLINKABLE_TITLE = /[[\]|#]/;

/**
 * How well `title` matches what was typed: the title itself, then titles starting with it, then
 * those with a word starting with it, then the rest that contain it (-1: not at all).
 */
function matchRank(title: string, q: string, wordStart: RegExp): number {
  if (!q) return 0;
  const t = title.toLowerCase();
  if (t === q) return 0;
  if (t.startsWith(q)) return 1;
  if (wordStart.test(t)) return 2;
  return t.includes(q) ? 3 : -1;
}

/** Puts `insert` in place of from–to, and the ]] that closes a [[link]] after it unless one's already there. */
function closeLink(view: EditorView, from: number, to: number, insert: string) {
  const closed = view.state.sliceDoc(to, to + 2) === ']]';
  const text = closed ? insert : `${insert}]]`;
  view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length + (closed ? 2 : 0) } });
}

/** [[Note#…: the headings of that note, to link straight to one (read from the note, so perhaps a moment later). */
async function headingCompletions(host: HostRef, ctx: CompletionContext, title: string, typed: string): Promise<CompletionResult | null> {
  const headings = (await host.current.headingsOf?.(title)) ?? [];
  if (ctx.aborted) return null;
  const q = typed.toLowerCase();
  const found = headings.filter((h) => h.trim() && !/[[\]|]/.test(h) && (!q || h.toLowerCase().includes(q))).slice(0, 60);
  if (!found.length) return null;
  return {
    from: ctx.pos - typed.length,
    options: found.map((heading) => ({
      label: heading,
      detail: 'Heading',
      apply: (view: EditorView, _c: unknown, from: number, to: number) => closeLink(view, from, to, heading),
    })),
    filter: false,
  };
}

function wikilinkSource(host: HostRef) {
  return (ctx: CompletionContext): CompletionResult | null | Promise<CompletionResult | null> => {
    const before = ctx.state.sliceDoc(Math.max(0, ctx.pos - 200), ctx.pos);
    const section = /\[\[([^\][\n|#]+)#([^\][\n|#]*)$/.exec(before);
    if (section) return host.current.headingsOf ? headingCompletions(host, ctx, section[1].trim(), section[2]) : null;
    const m = /\[\[([^\][\n|#]*)$/.exec(before);
    if (!m) return null;
    const q = m[1].toLowerCase();
    // Made once per key, not once per title.
    const wordStart = new RegExp(`(^|[\\s\\-_/(.,:])${escapeRe(q)}`, 'u');
    // Best match first, most recently edited first among equals (noteTitles' order; the sort is stable).
    const titles = host.current
      .noteTitles()
      .map((title) => ({ title, rank: matchRank(title, q, wordStart) }))
      .filter((t) => t.rank >= 0)
      .sort((a, b) => a.rank - b.rank)
      .slice(0, 60);
    return {
      from: ctx.pos - m[1].length,
      options: titles.map(({ title }) =>
        UNLINKABLE_TITLE.test(title)
          ? {
              // A [[link]] can't hold this title: a link to the note's address instead, which counts as a link to it too.
              label: title,
              detail: 'Link to its address',
              apply: (view: EditorView, _c: unknown, from: number, to: number) => {
                const id = host.current.resolveTitle?.(title);
                if (!id) return;
                const end = view.state.sliceDoc(to, to + 2) === ']]' ? to + 2 : to;
                const insert = `[${title.replace(/[[\]\\]/g, '\\$&')}](/note/${id})`;
                view.dispatch({ changes: { from: from - 2, to: end, insert }, selection: { anchor: from - 2 + insert.length } });
              },
            }
          : { label: title, apply: (view: EditorView, _c: unknown, from: number, to: number) => closeLink(view, from, to, title) },
      ),
      filter: false,
    };
  };
}

export function completionSources(host: HostRef) {
  return [slashSource(host), wikilinkSource(host)];
}

/* ----------------------------------------------------- paste & drop ----- */

/** Inside a code block, inline code or a formula: pasted text goes in as it is there. */
function inCodeOrMath(view: EditorView, pos: number): boolean {
  for (let node: SyntaxNode | null = syntaxTree(view.state).resolveInner(pos, -1); node; node = node.parent) {
    // `code` counts only with the cursor inside it: just after its closing backtick is ordinary text.
    if (node.name === 'InlineCode' ? node.from < pos && pos < node.to : /^(FencedCode|CodeBlock|CodeText|HTMLBlock)$/.test(node.name)) return true;
  }
  const line = view.state.doc.lineAt(pos);
  const at = pos - line.from;
  if (scanInlineMath(line.text).some((m) => at > m.from && at < m.to)) return true;
  return findMathBlocks(view.state.doc.toString()).some((b) => line.number > b.start && line.number < b.end);
}

/** True if the selection is part of a link or image already (its label or its address). */
function inLinkSyntax(view: EditorView, from: number, to: number): boolean {
  const tree = syntaxTree(view.state);
  for (const [pos, side] of [[from, 1], [to, -1]] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (/^(Link|Image|URL|Autolink)$/.test(node.name)) return true;
    }
  }
  return false;
}

/**
 * Pasted Markdown that starts or ends with a block (a list, a heading, a table) goes on lines of its
 * own: a list pasted into the middle of a sentence would otherwise run on from it.
 */
function insertPastedMarkdown(view: EditorView, md: string) {
  const changes = view.state.changeByRange((range) => {
    const line = view.state.doc.lineAt(range.from);
    const endLine = view.state.doc.lineAt(range.to);
    const before = line.text.slice(0, range.from - line.from);
    const after = endLine.text.slice(range.to - endLine.from);
    const lead = before.trim() && startsWithBlock(md) ? '\n\n' : '';
    const trail = after.trim() && endsWithBlock(md) ? '\n\n' : '';
    const insert = `${lead}${md}${trail}`;
    return { changes: { from: range.from, to: range.to, insert }, range: EditorSelection.cursor(range.from + lead.length + md.length) };
  });
  view.dispatch(view.state.update(changes, { userEvent: 'input.paste', scrollIntoView: true }));
}

/** Whether pasted HTML holds text or a table rather than just a picture. Parsed, not matched by pattern: a page can put 20,000 "<!--" on the clipboard. */
function meantAsText(html: string): boolean {
  if (!html) return false;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('style, script').forEach((el) => el.remove());
  return !!doc.querySelector('table') || /\S/.test(doc.body.textContent ?? '');
}

export function pasteAndDrop(host: HostRef): Extension {
  return EditorView.domEventHandlers({
    paste(event, view) {
      const files = Array.from(event.clipboardData?.files ?? []);
      // Excel and other Office apps put a picture of what was copied beside it: the cells or the text
      // are what's meant, not the picture. A picture copied from a web page comes with just an <img>.
      if (files.length && !meantAsText(event.clipboardData?.getData('text/html') ?? '')) {
        event.preventDefault();
        host.current.uploadFiles(files);
        return true;
      }
      const text = event.clipboardData?.getData('text/plain')?.trim() ?? '';
      const sel = view.state.selection.main;
      // A web address pasted over selected words links them; pasted over an address (a link's own,
      // say), into code, or inside a link or image, it simply replaces the selection.
      const selected = sel.empty ? '' : view.state.sliceDoc(sel.from, sel.to);
      if (
        selected &&
        /^(?:https?:\/\/|mailto:|www\.)\S+$/i.test(text) &&
        !/^\s*<?(?:https?:\/\/|mailto:|www\.)/i.test(selected) &&
        !inCodeOrMath(view, sel.from) &&
        !inLinkSyntax(view, sel.from, sel.to)
      ) {
        event.preventDefault();
        // A bracket in the words would end the link's label early.
        const label = selected.replace(/[[\]]/g, '\\$&');
        const href = /^www\./i.test(text) ? `https://${text}` : text;
        view.dispatch({ changes: { from: sel.from, to: sel.to, insert: `[${label}](${href})` }, userEvent: 'input.paste' });
        return true;
      }
      // Formatted text (a web page, a document, an email) goes in as Markdown, except into code or a
      // formula, where only the text belongs.
      if (event.clipboardData && !inCodeOrMath(view, sel.from)) {
        const md = markdownForPaste(event.clipboardData);
        if (md) {
          event.preventDefault();
          insertPastedMarkdown(view, md);
          return true;
        }
      }
      return false;
    },
    drop(event, view) {
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (!files.length) return false;
      event.preventDefault();
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos !== null) view.dispatch({ selection: { anchor: pos } });
      host.current.uploadFiles(files);
      return true;
    },
  });
}

export const proseBrackets = EditorState.languageData.of(() => [{ closeBrackets: { brackets: ['(', '[', '{'] } }]);
