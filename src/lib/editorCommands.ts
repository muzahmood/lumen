import { EditorSelection, type ChangeSpec, type EditorState, type SelectionRange } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { findMathBlocks } from './mathSyntax';
import { cellCaret, cellIndexAt, emptyRow, findTables, tableCells } from './mdTables';
import { BOX, tickTaskLine } from './tasks';
import { todayIso } from './utils';

/** How many `ch` in a row end `text` (fromEnd) or start it. */
function runOf(text: string, ch: string, fromEnd: boolean): number {
  let n = 0;
  while (n < text.length && text[fromEnd ? text.length - 1 - n : n] === ch) n++;
  return n;
}

/**
 * Whether a run of `run` star (or underscore) markers holds the marker `m`: "*" (italic) is in runs of
 * 1 and 3, "**" (bold) in runs of 2 and 3. So Ctrl/⌘ I on a bold word makes it bold italic, rather
 * than taking one star of its bold for an italic marker.
 */
const runHolds = (run: number, m: string) => (m.length === 1 ? run % 2 === 1 : run >= 2);

/** A line's leading Markdown (quote marks, a list marker and its box, heading marks): formatting goes after it. */
const LINE_LEAD = /^(?=((?:[ \t]*>[ \t]?)*[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+)?))\1/;

/**
 * Markers over a selection of several lines: each line's own text is wrapped, after its list marker or
 * quote, rather than one pair around them all (which would turn "- one" into "**- one" and break the
 * list). Unwrapped instead when every line already is. False for a selection within one line.
 */
function wrapEachLine(view: EditorView, before: string, after: string): boolean {
  const { state } = view;
  const doc = state.doc;
  if (!state.selection.ranges.some((r) => doc.lineAt(r.from).number !== doc.lineAt(r.to).number)) return false;
  const parts: Array<{ from: number; to: number }> = [];
  for (const r of state.selection.ranges) {
    const first = doc.lineAt(r.from).number;
    const last = doc.lineAt(r.to).number;
    for (let n = first; n <= last; n++) {
      const line = doc.line(n);
      const start = line.from + LINE_LEAD.exec(line.text)![1].length;
      let from = n === first ? Math.max(r.from, start) : start;
      let to = n === last ? Math.min(r.to, line.to) : line.to;
      while (from < to && /\s/.test(doc.sliceString(from, from + 1))) from++;
      while (to > from && /\s/.test(doc.sliceString(to - 1, to))) to--;
      if (to > from) parts.push({ from, to });
    }
  }
  if (!parts.length) return false;
  const wrapped = (p: { from: number; to: number }) => {
    const t = doc.sliceString(p.from, p.to);
    return t.length >= before.length + after.length && t.startsWith(before) && t.endsWith(after);
  };
  const unwrap = parts.every(wrapped);
  const changes = parts.flatMap((p) =>
    unwrap
      ? [
          { from: p.from, to: p.from + before.length, insert: '' },
          { from: p.to - after.length, to: p.to, insert: '' },
        ]
      : wrapped(p)
        ? []
        : [
            { from: p.from, insert: before },
            { from: p.to, insert: after },
          ],
  );
  view.dispatch({ changes, scrollIntoView: true, userEvent: 'input.format' });
  view.focus();
  return true;
}

const WRAPPED_BY: Record<string, string> = { '*': 'Emphasis', '**': 'StrongEmphasis', '~~': 'Strikethrough', '`': 'InlineCode' };

/** What a cursor with nothing selected formats: the text already in these markers around it (`held`), else the word it touches. */
function aroundCursor(state: EditorState, pos: number, marker: string): { from: number; to: number; held?: boolean } | null {
  for (let n = WRAPPED_BY[marker] ? syntaxTree(state).resolveInner(pos, -1) : null; n; n = n.parent) {
    if (n.name === WRAPPED_BY[marker]) return { from: n.from + marker.length, to: n.to - marker.length, held: true };
  }
  if (marker === '==') {
    const line = state.doc.lineAt(pos);
    for (const m of line.text.matchAll(/==(?!\s)([^=\n]+)==/g)) {
      const from = line.from + m.index + 2;
      if (pos >= from - 2 && pos <= from + m[1].length + 2) return { from, to: from + m[1].length, held: true };
    }
  }
  return state.wordAt(pos);
}

