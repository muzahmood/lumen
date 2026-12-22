/**
 * Where a note's tables are, and their cells, for the editor: live preview draws each table as reading
 * view does while the cursor is elsewhere, and Tab moves between cells while it's in one. The rules are
 * markdown-it's (which renders reading view), so a table is a table in both:
 *
 * - A header row with a pipe, then a delimiter row (`| --- | :---: |`) with as many cells as the header.
 * - Rows go on until a blank line or the start of another block (a heading, list, quote, fence or
 *   rule), so a line without pipes right under a table is a row of it, as GFM has it.
 * - Cells are split at pipes, except escaped ones (`\|`), also inside `code` (as GFM splits them).
 * - Code (as reading view reads it, in lists and quotes too) and display maths are stepped over, and
 *   so is anything inside a quote.
 */
import { linesOutsideCode } from '../../shared/noteText';

export interface TableBlock {
  /** 1-based line numbers of the header row and of the last row. */
  start: number;
  end: number;
}

export interface TableCell {
  /** Offsets within the line of the cell's text, spaces around it left out. */
  from: number;
  to: number;
  /** Offsets of everything between its pipes, spaces included. */
  segFrom: number;
  segTo: number;
}

/** A delimiter row's cell: dashes, with a colon at either end for the alignment. */
const DELIM_CELL = /^:?-+:?$/;
/** Lines that start a block of their own, so end a table above them (markdown-it's terminators). */
const BLOCK_START = /^\s{0,3}(?:#{1,6}(?:\s|$)|>|[-+*](?:\s|$)|\d{1,9}[.)](?:\s|$)|`{3,}|~{3,}|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$)/;

/** Whether `pos` in `text` is an unescaped pipe. */
const isPipe = (text: string, pos: number) => text.charCodeAt(pos) === 124 && text.charCodeAt(pos - 1) !== 92;

/** The cells of a table row, split as reading view splits them. */
export function tableCells(text: string): TableCell[] {
  const segs: Array<[number, number]> = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (isPipe(text, i)) {
      segs.push([start, i]);
      start = i + 1;
    }
  }
  segs.push([start, text.length]);
  // A pipe at either end of the row only closes it off; it doesn't add a cell.
  const lead = text.length - text.trimStart().length;
  const trail = text.trimEnd().length - 1;
  if (segs.length > 1 && isPipe(text, lead)) segs.shift();
  if (segs.length > 1 && trail > lead && isPipe(text, trail)) segs.pop();
  return segs.map(([segFrom, segTo]) => {
    let from = segFrom;
    let to = segTo;
    while (from < to && (text[from] === ' ' || text[from] === '\t')) from++;
    while (to > from && (text[to - 1] === ' ' || text[to - 1] === '\t')) to--;
    return { from, to, segFrom, segTo };
  });
}

/** A delimiter row's cell count, or 0 when `text` isn't one. */
function delimiterCells(text: string): number {
  const t = text.trim();
  // Begins like a table's delimiter row, and isn't a list item ("- foo") or a rule ("---" has no pipe).
  if (!t.includes('|') || !/^[|:-]/.test(t)) return 0;
  const cells = tableCells(text);
  for (const c of cells) {
    if (!DELIM_CELL.test(text.slice(c.from, c.to))) return 0;
  }
  return cells.length;
}

const indent = (text: string) => {
  let n = 0;
  for (const ch of text) {
    if (ch === ' ') n++;
    else if (ch === '\t') n += 4 - (n % 4);
    else break;
  }
  return n;
};

/** Whether line `n` (with `lineAt(n + 1)` the next) starts a table. */
function startsTable(lineAt: (n: number) => string, n: number, lines: number): boolean {
  if (n >= lines) return false;
  const head = lineAt(n);
  // The table rule comes first in markdown-it, so even "- a | b" or "# a | b" heads a table.
  if (!head.includes('|') || indent(head) > 3 || /^\s*>/.test(head)) return false;
  const delim = lineAt(n + 1);
  if (indent(delim) > 3) return false;
  const count = delimiterCells(delim);
  return count > 0 && count === tableCells(head).length;
}

/**
 * Every table in a note (lines 1-based), top to bottom. `skip` lists blocks that can't hold one
 * (display maths), as 1-based line ranges in order.
 */
export function findTables(md: string, skip: ReadonlyArray<{ start: number; end: number }> = []): TableBlock[] {
  const all = md.split('\n');
  const lineAt = (n: number) => all[n - 1];
  const lines = all.length;
  const outside: boolean[] = [];
  linesOutsideCode(md, (_line, i) => (outside[i + 1] = true));
  const out: TableBlock[] = [];
  let k = 0;
  for (let n = 1; n < lines; n++) {
    while (k < skip.length && skip[k].end < n) k++;
    if (k < skip.length && skip[k].start <= n) {
      n = skip[k].end;
      continue;
    }
    if (!outside[n] || !startsTable(lineAt, n, lines)) continue;
    let end = n + 1;
    while (end < lines) {
      const next = lineAt(end + 1);
      if (!next.trim() || BLOCK_START.test(next) || indent(next) > 3) break;
      end++;
    }
    out.push({ start: n, end });
    n = end;
  }
  return out;
}

/** Which cell of a row offset `col` is in: the pipes before it, less one at the start of the row. */
export function cellIndexAt(text: string, col: number): number {
  const cells = tableCells(text);
  for (let i = 0; i < cells.length; i++) {
    if (col <= cells[i].segTo) return i;
  }
  return cells.length - 1;
}

/** Where the cursor goes in a cell: after its text, or inside an empty one (past one space). */
export function cellCaret(cell: TableCell): number {
  if (cell.to > cell.from) return cell.to;
  return Math.min(cell.segFrom + 1, cell.segTo);
}

/** An empty row for a table with `cols` columns. */
export const emptyRow = (cols: number) => `|${'  |'.repeat(Math.max(1, cols))}`;
