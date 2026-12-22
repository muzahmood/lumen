// Shared by the Worker (plaintext notes) and the app (encrypted notes, whose text the Worker never sees).

import { isMediaAddress, UNSHOWN_ADDRESS } from './media';

/** Not a picture: video, audio, or a file no browser shows (see media.ts). */
const notPicture = (src: string) => isMediaAddress(src) || UNSHOWN_ADDRESS.test(src);

export function cleanTitle(value: unknown): string {
  if (typeof value !== 'string') return '';
  return cutAt(value.replace(/[\r\n\t]+/g, ' ').trim(), 300);
}

export function cleanTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    // Spaces around the tag (and around a leading #) are dropped, not made into dashes: " #job" is "job".
    const tag = cutAt(raw.trim().replace(/^#+/, '').trim().replace(/\s+/g, '-'), 60);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 40) break;
  }
  return out;
}

// These run in the Worker on every save under a few-ms CPU limit, so every pattern must stay linear: bracket
// contents exclude the opener too, so a scan stops at the next one; line starts use [ \t], not \s (with the
// m flag \s* runs across blank lines, rescanning them from every line).
const IMAGE_RE = /!\[[^[\]]*\]\([^()]*\)/g;
const LINK_RE = /\[([^[\]]*)\]\([^()]*\)/g;

/* ------------------------------------------------- math as plain text --- */

const TEX_SYMBOLS: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ',
  iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ',
  phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω', times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', le: '≤', leq: '≤',
  ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡', sim: '∼', propto: '∝', infty: '∞', partial: '∂',
  nabla: '∇', sum: '∑', prod: '∏', int: '∫', oint: '∮', to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒',
  Leftarrow: '⇐', leftrightarrow: '↔', iff: '⇔', implies: '⇒', mapsto: '↦', in: '∈', notin: '∉', subset: '⊂',
  subseteq: '⊆', supset: '⊃', cup: '∪', cap: '∩', emptyset: '∅', forall: '∀', exists: '∃', neg: '¬', land: '∧',
  lor: '∨', ldots: '…', cdots: '⋯', dots: '…', circ: '∘', angle: '∠', perp: '⊥', parallel: '∥', degree: '°',
};
const SUPERSCRIPT: Record<string, string> = {
  0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', n: 'ⁿ', i: 'ⁱ',
};
const SUBSCRIPT: Record<string, string> = {
  0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
};

/** A raised or lowered part as small characters where Unicode has them all, else as ^(…) or _(…). */
function script(text: string, map: Record<string, string>, mark: string): string {
  const chars = [...text];
  if (chars.length && chars.every((c) => map[c])) return chars.map((c) => map[c]).join('');
  return chars.length === 1 ? `${mark}${text}` : `${mark}(${text})`;
}

/** A formula's TeX as readable plain text for list previews: "e^{i\pi}" reads "e^(iπ)", "x^2" reads "x²". */
export function texToText(tex: string): string {
  const simple = (s: string) => (/^[\p{L}\p{N}.]+$/u.test(s) ? s : `(${s})`);
  // Innermost first, a few levels deep: a root inside a fraction, or a fraction inside a root.
  let spelled = tex;
  for (let depth = 0; depth < 4; depth++) {
    const next = spelled
      .replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, (_m, a: string, b: string) => `${simple(a)}/${simple(b)}`)
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, (_m, a: string) => `√${simple(a)}`);
    if (next === spelled) break;
    spelled = next;
  }
  return spelled
    .replace(/\\(?:mathrm|mathbf|mathit|mathcal|mathbb|text|textbf|textit|operatorname)\s*\{([^{}]*)\}/g, '$1')
    .replace(/\\(?:left|right|displaystyle)\b/g, '')
    .replace(/\\([A-Za-z]+)/g, (_m: string, name: string) => TEX_SYMBOLS[name] ?? name)
    .replace(/\\[,;:! ]/g, ' ')
    .replace(/\^\{([^{}]*)\}|\^([^\s{}])/g, (_m, group: string | undefined, one: string | undefined) => script(group ?? one ?? '', SUPERSCRIPT, '^'))
    .replace(/_\{([^{}]*)\}|_([^\s{}])/g, (_m, group: string | undefined, one: string | undefined) => script(group ?? one ?? '', SUBSCRIPT, '_'))
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** `$…$` inline math, by the same rules as reading view (a "$5 and $10" stays text). */
const INLINE_MATH = /(^|[^\\$\w])\$(?=\S)([^$\n]*?\S)\$(?![\w$])/g;