/** Wrap (or unwrap) each selection in markers like ** or ==; with nothing selected, the word at the cursor. */
export function toggleWrap(view: EditorView, before: string, after = before, placeholder = 'text') {
  if (wrapEachLine(view, before, after)) return;
  const { state } = view;
  // Star and underscore emphasis nest ("***bold italic***"), so they're read by their runs.
  const emphasis = before === after && /^(\*{1,2}|_{1,2})$/.test(before) ? before[0] : null;
  const wrap = (range: SelectionRange): { changes: ChangeSpec; range: SelectionRange } => {
    const text = state.sliceDoc(range.from, range.to);
    const outerBefore = state.sliceDoc(Math.max(0, range.from - before.length), range.from);
    const outerAfter = state.sliceDoc(range.to, range.to + after.length);
    if (emphasis) {
      const around = Math.min(runOf(state.sliceDoc(Math.max(0, range.from - 3), range.from), emphasis, true), runOf(state.sliceDoc(range.to, range.to + 3), emphasis, false));
      const inside = text.length > 2 * before.length ? Math.min(runOf(text, emphasis, false), runOf(text, emphasis, true), 3) : 0;
      if (around && runHolds(around, before)) {
        return {
          changes: [
            { from: range.from - before.length, to: range.from, insert: '' },
            { from: range.to, to: range.to + after.length, insert: '' },
          ],
          range: EditorSelection.range(range.from - before.length, range.to - before.length),
        };
      }
      if (!around && inside && runHolds(inside, before)) {
        const inner = text.slice(before.length, text.length - after.length);
        return {
          changes: { from: range.from, to: range.to, insert: inner },
          range: EditorSelection.range(range.from, range.from + inner.length),
        };
      }
    } else if (outerBefore === before && outerAfter === after) {
      return {
        changes: [
          { from: range.from - before.length, to: range.from, insert: '' },
          { from: range.to, to: range.to + after.length, insert: '' },
        ],
        range: EditorSelection.range(range.from - before.length, range.to - before.length),
      };
    }
    if (!emphasis && text.length >= before.length + after.length && text.startsWith(before) && text.endsWith(after)) {
      const inner = text.slice(before.length, text.length - after.length);
      return {
        changes: { from: range.from, to: range.to, insert: inner },
        range: EditorSelection.range(range.from, range.from + inner.length),
      };
    }
    if (range.empty) {
      return {
        changes: { from: range.from, insert: before + placeholder + after },
        range: EditorSelection.range(range.from + before.length, range.from + before.length + placeholder.length),
      };
    }
    return {
      changes: { from: range.from, to: range.to, insert: before + text + after },
      range: EditorSelection.range(range.from + before.length, range.to + before.length),
    };
  };
  const tr = state.changeByRange((range) => {
    const target = range.empty ? aroundCursor(state, range.head, before) : null;
    if (!target) return wrap(range);
    // At the end of what's formatted, as when done typing it: out past the markers, to go on without them.
    if (target.held && range.head === target.to) return { range: EditorSelection.cursor(target.to + after.length) };
    const done = wrap(EditorSelection.range(target.from, target.to));
    // The cursor stays at its letter (or after the word), so typing goes on rather than over the word.
    const added = done.range.from > target.from ? after.length : 0;
    const head = range.head >= target.to ? done.range.to + added : done.range.from + Math.max(range.head - target.from, 0);
    return { changes: done.changes, range: EditorSelection.cursor(head) };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: 'input.format' }));
  view.focus();
}

