import markdownIt, { type Env, type MarkdownIt, type StateCore, type StateInline, type Token } from 'markdown-it';
import footnote from 'markdown-it-footnote';
// KaTeX itself is passed in below and loads on demand; the plugin's own require of it is stubbed out (vite.config.ts).
import katexPluginModule from '@vscode/markdown-it-katex';
import DOMPurify from 'dompurify';
import type { KatexOptions } from 'katex';
import { isRemoteUrl, keepLinkInPlace, loadsOwnSite } from './htmlSafety';
import { AUDIO_ADDRESS, UNSHOWN_ADDRESS, VIDEO_ADDRESS } from '../../shared/media';
import { loadExtras, loadedHljs, loadedKatex } from './renderExtras';
import { escapeHtml, slugify } from './utils';

type KatexPlugin = (md: MarkdownIt, opts?: Record<string, unknown>) => void;
const katexPlugin = ((katexPluginModule as unknown as { default?: KatexPlugin }).default ??
  katexPluginModule) as unknown as KatexPlugin;

export interface Heading {
  level: number;
  text: string;
  id: string;
  line: number;
}

export interface RenderEnv extends Env {
  resolveTitle?: (title: string) => string | null;
  drawingRevs?: Record<string, number>;
  headings?: Heading[];
  /** Set when maths or code needs KaTeX/highlight.js not yet loaded (renderExtras.ts): render again once it settles. */
  pending?: Promise<void>;
  /** With `pending`: there's maths, shown as TeX for now, so the layout will change once it loads. */
  pendingMath?: boolean;
}

/** What the render under way needed that hadn't loaded yet. */
let missingMath = false;
let missingCode = false;

/** A formula's TeX as typed, until KaTeX has loaded (and if it can't be, offline). */
function pendingMath(tex: string, display: boolean): string {
  const mark = display ? '$$' : '$';
  return `<span class="kb-math-pending">${escapeHtml(mark + tex + mark)}</span>`;
}

const md = markdownIt({ html: true, linkify: true, typographer: true, breaks: true });

// remoteImages 'ask': remote images become click-to-open boxes (loading one tells that site the note was opened), and remote
// video and audio are dropped. imagePolicy.ts makes the browser enforce it too.
let blockRemote = false;