/** At most `n` UTF-16 units of `s`, never ending on the first half of an emoji (or other surrogate pair). */
export function cutAt(s: string, n: number): string {
  if (s.length <= n) return s;
  const last = s.charCodeAt(n - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? n - 1 : n);
}

/** An HTML tag (not "x < 5 and y > 3") or comment; an unclosed comment runs to the end, so it's scanned once. */
const HTML_TAG = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>|<!--[\s\S]*?(?:-->|$)/g;

/** Plain-text preview of a Markdown body, used in note lists. */
export function makeExcerpt(md: string): string {
  const text = md
    .slice(0, 6000)
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    // Tables by their cells: no delimiter row, cells apart (an escaped \| is a pipe in a cell).
    .replace(/^[ \t]*\|[ \t|:-]+$/gm, ' ')
    .replace(/^[ \t]*\|.*$/gm, (row) => row.replace(/\\\|/g, '\u0000').replace(/\|/g, ' ').replace(/\u0000/g, '|'))
    .replace(INLINE_MATH, (_m, before: string, tex: string) => `${before}${texToText(tex)}`)
    .replace(IMAGE_RE, ' ')
    .replace(LINK_RE, '$1')
    .replace(/\[\[([^[\]|#]*)(?:#[^[\]|]*)?(?:\|([^[\]]*))?\]\]/g, (_m, a: string, b?: string) => b || a);
  return cutAt(
    outsideInlineCode(text, (part) => part.replace(HTML_TAG, ' '))
      .replace(/^[ \t]{0,3}>[ \t]*\[![^[\]\n]*\][+-]?/gm, '')
      // List and quote markers, however many a line starts with ("> - [ ] a task in a quote").
      .replace(/^[ \t]{0,3}(?:(?:#{1,6}|>|[-*+]|\d+[.)])[ \t]+)+/gm, '')
      .replace(/^[ \t]{0,3}>/gm, '')
      .replace(/\[[ xX]\]\s/g, '')
      .replace(/^[ \t]*[-*_]{3,}[ \t]*$/gm, ' ')
      .replace(/(\*\*|__|~~|==|`)/g, '')
      // Single-star or underscore emphasis around words, not a star or underscore used as text.
      .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/gm, '$1$2')
      // Backslash escapes, last: "\*" stays a star.
      .replace(/\\([!-/:-@[-`{-~])/g, '$1')
      .replace(/\s+/g, ' ')
      .trim(),
    240,
  );
}

/* ----------------------------------------------------- outside code --- */

// `fn` applied outside code spans, as CommonMark reads them (a span closes at the next run of exactly as many
// backticks). Linear: each length's runs are walked once, so unmatched backticks can't make it slow.
function outsideInlineCode(text: string, fn: (part: string) => string, code: (part: string) => string = (part) => part): string {
  const runs: Array<[number, number]> = [];
  for (let i = text.indexOf('`'); i !== -1; ) {
    let j = i;
    while (text.charCodeAt(j) === 96) j++;
    runs.push([i, j - i]);
    i = text.indexOf('`', j);
  }
  if (!runs.length) return fn(text);
  const byLength = new Map<number, number[]>();
  runs.forEach(([, length], index) => {
    const list = byLength.get(length);
    if (list) list.push(index);
    else byLength.set(length, [index]);
  });
  const next = new Map<number, number>();
  let out = '';
  let plainStart = 0;
  let r = 0;
  while (r < runs.length) {
    const [start, length] = runs[r];
    const list = byLength.get(length)!;
    let p = next.get(length) ?? 0;
    while (p < list.length && list[p] <= r) p++;
    next.set(length, p);
    // No closing run: these backticks are just text.
    if (p >= list.length) {
      r++;
      continue;
    }
    const closeAt = runs[list[p]][0];
    out += fn(text.slice(plainStart, start)) + code(text.slice(start, closeAt + length));
    plainStart = closeAt + length;
    r = list[p] + 1;
  }
  return out + fn(text.slice(plainStart));
}

const same = (part: string) => part;

/** `fn` applied outside fenced code and code spans; `code` (default: unchanged) to the code, fences and backticks included. */
export function outsideCode(src: string, fn: (part: string) => string, code: (part: string) => string = same): string {
  const out: string[] = [];
  eachOutsideCode(src, fn, code, out);
  return out.join('\n');
}

/** outsideCode's pass over the note, gathering what `fn` and `code` return in `out` (proseOnly needs none of it). */
function eachOutsideCode(src: string, fn: (part: string) => string, code: (part: string) => string, out: string[] | null) {
  // The paragraph being gathered is src from `from` to `to` (whole lines); `from` is -1 while there's none.
  let from = -1;
  let to = 0;
  let fence: string | null = null;
  let fenceDepth = 0;
  const flush = () => {
    if (from >= 0) {
      const done = outsideInlineCode(src.slice(from, to), fn, code);
      out?.push(done);
    }
    from = -1;
  };
  const gather = (start: number, end: number) => {
    if (from < 0) from = start;
    to = end;
  };
  for (let start = 0, end = 0; start <= src.length; start = end + 1) {
    end = src.indexOf('\n', start);
    if (end === -1) end = src.length;
    const first = src.charCodeAt(start);
    // Fast path: a line not starting with a space, ">", "#", ` or ~ is text (unless in an unquoted fence).
    if (first > 32 && first < 128 && first !== 62 && first !== 35 && first !== 96 && first !== 126 && !(fence && fenceDepth === 0)) {
      // A fence in a quote ends at a line outside the quote.
      fence = null;
      gather(start, end);
      continue;
    }
    const line = src.slice(start, end);
    // Fences are read loosely (in a quote or callout, under a list item, at any indent): in doubt it's code,
    // so renaming a note leaves a link alone rather than rewriting code.
    let depth = 0;
    let inner = line;
    const lead = line.charCodeAt(0);
    // Only a line starting with a space, a tab or ">" can have quote markers (most lines don't).
    if (lead === 62 || lead === 32 || lead === 9) {
      const quote = QUOTE_PREFIX.exec(line)![1];
      depth = quote.split('>').length - 1;
      inner = line.slice(quote.length);
    }
    if (fence && depth < fenceDepth) fence = null;
    if (fence) {
      const done = code(line);
      out?.push(done);
      const close = FENCE_CLOSE.exec(inner);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const mark = firstMark(inner);
    const open = mark === 96 || mark === 126 ? FENCE_OPEN.exec(inner) : null;
    if (open) {
      flush();
      fence = open[1] ?? open[2];
      fenceDepth = depth;
      const done = code(line);
      out?.push(done);
      continue;
    }
    // A code span can't reach past its paragraph (a blank line or a heading), so a lone backtick can't pair
    // with one paragraphs later and hide the links between.
    if ((lead === 35 || lead === 32) && /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) {
      flush();
      gather(start, end);
      flush();
      continue;
    }
    gather(start, end);
    if (!line.trim()) flush();
  }
  flush();
}

/** The note's Markdown with code (fenced blocks and code spans) left out. */
function proseOnly(md: string): string {
  const parts: string[] = [];
  eachOutsideCode(
    md,
    (part) => {
      parts.push(part);
      return part;
    },
    same,
    null,
  );
  return parts.join('\n');
}

/** The notes a note links to: by id (`/note/<id>` links) and by title (`[[Title]]`, lower case). */
export interface NoteLinks {
  n: string[];
  w: string[];
}

/** Kept in encrypted notes' previews (backlinks from the list alone), so capped to fit the server's size limit. */
export function makeLinks(source: string): NoteLinks {
  const md = proseOnly(source);
  const ids = new Set<string>();
  for (const m of md.matchAll(/\/note\/([A-Za-z0-9_-]{6,64})/g)) {
    ids.add(m[1]);
    if (ids.size >= 500) break;
  }
  const titles = new Set<string>();
  let chars = 0;
  // [[Title]], [[Title|alias]] and [[Title#Heading]]: the target is what comes before | or #.
  for (const m of md.matchAll(/\[\[([^[\]|#\n]{1,300})(?:[|#][^[\]\n]*)?\]\]/g)) {
    const title = m[1].trim().toLowerCase();
    if (!title || titles.has(title)) continue;
    chars += title.length;
    if (titles.size >= 500 || chars > 40_000) break;
    titles.add(title);
  }
  return { n: [...ids], w: [...titles] };
}

// Quote markers ("> > ") parse only one way, so many of them fail fast instead of backtracking exponentially.
const TASK_BOX = /^(?:[ \t]*>)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[([ xX])\](?:[ \t]|$)/;
/** A line's quote markers, taken whole (a lookahead isn't backtracked into), so many of them fail fast. */
const QUOTE_PREFIX = /^(?=((?:[ \t]*>[ \t]?)*))\1/;
/** A fence's opening line; backticks with more later on the line are inline code (```npm i```), not a fence. */
const FENCE_OPEN = /^[ \t]*(?:(`{3,})(?![^\n]*`)|(~{3,}))/;
/** A line that can close a fence: one opened with no more of the same character. */
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})\s*$/;

// The line reading below runs on every line in the Worker on every save, so it reads characters, not patterns.

function skipBlank(s: string, from: number): number {
  let i = from;
  while (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9) i++;
  return i;
}

/** The first character of a line that isn't a space or a tab, as a character code (NaN on a blank line). */
const firstMark = (s: string) => s.charCodeAt(skipBlank(s, 0));

/** The column reached from `col` across the spaces and tabs from `from` to `to` (a tab reaches the next multiple of four). */
function columnAfter(s: string, from: number, to: number, col: number): number {
  let c = col;
  for (let i = from; i < to; i++) c = s.charCodeAt(i) === 9 ? c + 4 - (c % 4) : c + 1;
  return c;
}

/** A space, a tab, or the end of the line. */
const endsWord = (s: string, i: number) => i >= s.length || s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9;

/** Where a list item's marker at `at` ends (a bullet, or a number of up to nine digits with "." or ")"), or -1 for none. */
function listMarkerEnd(s: string, at: number): number {
  const c = s.charCodeAt(at);
  let end = at + 1;
  if (c !== 45 && c !== 42 && c !== 43) {
    let j = at;
    while (j - at < 9 && s.charCodeAt(j) >= 48 && s.charCodeAt(j) <= 57) j++;
    const after = s.charCodeAt(j);
    if (j === at || (after !== 46 && after !== 41)) return -1;
    end = j + 1;
  }
  return endsWord(s, end) ? end : -1;
}

/** A thematic break from `at` to the end ("---", "* * *"), which isn't a list item even where it starts like one. */
function isBreak(s: string, at: number): boolean {
  const c = s.charCodeAt(at);
  if (c !== 45 && c !== 42 && c !== 95) return false;
  let n = 0;
  for (let i = at; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === c) n++;
    else if (ch !== 32 && ch !== 9) return false;
  }
  return n >= 3;
}

function isHeading(s: string, at: number): boolean {
  let j = at;
  while (s.charCodeAt(j) === 35) j++;
  return j > at && j - at <= 6 && endsWord(s, j);
}

/** A fenced block: its info string, its opening line and last line, and whether that last line is its closing fence. */
export type FenceFn = (info: string, start: number, end: number, closed: boolean) => void;

/**
 * Calls `fn` for each line outside code and `fence` for each fenced block, exactly as reading view
 * (markdown-it) reads them: the Tasks view ticks a task by editing its line, so code must never count.
 * `line` comes without a Windows "\r" (`raw` keeps it).
 */
function eachLine(
  md: string,
  fn: ((line: string, index: number, raw: string) => void) | null,
  fence?: FenceFn,
) {
  const lines = md.split('\n');
  // The open fence's backticks or tildes, its quote depth, its list item's text column (0 outside a list), its line and info string.
  let open: string | null = null;
  let openDepth = 0;
  let openBase = 0;
  let openAt = 0;
  let openInfo = '';
  let depth = 0;
  // Where the text of each list item the line can be inside starts (a column), innermost last.
  let items: number[] = [];
  // The line before was text, which a line indented more carries on rather than starting code.
  let afterText = false;
  const leave = (cols: number) => {
    while (items.length && items[items.length - 1] > cols) items.pop();
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    let d = 0;
    let inner = line;
    const lead = line.charCodeAt(0);
    // Only a line starting with a space, a tab or ">" can have quote markers (most lines don't).
    if (lead === 62 || lead === 32 || lead === 9) {
      const quote = QUOTE_PREFIX.exec(line)![1];
      if (quote) {
        d = quote.split('>').length - 1;
        inner = line.slice(quote.length);
      }
    }
    const at = skipBlank(inner, 0);
    const cols = columnAfter(inner, 0, at, 0);
    if (open !== null) {
      // A fence ends with its quote, or its list item (a non-blank line less indented than the item's text)…
      if (d < openDepth || (at < inner.length && cols < openBase)) {
        open = null;
        fence?.(openInfo, openAt, i - 1, false);
      } else {
        // …or at a line of at least as many of its backticks or tildes, indented less than code would be.
        const close = cols < openBase + 4 ? FENCE_CLOSE.exec(inner) : null;
        if (close && close[1][0] === open[0] && close[1].length >= open.length) {
          open = null;
          fence?.(openInfo, openAt, i, true);
        }
        continue;
      }
    }
    if (d !== depth) {
      // Inside a new quote starts afresh; after one ends, a line right after its text carries it on, not code.
      if (d > depth) afterText = false;
      depth = d;
      items = [];
    }
    if (at === inner.length) {
      // A blank line ends text; an indented code block goes on past it.
      afterText = false;
      fn?.(line, i, raw);
      continue;
    }
    // After a blank line or a block, a line is only inside the list items whose text it reaches…
    if (!afterText) leave(cols);
    if (cols >= (items.length ? items[items.length - 1] : 0) + 4) {
      // …and 4+ columns past the innermost one's text it's indented code, or right after text, that text carried on.
      if (afterText) fn?.(line, i, raw);
      continue;
    }
    const c = inner.charCodeAt(at);
    if (c === 96 || c === 126) {
      const f = FENCE_OPEN.exec(inner);
      if (f) {
        leave(cols);
        open = f[1] ?? f[2];
        openDepth = d;
        openBase = items.length ? items[items.length - 1] : 0;
        openAt = i;
        openInfo = inner.slice(at + open.length);
        afterText = false;
        continue;
      }
    }
    if (isBreak(inner, at)) {
      leave(cols);
      afterText = false;
      fn?.(line, i, raw);
      continue;
    }
    const after = listMarkerEnd(inner, at);
    if (after !== -1) {
      // A list item: inside the items whose text starts no further in than its marker.
      leave(cols);
      const marker = cols + (after - at);
      const textAt = skipBlank(inner, after);
      const textCol = columnAfter(inner, after, textAt, marker);
      const empty = textAt === inner.length;
      // Text five or more columns past the marker is indented code inside the item ("-     [ ] x").
      const code = !empty && textCol - marker > 4;
      // The item's text starts past the 1 to 4 spaces after its marker; otherwise one past the marker.
      items.push(empty || code ? marker + 1 : textCol);
      // A fence as the item's text ("- ```js") opens inside the item.
      const t = inner.charCodeAt(textAt);
      const f = !code && (t === 96 || t === 126) ? FENCE_OPEN.exec(inner.slice(textAt)) : null;
      if (f) {
        open = f[1] ?? f[2];
        openDepth = d;
        openBase = textCol;
        openAt = i;
        openInfo = inner.slice(textAt + open.length);
        afterText = false;
        continue;
      }
      afterText = !empty && !code;
      if (!code) fn?.(line, i, raw);
      continue;
    }
    if (isHeading(inner, at)) {
      leave(cols);
      afterText = false;
    } else {
      afterText = true;
    }
    fn?.(line, i, raw);
  }
  if (open !== null) fence?.(openInfo, openAt, lines.length - 1, false);
}

/** Calls `fn` for each line of `md` outside code, and `fence` for each fenced block, as reading view reads them (see eachLine). */
export function linesOutsideCode(md: string, fn: (line: string, index: number, raw: string) => void, fence?: FenceFn) {
  eachLine(md, fn, fence);
}

/** A fence's info string names a Mermaid diagram (as reading view reads it: its first word). */
const MERMAID_INFO = /^\s*mermaid(?:\s|$)/i;

/**
 * The JSON summary shown in note lists. Runs in the Worker on every save under a few-ms CPU limit, so each
 * part is skipped when the note can't have what it looks for.
 */
export function makeInfo(md: string): string {
  const info: { th?: string; t?: [number, number]; d?: number; dr?: number; im?: number } = {};
  if (md.includes('![')) {
    // At most one path segment after the id, so /api/files/x/../../… can't point the thumbnail elsewhere on the site.
    const thumb = /!\[[^[\]]*\]\((\/api\/(?:files\/[A-Za-z0-9_-]+(?:\/[^\s)/]*)?|drawings\/[A-Za-z0-9_-]+\.svg))\)/g;
    let m: RegExpExecArray | null;
    while ((m = thumb.exec(md))) {
      if (!notPicture(m[1])) {
        info.th = m[1];
        break;
      }
    }
    // Pictures (for has:image): not drawings, video, audio, or examples written in code.
    let images = 0;
    for (const img of proseOnly(md).matchAll(/!\[[^[\]]*\]\(([^()]*)\)/g)) {
      const url = img[1].trim().replace(/^<|>$/g, '').split(/\s/)[0];
      if (url && !url.startsWith('/api/drawings/') && !notPicture(url) && ++images >= 99) break;
    }
    if (images) info.im = images;
  }
  // Tasks (read as the Tasks view reads them, so the counts agree) and Mermaid diagrams, in one pass.
  const boxes = /\[[ xX]\]/.test(md);
  const charts = /mermaid/i.test(md);
  if (boxes || charts) {
    let done = 0;
    let total = 0;
    let diagrams = 0;
    eachLine(
      md,
      boxes
        ? (line) => {
            const m = TASK_BOX.exec(line);
            // An empty box isn't a task until it says something (as the Tasks view reads it).
            if (!m || !line.slice(m[0].length).trim()) return;
            total++;
            if (m[1] !== ' ') done++;
          }
        : null,
      charts
        ? (fenceInfo) => {
            if (MERMAID_INFO.test(fenceInfo)) diagrams++;
          }
        : undefined,
    );
    if (total) info.t = [done, total];
    if (diagrams) info.d = diagrams;
  }
  const drawings = md.includes('/api/drawings/') ? (md.match(/\/api\/drawings\/[A-Za-z0-9_-]+\.svg/g)?.length ?? 0) : 0;
  if (drawings) info.dr = drawings;
  return JSON.stringify(info);
}