function selectedLines(view: EditorView) {
  const { state } = view;
  const lines = new Set<number>();
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    // A selection ending at the very start of a line (as a triple-click selects) doesn't take that line.
    const end = state.doc.lineAt(r.to);
    const b = !r.empty && r.to === end.from && end.number > a ? end.number - 1 : end.number;
    for (let n = a; n <= b; n++) lines.add(n);
  }
  return [...lines].sort((x, y) => x - y).map((n) => state.doc.line(n));
}

// Group 1: a quote's "> " markers (kept: a list in a callout stays in it) and the indent; then the marker.
const MARKER_RE = /^((?:[ \t]*>)*[ \t]*)(?:(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\][ \t]|[-*+][ \t]|\d+[.)][ \t])?/;

export type LineKind = 'bullet' | 'number' | 'task' | 'quote';

export function toggleLinePrefix(view: EditorView, kind: LineKind) {
  const lines = selectedLines(view);
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  const apply = () => {
    const set = view.state.changes(changes);
    // A cursor where the marker goes in (an empty line, a line's start) ends up after it, ready to type.
    view.dispatch({ changes: set, selection: view.state.selection.map(set, 1), scrollIntoView: true, userEvent: 'input.format' });
    view.focus();
  };
  if (kind === 'quote') {
    for (const line of lines) {
      const m = /^\s{0,3}>\s?/.exec(line.text);
      if (m) changes.push({ from: line.from, to: line.from + m[0].length, insert: '' });
      else changes.push({ from: line.from, to: line.from, insert: '> ' });
    }
    return apply();
  }
  const parsed = lines.map((line) => {
    const m = MARKER_RE.exec(line.text)!;
    const indent = m[1];
    const marker = m[0].slice(indent.length);
    const isTask = /^(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\][ \t]/.test(marker);
    const isBullet = !isTask && /^[-*+]\s/.test(marker);
    const isNumber = !isTask && /^\d+[.)]\s/.test(marker);
    const already = (kind === 'task' && isTask) || (kind === 'bullet' && isBullet) || (kind === 'number' && isNumber);
    return { line, indent, marker, already };
  });
  // Every selected line becomes that kind of list, extending one that's there; only when all of them
  // are already does it go (as Ctrl/⌘ Enter treats a mixed selection).
  const remove = parsed.every((p) => p.already);
  let n = 1;
  for (const { line, indent, marker, already } of parsed) {
    const from = line.from + indent.length;
    const to = from + marker.length;
    if (remove) changes.push({ from, to, insert: '' });
    else if (kind === 'number') changes.push({ from, to, insert: `${n++}. ` });
    // A task keeps its tick, a bullet its own marker.
    else if (!already) changes.push({ from, to, insert: kind === 'task' ? '- [ ] ' : '- ' });
  }
  apply();
}

/** Whether `pos` is in a code block (fenced or indented), where a line of code mustn't become a task. */
function inCodeBlock(view: EditorView, pos: number): boolean {
  for (let n: ReturnType<ReturnType<typeof syntaxTree>['resolveInner']> | null = syntaxTree(view.state).resolveInner(pos, 1); n; n = n.parent) {
    if (n.name === 'FencedCode' || n.name === 'CodeBlock') return true;
  }
  return false;
}

/**
 * Ctrl/⌘ Enter: ticks the tasks on the selected lines (or unticks them, when all are ticked already);
 * lines with no task become tasks.
 */