// Encrypted library (assets 'decrypt'): media pointing at an upload or drawing gets data-kb-asset instead of src, so the
// browser never fetches ciphertext; assets.ts decrypts and fills it in.
let decryptAssets = false;
const ASSET_PATH = /^\/api\/(files\/[A-Za-z0-9_-]{6,64}(?:[/?#]|$)|drawings\/[A-Za-z0-9_-]{6,64}\.svg(?:[?#]|$))/;

/** The upload or drawing an address points at on this site (path and query), or null. */
function assetPath(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim(), location.href);
    if (url.origin !== location.origin) return null;
    const path = url.pathname + url.search;
    return ASSET_PATH.test(path) ? path : null;
  } catch {
    return null;
  }
}

/** An upload's address by its id alone (group 1), from one that may go on to name it. */
const FILE_BY_ID = /^(\/api\/files\/[A-Za-z0-9_-]{6,64})(?=[/?#]|$)/;

function deferAsset(el: Element) {
  const tag = el.nodeName;
  // Upload links keep only the id in href, so a middle-click or "Save link as" (which bypass the app) can't send the
  // file's name to the server; the app reads the full address from data-kb-file.
  if (tag === 'A') {
    const path = assetPath(el.getAttribute('href'));
    const byId = path ? FILE_BY_ID.exec(path)?.[1] : undefined;
    if (path && byId && byId !== path) {
      el.setAttribute('data-kb-file', path);
      el.setAttribute('href', byId);
    }
  }
  if (tag !== 'IMG' && tag !== 'VIDEO' && tag !== 'AUDIO') return;
  const path = assetPath(el.getAttribute('src'));
  if (!path) return;
  el.removeAttribute('src');
  el.setAttribute('data-kb-asset', path);
  el.classList.add('kb-asset-pending');
  if (tag === 'VIDEO' || tag === 'AUDIO') el.setAttribute('preload', 'none');
}

function blockRemoteLoads(el: Element) {
  const src = el.getAttribute('src');
  if (!isRemoteUrl(src)) return;
  el.removeAttribute('src');
  if (el.nodeName !== 'IMG') return;
  const host = new URL(src!.trim(), location.href).host;
  const alt = el.getAttribute('alt')?.trim();
  el.setAttribute('data-remote-src', src!);
  el.classList.add('kb-remote');
  el.setAttribute('alt', `${alt ? `${alt}. ` : ''}Image from ${host}: click to open`);
  el.setAttribute('title', `Click to open this image from ${host} in a new tab`);
}

/** The only tags HTML written in a note keeps, bare (Lumen itself writes details and summary, sup, sub and kbd). */
const NOTE_TAGS = new Set(
  'a abbr b blockquote br caption code del details div em hr i ins kbd li mark ol p pre s small span strong sub summary sup table tbody td tfoot th thead tr u ul'.split(' '),
);
// A script or stylesheet with what's in it, a tag as markdown-it reads one, a comment, or any other "<" (then text).
const NOTE_HTML =
  /<(?:script|style)(?=[\s/>])[\s\S]*?(?:<\/(?:script|style)\s*>|$)|<(\/?)([A-Za-z][A-Za-z0-9-]*)((?:\s+[a-zA-Z_:][a-zA-Z0-9:._-]*(?:\s*=\s*(?:[^"'=<>`\x00-\x20]+|'[^']*'|"[^"]*"))?)*)\s*\/?>|<!--[\s\S]*?(?:-->|$)|</gi;
const ATTRIBUTE = /\s+([a-zA-Z_:][a-zA-Z0-9:._-]*)(?:\s*=\s*(?:([^"'=<>`\x00-\x20]+)|'([^']*)'|"([^"]*)"))?/g;

/** HTML from a note as bare tags of NOTE_TAGS, every attribute dropped but a link's href, checked as a Markdown link's is. */
function noteHtml(html: string): string {
  return html.replace(NOTE_HTML, (m, close: string | undefined, name: string | undefined, attrs = '') => {
    const tag = name?.toLowerCase();
    if (!tag || !NOTE_TAGS.has(tag)) return m === '<' ? '&lt;' : '';
    if (tag !== 'a' || close) return `<${close}${tag}>`;
    const written = [...attrs.matchAll(ATTRIBUTE)].find((a) => a[1].toLowerCase() === 'href');
    const href = written ? md.normalizeLink(md.utils.unescapeAll(written[2] ?? written[3] ?? written[4] ?? '')) : '';
    return href && md.validateLink(href) ? `<a href="${escapeHtml(href)}">` : '<a>';
  });
}

md.renderer.rules.html_block = md.renderer.rules.html_inline = (tokens, idx) => noteHtml(tokens[idx].content);
// The renderer's own HTML (tick boxes, callout titles).
md.renderer.rules.kb_html = (tokens, idx) => tokens[idx].content;

const attr = (t: Token, name: string) => {
  const v = t.attrGet(name);
  return v === null ? '' : String(v);
};

/* ------------------------------------------------------------- fences --- */

/** highlight.js output by language and code: a note is rendered again in full on every pause in typing. */
const colourCache = new Map<string, string>();
let colourCacheSize = 0;

function coloured(hljs: NonNullable<ReturnType<typeof loadedHljs>>, code: string, language: string): string | null {
  const key = `${language}\u0000${code}`;
  const hit = colourCache.get(key);
  if (hit !== undefined) {
    colourCache.delete(key);
    colourCache.set(key, hit);
    return hit;
  }
  let html: string;
  try {
    html = hljs.highlight(code, { language, ignoreIllegals: true }).value;
  } catch {
    return null;
  }
  colourCache.set(key, html);
  colourCacheSize += key.length + html.length;
  while (colourCache.size > 300 || colourCacheSize > 2_000_000) {
    const [oldKey, oldHtml] = colourCache.entries().next().value!;
    colourCache.delete(oldKey);
    colourCacheSize -= oldKey.length + oldHtml.length;
  }
  return html;
}

md.renderer.rules.fence = (tokens, idx) => {
  const t = tokens[idx];
  const info = t.info.trim();
  const lang = (info.split(/\s+/)[0] || '').toLowerCase();
  const start = t.map?.[0] ?? -1;
  const end = t.map?.[1] ?? -1;
  const lines = `data-line="${start}" data-line-end="${end}"`;
  if (lang === 'mermaid') {
    // Encoded because the sanitizer drops attribute values containing "-->", which every arrow has.
    return `<div class="kb-mermaid" ${lines} data-src="${encodeURIComponent(t.content)}"><pre class="kb-mermaid-pending">${escapeHtml(
      t.content,
    )}</pre></div>\n`;
  }
  let body = escapeHtml(t.content);
  const hljs = loadedHljs();
  // Without colours (the same layout) until highlight.js has loaded.
  if (lang && !hljs) missingCode = true;
  // Unknown to highlight.js, or failing in it: as plain text.
  else if (lang && hljs?.getLanguage(lang)) body = coloured(hljs, t.content, lang) ?? body;
  const label = lang ? escapeHtml(lang) : 'text';
  return `<div class="kb-code" ${lines}><div class="kb-code-bar"><span>${label}</span><button type="button" class="kb-code-copy" data-action="copy-code">Copy</button></div><pre><code class="hljs${
    lang ? ` language-${escapeHtml(lang)}` : ''
  }">${body}</code></pre></div>\n`;
};

/** KaTeX for the plugin, caching each formula's HTML for the same reason. */
const typesetCache = new Map<string, string>();
const cachedKatex = {
  renderToString(tex: string, options: KatexOptions = {}): string {
    const key = `${options.displayMode ? 'D' : 'I'}${options.throwOnError === false ? '' : 'T'}\u0000${tex}`;
    let html = typesetCache.get(key);
    if (html === undefined) {
      const katex = loadedKatex();
      if (!katex) {
        missingMath = true;
        return pendingMath(tex, !!options.displayMode);
      }
      html = katex.renderToString(tex, options);
      typesetCache.set(key, html);
      if (typesetCache.size > 1000) typesetCache.delete(typesetCache.keys().next().value!);
    }
    return html;
  },
};

md.use(footnote);
// Wraps the fence renderer above so ```math blocks render as display math.
md.use(katexPlugin, { enableFencedBlocks: true, throwOnError: false, katex: cachedKatex });

/* ----------------------------------------------------------- callouts --- */

export const CALLOUT_KIND: Record<string, string> = {
  note: 'note',
  info: 'note',
  todo: 'note',
  abstract: 'abstract',
  summary: 'abstract',
  tldr: 'abstract',
  tip: 'tip',
  hint: 'tip',
  important: 'tip',
  success: 'success',
  check: 'success',
  done: 'success',
  question: 'question',
  help: 'question',
  faq: 'question',
  warning: 'warning',
  caution: 'warning',
  attention: 'warning',
  danger: 'danger',
  error: 'danger',
  failure: 'danger',
  fail: 'danger',
  missing: 'danger',
  bug: 'danger',
  example: 'example',
  quote: 'quote',
  cite: 'quote',
};

const ICON_PATHS: Record<string, string> = {
  note: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  abstract: '<path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/>',
  tip: '<path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2Z"/>',
  success: '<path d="M20 6 9 17l-5-5"/>',
  question: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  warning: '<path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  danger: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  example: '<path d="M3 3h18v18H3z"/><path d="M8 12h8"/><path d="M12 8v8"/>',
  quote: '<path d="M3 21c3 0 7-1 7-8V5H3v8h4"/><path d="M14 21c3 0 7-1 7-8V5h-7v8h4"/>',
};

export function calloutIcon(kind: string) {
  return `<svg class="kb-callout-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${
    ICON_PATHS[kind] ?? ICON_PATHS.note
  }</svg>`;
}

md.core.ruler.after('block', 'kb_callouts', (state: StateCore) => {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'blockquote_open') continue;
    const para = tokens[i + 1];
    const inline = tokens[i + 2];
    if (para?.type !== 'paragraph_open' || inline?.type !== 'inline') continue;
    const lines = inline.content.split('\n');
    const m = /^\[!([A-Za-z-]+)\]([+-]?)[ \t]*(.*)$/.exec(lines[0]);
    if (!m) continue;
    const type = m[1].toLowerCase();
    const kind = CALLOUT_KIND[type] ?? 'note';
    const title = m[3].trim() || type.charAt(0).toUpperCase() + type.slice(1);
    tokens[i].attrJoin('class', 'kb-callout');
    tokens[i].attrSet('data-callout', kind);
    const titleToken = new state.Token('kb_html', '', 0);
    titleToken.content = `<div class="kb-callout-title">${calloutIcon(kind)}<span>${escapeHtml(title)}</span></div>\n`;
    const rest = lines.slice(1).join('\n');
    if (rest.trim()) {
      inline.content = rest;
      tokens.splice(i + 1, 0, titleToken);
    } else {
      // Title-only first paragraph: drop paragraph_open, inline, paragraph_close.
      tokens.splice(i + 1, 3, titleToken);
    }
  }
});

/* ------------------------------------------------------------- tasks ---- */

md.core.ruler.after('inline', 'kb_tasks', (state: StateCore) => {
  const tokens = state.tokens;
  for (let i = 2; i < tokens.length; i++) {
    const inline = tokens[i];
    if (inline.type !== 'inline' || tokens[i - 1].type !== 'paragraph_open' || tokens[i - 2].type !== 'list_item_open') {
      continue;
    }
    const m = /^\[([ xX])\](?:[  ]|$)/.exec(inline.content);
    const first = inline.children?.[0];
    if (!m || !first || first.type !== 'text' || !/^\[[ xX]\]/.test(first.content)) continue;
    const checked = m[1] !== ' ';
    first.content = first.content.replace(/^\[[ xX]\][  ]?/, '');
    const li = tokens[i - 2];
    // The paragraph's first line is the box's ("-" alone on the line before is the item's).
    const para = tokens[i - 1];
    const line = para.map ? para.map[0] : li.map ? li.map[0] : -1;
    li.attrJoin('class', checked ? 'kb-task is-done' : 'kb-task');
    const box = new state.Token('kb_html', '', 0);
    box.content = `<input type="checkbox" class="kb-task-box" name="task-${line}" data-task-line="${line}"${
      checked ? ' checked' : ''
    } aria-label="Mark task ${checked ? 'not done' : 'done'}">`;
    inline.children!.unshift(box);
    for (let j = i - 3; j >= 0; j--) {
      const t = tokens[j];
      if ((t.type === 'bullet_list_open' || t.type === 'ordered_list_open') && t.level === li.level - 1) {
        if (!attr(t, 'class').includes('kb-task-list')) t.attrJoin('class', 'kb-task-list');
        break;
      }
    }
  }
});

/* ---------------------------------------------------- headings & lines --- */

/** A heading's words as read: its text and code, and a linked note by the name shown. */
function headingText(inline: Token | undefined): string {
  if (!inline?.children) return inline?.content ?? '';
  return inline.children
    .map((c) => {
      if (c.type === 'text' || c.type === 'code_inline') return c.content;
      if (c.type === 'kb_wikilink') {
        const { target, alias } = c.meta as { target: string; alias?: string };
        return alias || target;
      }
      return '';
    })
    .join('');
}

// A heading's id for these words, less "h-": parsed as heading text is (typographer, links by their text), so a
// [[Note#…]] link written as the heading reads reaches it. An id given back ("rights-2026") is itself.
export function headingSlug(words: string): string {
  return slugify(headingText(md.parseInline(words, {})[0]));
}

/** Repeats get a number no other heading has as its own: "Step", "Step", "Step 1" are h-step, h-step-2, h-step-1. */
function numberHeadings(own: string[]): string[] {
  const natural = new Set(own);
  const used = new Set<string>();
  // Each base's numbers below this are taken or someone's own, for good: not tried again (10,000 "#" lines took 10 s).
  const nextNumber = new Map<string, number>();
  return own.map((base) => {
    let slug = base;
    let n = nextNumber.get(base) ?? 1;
    while (used.has(slug)) {
      slug = `${base}-${n++}`;
      if (natural.has(slug)) slug = base; // someone else's own id: try the next number
    }
    nextNumber.set(base, n);
    used.add(slug);
    return slug;
  });
}

/** The headings in a note's tokens, each heading_open given its id; `words` reads a heading's inline token. */
function headingsIn(tokens: Token[], words: (inline: Token) => string): Heading[] {
  const found: Array<{ token: Token; text: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === 'heading_open') found.push({ token: tokens[i], text: words(tokens[i + 1]) });
  }
  const ids = numberHeadings(found.map((h) => `h-${slugify(h.text)}`));
  return found.map((h, k) => {
    h.token.attrSet('id', ids[k]);
    return { level: Number(h.token.tag.slice(1)), text: h.text, id: ids[k], line: h.token.map?.[0] ?? 0 };
  });
}

md.core.ruler.push('kb_headings', (state: StateCore) => {
  for (const h of headingsIn(state.tokens, headingText)) (state.env as RenderEnv).headings?.push(h);
});

md.core.ruler.push('kb_lines', (state: StateCore) => {
  for (const t of state.tokens) {
    if (t.map && t.nesting === 1 && t.block) t.attrSet('data-line', String(t.map[0]));
  }
});

/* --------------------------------------------------------- wikilinks ---- */

/** Where the "[[…]]" at `pos` ends, or -1: stops at "[" or a line break, so many "[[" aren't quadratic. */
function wikilinkEnd(state: StateInline, pos: number): number {
  const { src } = state;
  if (src.charCodeAt(pos) !== 0x5b || src.charCodeAt(pos + 1) !== 0x5b) return -1;
  for (let i = pos + 2; i + 1 < state.posMax; i++) {
    const c = src.charCodeAt(i);
    if (c === 0x5b || c === 0x0a) return -1;
    if (c === 0x5d && src.charCodeAt(i + 1) === 0x5d) return src.slice(pos + 2, i).trim() ? i : -1;
  }
  return -1;
}

function pushWikilink(state: StateInline, type: 'kb_wikilink' | 'kb_embed', inner: string) {
  const [target, alias] = inner.split('|');
  const tok = state.push(type, '', 0);
  tok.meta = { target: target.trim(), alias: alias?.trim() };
}

md.inline.ruler.before('link', 'kb_wikilink', (state: StateInline, silent: boolean) => {
  const end = wikilinkEnd(state, state.pos);
  if (end < 0) return false;
  if (!silent) pushWikilink(state, 'kb_wikilink', state.src.slice(state.pos + 2, end));
  state.pos = end + 2;
  return true;
});

// "![[Note]]" (or "![[Note#Heading]]"): that note shown here, read-only (filled in by embeds.ts).
md.inline.ruler.before('kb_wikilink', 'kb_embed', (state: StateInline, silent: boolean) => {
  if (state.src.charCodeAt(state.pos) !== 0x21) return false;
  const end = wikilinkEnd(state, state.pos + 1);
  if (end < 0) return false;
  if (!silent) pushWikilink(state, 'kb_embed', state.src.slice(state.pos + 3, end));
  state.pos = end + 2;
  return true;
});

md.renderer.rules.kb_embed = (tokens, idx, _opts, rawEnv) => {
  const env = (rawEnv ?? {}) as RenderEnv;
  const { target, alias } = tokens[idx].meta as { target: string; alias?: string };
  const [title, heading] = target.split('#');
  const label = escapeHtml(alias || target);
  // A heading of this note: its name (the note is already here).
  if (!title.trim()) return label;
  const found = env.resolveTitle?.(title.trim()) ?? null;
  const id = found && /^[A-Za-z0-9_-]{1,64}$/.test(found) ? escapeHtml(found) : null;
  if (!id) return `<a class="kb-wikilink is-missing" href="#" data-wikilink-new="${escapeHtml(title.trim())}" title="Create this note">${label}</a>`;
  const section = heading?.trim() ? ` data-embed-heading="${escapeHtml(heading.trim())}"` : '';
  const hash = heading?.trim() ? `#h-${escapeHtml(headingSlug(heading))}` : '';
  // Until it's filled in (and wherever it isn't: exported, or a note that can't be read), a link to it.
  return `<span class="kb-embed" data-embed-id="${id}"${section}><a class="kb-wikilink kb-embed-link" href="/note/${id}${hash}" data-note-id="${id}">${label}</a></span>`;
};

md.renderer.rules.kb_wikilink = (tokens, idx, _opts, rawEnv) => {
  const env = (rawEnv ?? {}) as RenderEnv;
  const { target, alias } = tokens[idx].meta as { target: string; alias?: string };
  const [title, heading] = target.split('#');
  const label = escapeHtml(alias || target);
  // [[#Heading]]: a heading in this note.
  if (!title.trim()) return heading?.trim() ? `<a class="kb-wikilink" href="#h-${escapeHtml(headingSlug(heading))}">${label}</a>` : label;
  const found = env.resolveTitle?.(title.trim()) ?? null;
  // The id comes from the server: only the usual form, escaped, so it can't add attributes to the link.
  const id = found && /^[A-Za-z0-9_-]{1,64}$/.test(found) ? escapeHtml(found) : null;
  if (id) {
    const hash = heading ? `#h-${escapeHtml(headingSlug(heading))}` : '';
    return `<a class="kb-wikilink" href="/note/${id}${hash}" data-note-id="${id}">${label}</a>`;
  }
  return `<a class="kb-wikilink is-missing" href="#" data-wikilink-new="${escapeHtml(title.trim())}" title="Create this note">${label}</a>`;
};

/* --------------------------------------------------------- ==mark== ---- */

// The last fruitless search for a closing "==" per paragraph, `from` to its line's end: a later "==" on that line would
// find none either (markdown-it reads left to right). Without it "==a ==a …" was quadratic (160 KB took 23 s).
const markMisses = new WeakMap<StateInline, { max: number; from: number; end: number }>();

/** The "==" closing a highlight, on the same line, or -1; code spans and escapes are stepped over as markdown-it does. */
function closingMark(state: StateInline, from: number, max: number): number {
  const miss = markMisses.get(state);
  if (miss && miss.max === max && from >= miss.from && from < miss.end) return -1;
  const end = closingMarkScan(state.src, from, max);
  if (end.at < 0) {
    // The earliest miss on the line counts (a link's label is read ahead, then the text again from its start).
    const same = miss && miss.max === max && miss.end === end.lineEnd;
    markMisses.set(state, { max, from: same ? Math.min(miss.from, from) : from, end: end.lineEnd });
  }
  return end.at;
}

function closingMarkScan(src: string, from: number, max: number): { at: number; lineEnd: number } {
  const lineEnd = src.indexOf('\n', from);
  const end = lineEnd < 0 || lineEnd > max ? max : lineEnd;
  for (let i = from; i < end; i++) {
    const c = src.charCodeAt(i);
    if (c === 0x5c) {
      i++;
    } else if (c === 0x60) {
      let j = i;
      while (j < end && src.charCodeAt(j) === 0x60) j++;
      const run = src.slice(i, j);
      // The code span closes at the next run of exactly as many backticks; with none, they're text.
      let close = src.indexOf(run, j);
      while (close >= 0 && close < end && (src.charCodeAt(close + run.length) === 0x60 || src.charCodeAt(close - 1) === 0x60)) {
        let k = close;
        while (src.charCodeAt(k) === 0x60) k++;
        close = src.indexOf(run, k);
      }
      i = close >= 0 && close + run.length <= end ? close + run.length - 1 : j - 1;
    } else if (c === 0x3d && src.charCodeAt(i + 1) === 0x3d) {
      // It closes only after a non-space.
      if (!/\s/.test(src[i - 1])) return { at: i, lineEnd: end };
      i++;
    }
  }
  return { at: -1, lineEnd: end };
}

md.inline.ruler.before('emphasis', 'kb_mark', (state: StateInline, silent: boolean) => {
  const start = state.pos;
  const src = state.src;
  if (src.charCodeAt(start) !== 0x3d || src.charCodeAt(start + 1) !== 0x3d) return false;
  // Like emphasis, it opens only before a non-space ("plain== and" doesn't open).
  if (start + 2 >= state.posMax || /\s/.test(src[start + 2])) return false;
  const end = closingMark(state, start + 2, state.posMax);
  if (end < 0 || end === start + 2) return false;
  if (!silent) {
    state.push('mark_open', 'mark', 1);
    const oldMax = state.posMax;
    state.pos = start + 2;
    state.posMax = end;
    state.md.inline.tokenize(state);
    state.posMax = oldMax;
    state.push('mark_close', 'mark', -1);
  }
  state.pos = end + 2;
  return true;
});

/* ------------------------------------------------------ images, links --- */

const DRAWING_RE = /^\/api\/drawings\/([A-Za-z0-9_-]+)\.svg/;
/** An upload's address, and its name in it (group 1). */
const UPLOAD_RE = /^\/api\/files\/[A-Za-z0-9_-]{6,64}(?:\/([^?#]*))?/;

/** The name an upload's address gives it, or ''. */
function uploadName(src: string): string {
  const name = UPLOAD_RE.exec(src)?.[1] ?? '';
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

md.renderer.rules.image = (tokens, idx, options, rawEnv, self) => {
  const env = (rawEnv ?? {}) as RenderEnv;
  const t = tokens[idx];
  let alt = self.renderInlineAsText(t.children ?? [], options, env);
  const src = attr(t, 'src');
  const title = attr(t, 'title');
  let width: string | undefined;
  let height: string | undefined;
  // Unambiguous (spaces before the bar are trimmed after), so a long run of spaces can't make it slow.
  const size = /^(.*?)\|\s*(\d{1,4})(?:x(\d{1,4}))?$/.exec(alt);
  if (size) {
    alt = size[1].trimEnd();
    width = size[2];
    height = size[3];
  }
  const dims = `${width ? ` width="${width}"` : ''}${height ? ` height="${height}"` : ''}`;
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';

  if (VIDEO_ADDRESS.test(src)) {
    return `<video class="kb-media" src="${escapeHtml(src)}" controls preload="metadata"${dims}${titleAttr}></video>`;
  }
  if (AUDIO_ADDRESS.test(src)) {
    return `<audio class="kb-media" src="${escapeHtml(src)}" controls preload="metadata"${titleAttr}></audio>`;
  }
  // An upload a browser can't show (HEIC, .3gp: media.ts): a link to the file, not an always-broken picture.
  if (UPLOAD_RE.test(src) && UNSHOWN_ADDRESS.test(src)) {
    return `<a href="${escapeHtml(src)}"${titleAttr}>📎 ${escapeHtml(uploadName(src) || alt || 'File')}</a>`;
  }
  const drawing = DRAWING_RE.exec(src);
  if (drawing) {
    const id = drawing[1];
    const rev = env.drawingRevs?.[id];
    const finalSrc = rev ? `/api/drawings/${id}.svg?v=${rev}` : src;
    return `<span class="kb-drawing" data-drawing-id="${id}"><img class="kb-drawing-img" src="${escapeHtml(
      finalSrc,
    )}" alt="${escapeHtml(alt || 'Drawing')}" loading="lazy"${dims}${titleAttr}><button type="button" class="kb-block-edit" data-action="edit-drawing" data-drawing-id="${id}">Edit drawing</button></span>`;
  }
  return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="lazy"${dims}${titleAttr}>`;
};

const defaultLinkOpen =
  md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const href = attr(tokens[idx], 'href');
  if (/^https?:\/\//i.test(href)) {
    tokens[idx].attrSet('target', '_blank');
    tokens[idx].attrSet('rel', 'noopener noreferrer');
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

md.renderer.rules.table_open = (tokens: Token[], idx, options, _env, self) =>
  `<div class="kb-table-wrap">${self.renderToken(tokens, idx, options)}`;
md.renderer.rules.table_close = (tokens: Token[], idx, options, _env, self) =>
  `${self.renderToken(tokens, idx, options)}</div>`;

/* ---------------------------------------------------------- sanitize ---- */

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.nodeType !== 1) return;
  const el = node as Element;
  // Links to other sites open in a tab of their own, and none reaches back into this page.
  keepLinkInPlace(el);
  // Of this site's addresses only uploads and drawings load: an image of /cdn-cgi/access/logout would sign the person out.
  const src = el.getAttribute('src');
  if (src !== null && loadsOwnSite(src)) el.removeAttribute('src');
  if (blockRemote) blockRemoteLoads(el);
  if (decryptAssets) deferAsset(el);
});

// DOMPurify's own last line, past the renderer: no stylesheets or forms, nothing in the browser's top layer (over the app).
const PURIFY_CONFIG = {
  USE_PROFILES: { html: true, svg: true, mathMl: true },
  ADD_ATTR: ['target', 'loading', 'controls', 'preload'],
  FORBID_TAGS: ['style', 'form', 'script', 'dialog'],
  FORBID_ATTR: ['popover', 'popovertarget', 'popovertargetaction', 'command', 'commandfor'],
};

const mathCache = new Map<string, string>();

/** One formula as sanitized HTML, set as in reading view; cached, since the editor asks on every cursor move. */
export function renderMath(tex: string, display: boolean): string {
  const key = `${display ? 'D' : 'I'}\u0000${tex}`;
  const hit = mathCache.get(key);
  if (hit !== undefined) return hit;
  const katex = loadedKatex();
  // Not kept: the formula replaces it once KaTeX is in (see fillMath).
  if (!katex) return pendingMath(tex, display);
  let html: string;
  try {
    html = katex.renderToString(tex, { displayMode: display, throwOnError: false });
  } catch (err) {
    html = `<span class="katex-error">${escapeHtml(err instanceof Error ? err.message : String(err))}</span>`;
  }
  html = DOMPurify.sanitize(html, PURIFY_CONFIG) as unknown as string;
  mathCache.set(key, html);
  if (mathCache.size > 500) mathCache.delete(mathCache.keys().next().value!);
  return html;
}

/** Puts a formula into `el`, as TeX until KaTeX loads; `then` runs after a late fill (the size changed). */
export function fillMath(el: HTMLElement, tex: string, display: boolean, then?: () => void): void {
  el.innerHTML = renderMath(tex, display);
  if (loadedKatex()) return;
  loadExtras().then(
    () => {
      el.innerHTML = renderMath(tex, display);
      then?.();
    },
    () => undefined, // offline: the TeX stays
  );
}

export function renderMarkdown(
  src: string,
  env: RenderEnv = {},
  opts: { remoteImages?: 'load' | 'ask'; assets?: 'load' | 'decrypt' } = {},
): string {
  env.headings = [];
  delete env.pending;
  delete env.pendingMath;
  // Left over from an earlier render with the same env, each footnote would be listed twice.
  delete env.footnotes;
  delete env.references;
  blockRemote = opts.remoteImages === 'ask';
  decryptAssets = opts.assets === 'decrypt';
  missingMath = false;
  missingCode = false;
  try {
    const html = md.render(src, env);
    if (missingMath || missingCode) {
      const pending = loadExtras();
      pending.catch(() => undefined); // the caller may not wait for it; a failure just keeps the stand-ins
      env.pending = pending;
      env.pendingMath = missingMath;
    }
    return DOMPurify.sanitize(html, PURIFY_CONFIG) as unknown as string;
  } finally {
    blockRemote = false;
    decryptAssets = false;
  }
}

/** A note's blocks only (no inline pass), after markdown-it's own first step (normalize). */
function parseBlocks(src: string, env: RenderEnv = {}): Token[] {
  const tokens: Token[] = [];
  md.block.parse(src.replace(/\r\n?/g, '\n').replace(/\0/g, '�'), md, env, tokens);
  return tokens;
}

/** Each fenced block's code by its opening line (0-based), as reading view shows it (list or quote indent taken off). */
export function fenceCodes(src: string): Map<number, string> {
  return new Map(parseBlocks(src).flatMap((t) => (t.type === 'fence' && t.map ? [[t.map[0], t.content] as const] : [])));
}

/** Trailing line breaks dropped, so a command pasted into a terminal waits for Enter instead of running. */
export const codeToCopy = (code: string) => code.replace(/(?:\r?\n)+$/, '');

/** A note's outline as reading view makes it, ids and all; only headings are parsed inline, which keeps it cheap. */
export function extractHeadings(src: string): Heading[] {
  // The link references, which a heading's words may use, come from the blocks.
  const env: RenderEnv = {};
  return headingsIn(parseBlocks(src, env), (inline) => headingText(md.parseInline(inline.content, env)[0]));
}
