// Pastes formatted text (web pages, documents, email, spreadsheets) as Markdown. Ctrl/⌘ Shift V still pastes plain text
// (browsers send no HTML for it). The HTML is parsed into an inert DOMParser document: nothing runs or loads.
import TurndownService from 'turndown';

type Node_ = Node;

const BLOCK_START = /^(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|```|~~~|\||\$\$|---\s*$)/;

/** Elements whose content is never wanted in a note. */
const DROP = ['script', 'style', 'meta', 'link', 'title', 'noscript', 'template', 'iframe', 'object', 'embed', 'canvas', 'button', 'select', 'textarea', 'svg'];

/** Only web and mail links are kept; anything relative to the page it came from isn't. */
const cleanHref = (raw: string | null) => (raw && /^(https?:|mailto:)/i.test(raw.trim()) ? raw.trim() : null);

/** Only web images: data: and blob: ones live in the page they came from (and can be huge). */
const cleanSrc = (raw: string | null) => (raw && /^https?:/i.test(raw.trim()) ? raw.trim() : null);

function normalize(doc: Document) {
  doc.querySelectorAll(DROP.join(',')).forEach((el) => el.remove());
  // Here, not left to Turndown: it keeps those inside a <pre>, where one before the <code> hides its language.
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_COMMENT);
  const comments: Node_[] = [];
  while (walker.nextNode()) comments.push(walker.currentNode);
  comments.forEach((c) => c.parentNode?.removeChild(c));
  // Google Docs wraps a whole paste in a <b> set to normal weight: it would come out inside stray **.
  doc.querySelectorAll('b[id^="docs-internal-guid"]').forEach((b) => b.replaceWith(...b.childNodes));

  // <sup>, <sub> and <kbd> stay as HTML, so they and their contents lose every attribute (styles, ids, popovers) but a link's href.
  doc.querySelectorAll('sup, sub, kbd').forEach((kept) => {
    for (const el of [kept, ...Array.from(kept.querySelectorAll('*'))]) {
      for (const name of el.getAttributeNames()) if (!(name === 'href' && el.nodeName === 'A')) el.removeAttribute(name);
    }
  });

  // Images and links that can't work here are dropped, keeping a link's text.
  doc.querySelectorAll('img').forEach((img) => {
    const src = cleanSrc(img.getAttribute('src'));
    if (src) img.setAttribute('src', src);
    else img.remove();
  });
  doc.querySelectorAll('a').forEach((a) => {
    const href = cleanHref(a.getAttribute('href'));
    if (href) a.setAttribute('href', href);
    else a.removeAttribute('href');
  });
}

/* ---------------------------------------------------------- tables --- */

function cellText(service: TurndownService, cell: HTMLElement): string {
  return service
    .turndown(cell)
    .replace(/\n+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

// Set while converting a table's cells. Markdown tables can't nest, so a nested table becomes its text; converting it as
// a table too would redo everything inside at every level (exponential in depth, and email layouts nest deep).
let inTableCell = 0;

/** A GitHub-style table, the first row as its header. Merged cells are spread out rather than lost. */
function tableMarkdown(service: TurndownService, table: HTMLTableElement): string {
  const rows = Array.from(table.rows).filter((r) => r.closest('table') === table);
  if (!rows.length) return '';
  inTableCell++;
  const grid: string[][] = [];
  try {
    // A cell spanning rows leaves its column empty in the rows below, so their cells stay in place.
    const below: number[] = [];
    for (const r of rows) {
      const out: string[] = [];
      let col = 0;
      const skipSpanned = () => {
        while ((below[col] ?? 0) > 0) {
          out[col] = '';
          below[col]--;
          col++;
        }
      };
      for (const c of Array.from(r.cells)) {
        skipSpanned();
        const text = cellText(service, c);
        const across = Math.max(1, Math.min(20, c.colSpan || 1));
        const down = Math.max(1, Math.min(100, c.rowSpan || 1));
        for (let k = 0; k < across; k++) {
          out[col] = k === 0 ? text : '';
          if (down > 1) below[col] = down - 1;
          col++;
        }
      }
      for (; col < below.length; col++) {
        if ((below[col] ?? 0) > 0) {
          out[col] = '';
          below[col]--;
        }
      }
      grid.push(Array.from(out, (cell) => cell ?? ''));
    }
  } finally {
    inTableCell--;
  }
  const width = Math.max(...grid.map((r) => r.length));
  if (width === 0) return '';
  const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ')} |`;
  const [head, ...body] = grid;
  const align = Array.from(rows[0].cells).map((c) => {
    const a = (c.getAttribute('align') ?? (c as HTMLElement).style?.textAlign ?? '').toLowerCase();
    return a === 'center' ? ':---:' : a === 'right' ? '---:' : '---';
  });
  return [line(head), `| ${Array.from({ length: width }, (_, i) => align[i] ?? '---').join(' | ')} |`, ...body.map(line)].join('\n');
}