export function toggleTask(view: EditorView): boolean {
  const lines = selectedLines(view);
  const tasks = lines.filter((l) => BOX.test(l.text));
  if (!tasks.length) {
    // In code, Ctrl/⌘ Enter does what it does anywhere else (a new line below), rather than make a task.
    if (inCodeBlock(view, view.state.selection.main.head)) return false;
    toggleLinePrefix(view, 'task');
    return true;
  }
  const tick = tasks.some((l) => BOX.exec(l.text)![3] === ' ');
  const today = todayIso();
  // Only the tasks that change: one already ticked keeps its own "x" or "X". Each is dated, and a
  // repeating one gets its next one above it (see tickTaskLine).
  const changes = tasks
    .filter((l) => (BOX.exec(l.text)![3] === ' ') === tick)
    .flatMap((l) => {
      const { line, next } = tickTaskLine(l.text, tick, today);
      if (line === l.text && next === null) {
        const at = l.from + BOX.exec(l.text)![1].length;
        return [{ from: at, to: at + 1, insert: tick ? 'x' : ' ' }];
      }
      // Only what differs on the line, the box and then what follows it (a date added or taken off at
      // the end), so the cursor keeps its place on it; a repeating task's next one goes in above, the
      // cursor staying with the task ticked.
      const box = BOX.exec(l.text)![1].length;
      const own: Array<{ from: number; to?: number; insert: string }> = [];
      if (line.slice(0, box) !== l.text.slice(0, box)) own.push({ from: l.from, to: l.to, insert: line });
      else {
        if (line[box] !== l.text[box]) own.push({ from: l.from + box, to: l.from + box + 1, insert: line[box] });
        const was = l.text.slice(box + 1);
        const now = line.slice(box + 1);
        let a = 0;
        while (a < was.length && a < now.length && was[a] === now[a]) a++;
        let b = 0;
        while (b < was.length - a && b < now.length - a && was[was.length - 1 - b] === now[now.length - 1 - b]) b++;
        if (a < was.length - b || a < now.length - b) own.push({ from: l.from + box + 1 + a, to: l.to - b, insert: now.slice(a, now.length - b) });
      }
      return next === null ? own : [{ from: l.from, insert: `${next}\n` }, ...own];
    });
  view.dispatch({ changes, userEvent: 'input.format' });
  view.focus();
  return true;
}

// A line's quote markers, taken whole (a lookahead isn't backtracked into).
const QUOTE_PREFIX = /^(?=((?:[ \t]*>[ \t]?)*))\1/;

export function setHeading(view: EditorView, level: number) {
  const lines = selectedLines(view);
  const parsed = lines.map((line) => {
    // A heading in a quote or callout stays in it: "> ## Next steps", not "## > Next steps".
    const quote = QUOTE_PREFIX.exec(line.text)![1];
    const rest = line.text.slice(quote.length);
    const m = /^(#{1,6})\s+/.exec(rest);
    return { line, quote, rest, m, current: m ? m[1].length : 0 };
  });
  // Several lines all become the heading, unless every one is already (then they're text again).
  const content = parsed.filter((p) => p.rest.trim() || parsed.length === 1);
  const off = level === 0 || content.every((p) => p.current === level);
  const changes = content.map(({ line, quote, rest, m }) => {
    let strip = m ? m[0].length : 0;
    const insert = off ? '' : `${'#'.repeat(level)} `;
    // A list item or task made a heading stops being one (as in Google Docs), rather than "## - [ ] …".
    if (!m && insert) strip = /^\s*(?:[-*+]\s\[[ xX]\]\s|[-*+]\s|\d+[.)]\s)?/.exec(rest)![0].length;
    const from = line.from + quote.length;
    return { from, to: from + strip, insert };
  });
  view.dispatch({ changes, scrollIntoView: true, userEvent: 'input.format' });
  view.focus();
}

/** Insert a block on its own lines, with blank lines around it. */
export function insertBlock(view: EditorView, block: string, select?: [number, number]) {
  const { state } = view;
  const sel = state.selection.main;
  const line = state.doc.lineAt(sel.head);
  let from: number;
  let to: number;
  if (line.text.trim() === '') {
    from = line.from;
    to = line.to;
  } else {
    from = to = line.to;
  }
  const before = state.sliceDoc(0, from);
  const after = state.sliceDoc(to);
  const lead = before.length === 0 || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const trail = after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : after.length ? '\n\n' : '\n';
  const insert = lead + block + trail;
  const base = from + lead.length;
  const selection = select
    ? EditorSelection.range(base + select[0], base + select[1])
    : EditorSelection.cursor(base + block.length);
  view.dispatch({ changes: { from, to, insert }, selection, scrollIntoView: true, userEvent: 'input' });
  view.focus();
}

export function insertText(view: EditorView, text: string, cursorOffset?: number) {
  const sel = view.state.selection.main;
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert: text },
    selection: { anchor: sel.from + (cursorOffset ?? text.length) },
    scrollIntoView: true,
    userEvent: 'input',
  });
  view.focus();
}

export function insertLink(view: EditorView) {
  const sel = view.state.selection.main;
  const text = view.state.sliceDoc(sel.from, sel.to);
  if (/^https?:\/\/\S+$/.test(text)) {
    const insert = `[link text](${text})`;
    view.dispatch({ changes: { from: sel.from, to: sel.to, insert }, selection: { anchor: sel.from + 1, head: sel.from + 10 } });
  } else {
    const label = text || 'link text';
    const insert = `[${label}](https://)`;
    const urlStart = sel.from + label.length + 3;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: text ? { anchor: urlStart, head: urlStart + 8 } : { anchor: sel.from + 1, head: sel.from + 1 + label.length },
    });
  }
  view.focus();
}

export function insertTable(view: EditorView) {
  insertBlock(view, '| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n|     |     |     |\n|     |     |     |', [2, 10]);
}

/** The table the cursor is in (found as live preview finds them), or null; one cursor only. */
function tableAtCursor(state: EditorState) {
  if (state.selection.ranges.length > 1) return null;
  const doc = state.doc;
  const line = doc.lineAt(state.selection.main.head);
  if (!line.text.trim()) return null;
  const md = doc.toString();
  const table = findTables(md, findMathBlocks(md)).find((t) => line.number >= t.start && line.number <= t.end);
  return table ? { table, line } : null;
}

/**
 * Tab and Shift Tab in a table: to the next or previous cell (the end of its text), row after row,
 * stepping over the delimiter row. Tab in the last cell adds a row. Outside a table they do nothing
 * here (false), so Tab indents as usual.
 */
export function moveTableCell(view: EditorView, dir: 1 | -1): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const at = tableAtCursor(state);
  if (!at) return false;
  const { table, line } = at;
  const doc = state.doc;
  // The rows a cell can be in: the header, then the body (the delimiter row has none).
  const rows = [table.start];
  for (let n = table.start + 2; n <= table.end; n++) rows.push(n);
  const go = (lineNo: number, index: number) => {
    const l = doc.line(lineNo);
    const cells = tableCells(l.text);
    const cell = cells[index < 0 ? cells.length - 1 : Math.min(index, cells.length - 1)];
    view.dispatch({ selection: { anchor: l.from + cellCaret(cell) }, scrollIntoView: true, userEvent: 'select' });
    return true;
  };
  const addRow = () => {
    const last = doc.line(table.end);
    const row = emptyRow(tableCells(doc.line(table.start).text).length);
    view.dispatch({
      changes: { from: last.to, insert: `\n${row}` },
      selection: { anchor: last.to + 1 + cellCaret(tableCells(row)[0]) },
      scrollIntoView: true,
      userEvent: 'input',
    });
    return true;
  };
  if (line.number === table.start + 1) {
    if (dir < 0) return go(table.start, -1);
    return rows.length > 1 ? go(rows[1], 0) : addRow();
  }
  const r = rows.indexOf(line.number);
  const count = tableCells(line.text).length;
  const c = cellIndexAt(line.text, state.selection.main.head - line.from);
  if (dir > 0) {
    if (c + 1 < count) return go(line.number, c + 1);
    return r + 1 < rows.length ? go(rows[r + 1], 0) : addRow();
  }
  if (c > 0) return go(line.number, c - 1);
  if (r > 0) return go(rows[r - 1], -1);
  // The first cell: stay put rather than outdent the header.
  return true;
}

/** A list item's line: its indent, its marker ("-", "1." …) and the space after it. */
const LIST_ITEM = /^(\s*)([-+*]|\d{1,9}[.)])([ \t]+)/;
const widthOf = (indent: string) => indent.replace(/\t/g, '    ').length;