/* --------------------------------------------------------- service --- */

let service: TurndownService | null = null;

function makeService(): TurndownService {
  const s = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    fence: '```',
    emDelimiter: '*',
    strongDelimiter: '**',
    linkStyle: 'inlined',
  });

  // Not underscores inside words: snake_case stays readable, and Markdown never treats those as emphasis.
  (s as unknown as { escape: (t: string) => string }).escape = (text: string) =>
    text
      .replace(/\\/g, '\\\\')
      .replace(/\*/g, '\\*')
      .replace(/(^|[^\p{L}\p{N}])_|_(?=[^\p{L}\p{N}]|$)/gu, (m) => m.replace('_', '\\_'))
      .replace(/`/g, '\\`')
      .replace(/\[/g, '\\[')
      .replace(/\]/g, '\\]')
      .replace(/^(#{1,6})(\s)/gm, '\\$1$2')
      .replace(/^([-+])(\s)/gm, '\\$1$2')
      .replace(/^(\d+)([.)])(\s)/gm, '$1\\$2$3')
      .replace(/^>/gm, '\\>')
      .replace(/==/g, '=\\=')
      // Text, not markup: "Vec<String>" isn't a tag, "~~" isn't strikethrough, "$5" doesn't start a formula.
      .replace(/</g, '\\<')
      .replace(/~~/g, '~\\~')
      .replace(/\$/g, '\\$');

  // GitHub-flavoured extras: strikethrough, highlights, tick boxes and tables.
  s.addRule('strike', {
    filter: ['del', 's', 'strike'] as never,
    replacement: (content) => (content.trim() ? `~~${content}~~` : content),
  });
  s.addRule('mark', {
    filter: ['mark'] as never,
    replacement: (content) => (content.trim() ? `==${content}==` : content),
  });
  s.addRule('taskBox', {
    filter: (node) => node.nodeName === 'INPUT' && (node as HTMLInputElement).type === 'checkbox' && !!(node as Element).closest('li'),
    replacement: (_c, node) => ((node as HTMLInputElement).hasAttribute('checked') ? '[x] ' : '[ ] '),
  });
  s.addRule('table', {
    filter: ['table'] as never,
    // A table inside another (on the way to its cells, or met before it) is its cells' text.
    replacement: (content, node) =>
      inTableCell > 0 || (node as Element).parentElement?.closest('table')
        ? ` ${content.replace(/\s+/g, ' ').trim()} `
        : `\n\n${tableMarkdown(s, node as HTMLTableElement)}\n\n`,
  });

  // Lists as Lumen writes them: "- item" and "1. item", nested items indented under their text.
  s.addRule('listItem', {
    filter: 'li',
    replacement: (content, node) => {
      const parent = node.parentNode as HTMLElement | null;
      let marker = '- ';
      if (parent?.nodeName === 'OL') {
        const start = Number(parent.getAttribute('start') ?? 1) || 1;
        const index = Array.prototype.indexOf.call(parent.children, node);
        marker = `${start + Math.max(0, index)}. `;
      }
      const body = content
        .replace(/^\n+/, '')
        .replace(/\n+$/, '\n')
        // Lines under the item are indented to its text; blank lines stay blank.
        .replace(/\n(?=[^\n])/g, `\n${' '.repeat(marker.length)}`)
        .replace(/^\[([ x])\]\s+/, '[$1] ');
      return marker + body + (node.nextSibling && !/\n$/.test(body) ? '\n' : '');
    },
  });

  // A <pre> without a <code> inside (many sites' highlighters) is still a code block.
  s.addRule('preOnly', {
    filter: (node) => node.nodeName === 'PRE' && !(node.firstChild && node.firstChild.nodeName === 'CODE'),
    replacement: (_c, node) => {
      const text = (node as Element).textContent?.replace(/\n$/, '') ?? '';
      const classes = `${(node as Element).className} ${(node.parentNode as Element | null)?.className ?? ''}`;
      // GitHub: highlight-source-js, and highlight-text-md for its text grammars.
      const lang = /(?:lang(?:uage)?-|highlight-(?:source-|text-)?)([\w+#]+)/.exec(classes)?.[1] ?? '';
      // A fence longer than any run of backticks in the code, so code holding ``` stays inside.
      const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
      const fence = '`'.repeat(longest + 1);
      return text.trim() ? `\n\n${fence}${lang}\n${text}\n${fence}\n\n` : '';
    },
  });

  s.keep(['sup', 'sub', 'kbd'] as never);
  return s;
}

/** The HTML as Markdown, or null when there's nothing worth converting. */
export function htmlToMarkdown(html: string): string | null {
  if (!html || html.length > 1_500_000) return null;
  return docToMarkdown(new DOMParser().parseFromString(html, 'text/html'));
}

// Turndown's trailing-whitespace trim is quadratic on a long run of spaces followed by text (it froze the tab). Only <pre>
// keeps such runs, so there they're swapped for a short marker while Turndown runs, and put back after.
const SPACE_RUN = /[ \t]{16,}/g;
const RUN_MARKER = /(\d+)/g;

function standInForSpaceRuns(doc: Document): string[] {
  const runs: string[] = [];
  for (const pre of Array.from(doc.querySelectorAll('pre'))) {
    // A <pre> of nothing but spaces is dropped as empty.
    if (!pre.textContent?.trim()) continue;
    const walker = doc.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if (node.data.length >= 16) node.data = node.data.replace(SPACE_RUN, (run) => `${runs.push(run) - 1}`);
    }
  }
  return runs;
}

function docToMarkdown(doc: Document): string | null {
  if (!doc.body) return null;
  normalize(doc);
  service ??= makeService();
  const runs = standInForSpaceRuns(doc);
  const md = service
    .turndown(doc.body)
    .replace(RUN_MARKER, (marker, i: string) => runs[Number(i)] ?? marker)
    // A line of nothing but spaces (an email's empty line) is empty; two or more after text are a line break.
    .replace(/^[ \t]+$/gm, '')
    // The lookbehind tries each run from its first space only; from every space, a long run before text was quadratic.
    .replace(/(?<![ \t])[ \t]+$/gm, (m) => (m.length >= 2 ? m : ''))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return md || null;
}

/** Whether `markdown` adds anything over the plain text (formatting, links, structure). */
function addsFormatting(markdown: string, plain: string): boolean {
  const squash = (s: string) => s.replace(/\\(.)/g, '$1').replace(/\s+/g, ' ').trim();
  return squash(markdown) !== squash(plain);
}

/** Markdown for an HTML paste, or null to paste the plain text (editor code, a lone link, HTML adding nothing). */
export function markdownForPaste(data: DataTransfer): string | null {
  const types = Array.from(data.types ?? []);
  if (!types.includes('text/html')) return null;
  // VS Code and other editors put highlighted code on the clipboard as HTML: the text is what's wanted.
  if (types.includes('vscode-editor-data')) return null;
  const plain = data.getData('text/plain') ?? '';
  if (/^\s*https?:\/\/\S+\s*$/.test(plain)) return null;
  const html = data.getData('text/html');
  if (!html || html.length > 1_500_000) return null;
  let md: string | null;
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    // A lone preformatted block from an editor or terminal (Chrome on Windows adds <html><body>): its text is what's wanted.
    const blocks = Array.from(doc.body?.children ?? []);
    if (blocks.length === 1 && /^(PRE|CODE)$/.test(blocks[0].nodeName) && doc.body.textContent?.trim() === blocks[0].textContent?.trim()) return null;
    md = docToMarkdown(doc);
  } catch {
    return null;
  }
  if (!md || !addsFormatting(md, plain)) return null;
  return md;
}

/** Whether pasted Markdown starts or ends with a block (list, heading, table…) rather than running text. */
export function startsWithBlock(md: string): boolean {
  return BLOCK_START.test(md);
}

export function endsWithBlock(md: string): boolean {
  const last = md.slice(md.lastIndexOf('\n') + 1);
  return md.includes('\n') || BLOCK_START.test(last);
}