/**
 * Tab and Shift Tab on a list item: in under the item above, as far as its text starts (two spaces
 * under "- ", three under "1. ", which CommonMark needs to see the item as nested), or back out to
 * its parent's place. False anywhere else (and on a first item, which has nothing to go under), so
 * Tab indents as usual there.
 */
export function indentListItem(view: EditorView, dir: 1 | -1): boolean {
  const { state } = view;
  if (state.readOnly || state.selection.ranges.length > 1) return false;
  const sel = state.selection.main;
  const doc = state.doc;
  const line = doc.lineAt(sel.head);
  if (doc.lineAt(sel.anchor).number !== line.number) return false;
  const item = LIST_ITEM.exec(line.text);
  if (!item) return false;
  const indent = widthOf(item[1]);
  let target = -1;
  // The items above, back to where the list starts (a blank line followed by text that isn't in it).
  for (let n = line.number - 1; n >= 1 && line.number - n < 500; n--) {
    const text = doc.line(n).text;
    const above = LIST_ITEM.exec(text);
    if (!above) {
      if (!text.trim() || /^\s/.test(text)) continue;
      break;
    }
    const at = widthOf(above[1]);
    if (dir > 0 && at === indent) {
      target = at + above[2].length + above[3].length;
      break;
    }
    if (dir < 0 && at < indent) {
      target = at;
      break;
    }
    if (dir > 0 && at < indent) break;
  }
  if (target < 0) return false;
  if (target === indent) return true;
  // A numbered list can only start inside another item's text as "1." (CommonMark), so an item that
  // becomes the first of a new, deeper list is numbered 1. Later numbers don't matter to how it reads.
  let marker = item[2];
  if (dir > 0 && /\d/.test(marker)) {
    let first = true;
    for (let n = line.number - 1; n >= 1 && line.number - n < 500; n--) {
      const above = LIST_ITEM.exec(doc.line(n).text);
      if (!above) continue;
      const at = widthOf(above[1]);
      if (at === target) first = false;
      if (at <= target) break;
    }
    if (first) marker = `1${marker.slice(-1)}`;
  }
  const insert = ' '.repeat(target) + marker;
  const delta = insert.length - (item[1].length + item[2].length);
  view.dispatch({
    changes: { from: line.from, to: line.from + item[1].length + item[2].length, insert },
    selection: { anchor: Math.max(line.from, sel.anchor + delta), head: Math.max(line.from, sel.head + delta) },
    userEvent: dir > 0 ? 'input.indent' : 'delete.dedent',
  });
  return true;
}

export function insertCodeBlock(view: EditorView) {
  const sel = view.state.selection.main;
  const text = view.state.sliceDoc(sel.from, sel.to);
  if (text && !text.includes('\n')) {
    toggleWrap(view, '`');
    return;
  }
  if (text) {
    // Whole lines: a fence only counts as one on a line of its own.
    const { doc } = view.state;
    const from = doc.lineAt(sel.from).from;
    const to = doc.lineAt(text.endsWith('\n') ? sel.to - 1 : sel.to).to;
    view.dispatch({ changes: { from, to, insert: `\`\`\`\n${doc.sliceString(from, to)}\n\`\`\`` } });
    view.focus();
    return;
  }
  insertBlock(view, '```\n\n```', [4, 4]);
}

export function insertFootnote(view: EditorView) {
  const doc = view.state.doc.toString();
  let n = 1;
  while (doc.includes(`[^${n}]`)) n++;
  const sel = view.state.selection.main;
  const ref = `[^${n}]`;
  const def = `${doc.endsWith('\n') ? '' : '\n'}\n[^${n}]: `;
  view.dispatch({
    changes: [
      { from: sel.to, insert: ref },
      { from: doc.length, insert: def },
    ],
    selection: { anchor: doc.length + ref.length + def.length },
    scrollIntoView: true,
  });
  view.focus();
}
