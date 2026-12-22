import { isChunkError } from './recovery';
import { escapeHtml } from './utils';

type Mermaid = (typeof import('mermaid'))['default'];

// Lumen palette (Harbour): steel-blue nodes on the highlighted-row tint; notes and other shapes in the greys.
const THEMES = {
  light: {
    background: '#E9EDF1',
    primaryColor: '#DCE7F1',
    primaryTextColor: '#0F141A',
    primaryBorderColor: '#1F5F99',
    secondaryColor: '#FFFFFF',
    secondaryTextColor: '#0F141A',
    secondaryBorderColor: '#737D88',
    tertiaryColor: '#F6F8FA',
    tertiaryTextColor: '#0F141A',
    tertiaryBorderColor: '#C2CBD4',
    lineColor: '#434B55',
    textColor: '#0F141A',
    mainBkg: '#DCE7F1',
    nodeBorder: '#1F5F99',
    clusterBkg: '#F6F8FA',
    clusterBorder: '#C2CBD4',
    edgeLabelBackground: '#E9EDF1',
    noteBkgColor: '#FFFFFF',
    noteTextColor: '#0F141A',
    noteBorderColor: '#737D88',
    actorBkg: '#DCE7F1',
    actorBorder: '#1F5F99',
    signalColor: '#0F141A',
    fontSize: '15px',
  },
  dark: {
    darkMode: true,
    background: '#171E26',
    primaryColor: '#1F2B38',
    primaryTextColor: '#E8EEF3',
    primaryBorderColor: '#8FB6DE',
    secondaryColor: '#0C1116',
    secondaryTextColor: '#E8EEF3',
    secondaryBorderColor: '#8A95A1',
    tertiaryColor: '#19212A',
    tertiaryTextColor: '#E8EEF3',
    tertiaryBorderColor: '#303B47',
    lineColor: '#B0BAC4',
    textColor: '#E8EEF3',
    mainBkg: '#1F2B38',
    nodeBorder: '#8FB6DE',
    clusterBkg: '#19212A',
    clusterBorder: '#303B47',
    edgeLabelBackground: '#171E26',
    noteBkgColor: '#0C1116',
    noteTextColor: '#E8EEF3',
    noteBorderColor: '#8A95A1',
    actorBkg: '#1F2B38',
    actorBorder: '#8FB6DE',
    signalColor: '#E8EEF3',
    fontSize: '15px',
  },
} as const;

let loader: Promise<Mermaid> | null = null;
let configuredTheme: 'light' | 'dark' | null = null;
let queue: Promise<unknown> = Promise.resolve();
let seq = 0;
/** Each drawing as a picture, by theme and code; its blob: address is let go as it leaves (see renderMermaid). */
const cache = new Map<string, { img: string; url: string }>();

function load(): Promise<Mermaid> {
  if (!loader) {
    loader = import('mermaid')
      .then((m) => m.default)
      .catch((err) => {
        // A failed download (offline) isn't remembered, so the next diagram tries again.
        loader = null;
        throw err;
      });
  }
  return loader;
}

/** The diagram library couldn't be downloaded (offline, before it was ever loaded on this device). */
export const OFFLINE_DIAGRAM_MESSAGE = 'This diagram can’t be drawn offline yet. It appears once you’re back online.';

/** How wide a Gantt chart is laid out, in px: just within a note's normal reading width (44rem, 704px). */
export const GANTT_WIDTH = 700;

function configure(mermaid: Mermaid, theme: 'light' | 'dark') {
  if (configuredTheme === theme) return;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    // What a diagram's own settings (%%{init}%%, front matter) may not change: Mermaid's own list, and the
    // ones that put text straight into the stylesheet it draws with, which is in the page while it draws
    // (before it's a picture: e2e 18 shows a stylesheet reading the page from there).
    // Theme colours too: Mermaid checks only their top level, and a nested one (treemap's, say) can end
    // its rule with `;` alone and fetch a url(). A diagram still colours its own boxes with classDef/style.
    secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'suppressErrorRendering', 'maxEdges', 'themeCSS', 'themeVariables', 'fontFamily', 'altFontFamily', 'dompurifyConfig'],
    theme: 'base',
    themeVariables: THEMES[theme],
    // Labels as SVG text in Mermaid's own fonts, as a picture can draw them (it can't use the page's).
    htmlLabels: false,
    // Its label lines are class "row", which the note list's rule (app.css) would skip drawing while they're measured.
    // The ground behind a label on an arrow is half see-through otherwise, and the arrow runs through its words.
    themeCSS: '.row{content-visibility:visible}.edgeLabel rect,.edgeLabel .label rect{opacity:1}',
    flowchart: { curve: 'basis' },
    // A Gantt chart is otherwise laid out as wide as the whole window (where mermaid draws it) and then
    // shrunk into the note's column, its text with it (to about 4px in reading view). Laid out about as
    // wide as a note's text instead, it reads at its own size there and shrinks far less on a phone.
    gantt: { useWidth: GANTT_WIDTH },
    suppressErrorRendering: true,
  } as Parameters<Mermaid['initialize']>[0]);
  configuredTheme = theme;
}

/**
 * Mermaid's SVG as a picture (an <img> of a blob: address): one runs no script, loads nothing and can't style or
 * cover the page, whatever the diagram holds. Laid out at the size it was drawn, which CSS shrinks to fit.
 */
function asPicture(svg: string, theme: 'light' | 'dark'): { img: string; url: string } {
  const root = new DOMParser().parseFromString(svg, 'text/html').querySelector('svg');
  if (!root) throw new Error('This diagram couldn’t be drawn.');
  const [, , w, h] = (root.getAttribute('viewBox') ?? '').split(/[\s,]+/).map((n) => Math.ceil(Number(n)));
  const size = w > 0 && h > 0 ? ` width="${w}" height="${h}"` : '';
  if (size) {
    root.setAttribute('width', `${w}`);
    root.setAttribute('height', `${h}`);
  }
  // Its lines drawn in "currentColor" (a Gantt chart's grid) take the theme's text colour, as they did from the page.
  root.style.color = THEMES[theme].textColor;
  // Light text on a dark ground of its own, enlarged on white too (and the same as the box it sits in, --bg-sunken).
  if (theme === 'dark') root.style.backgroundColor = THEMES.dark.background;
  // What a screen reader read from the drawing itself: its title (accTitle), or its words.
  const words = root.querySelector('title')?.textContent?.trim() || Array.from(root.querySelectorAll('text'), (t) => t.textContent?.trim()).filter(Boolean).join(', ');
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(root)], { type: 'image/svg+xml' }));
  return { url, img: `<img src="${url}"${size} alt="${escapeHtml(words ? `Diagram: ${words}` : 'Diagram')}">` };
}

// Drawn heights are remembered per view so text below doesn't jump next time. Keyed by a hash of the
// code, never the code, since this browser storage isn't encrypted.
const HEIGHTS_KEY = 'kb.diagram-heights';
const MAX_HEIGHTS = 300;
let heights: Map<string, number> | null = null;

function heightKey(source: string, where: 'editor' | 'reading'): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < source.length; i++) {
    h ^= source.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${where[0]}${(h >>> 0).toString(36)}`;
}

function loadHeights(): Map<string, number> {
  if (!heights) {
    try {
      heights = new Map(Object.entries(JSON.parse(localStorage.getItem(HEIGHTS_KEY) || '{}') as Record<string, number>));
    } catch {
      heights = new Map();
    }
  }
  return heights;
}

export function knownDiagramHeight(source: string, where: 'editor' | 'reading'): number | undefined {
  const h = loadHeights().get(heightKey(source, where));
  return typeof h === 'number' && h > 0 ? h : undefined;
}

export function rememberDiagramHeight(source: string, where: 'editor' | 'reading', px: number) {
  if (!(px > 0)) return;
  const map = loadHeights();
  const key = heightKey(source, where);
  const rounded = Math.round(px);
  if (map.get(key) === rounded) return;
  map.delete(key);
  map.set(key, rounded);
  while (map.size > MAX_HEIGHTS) map.delete(map.keys().next().value!);
  try {
    localStorage.setItem(HEIGHTS_KEY, JSON.stringify(Object.fromEntries(map)));
  } catch {
    /* storage full or unavailable: only the jump comes back */
  }
}

/** Whether any quoted text in a diagram's settings (JSON, its quotes of either kind) could end a style rule and start another. */
function quotedRules(text: string): boolean {
  return /\\/.test(text) || [...text.replace(/'/g, '"').matchAll(/"([^"]*)"?/g)].some((m) => /[{}@]/.test(m[1]));
}

/**
 * The source with nothing that could write rules into Mermaid's stylesheet, which sits uncleaned in the page
 * while it draws: settings holding a bracket, escape or at-rule are dropped whole, and classDefs lose those
 * characters. A diagram with none of that is returned unchanged.
 */
export function plainStyles(source: string): string {
  let body = source.replace(/\r\n?/g, '\n');
  let head = '';
  let changed = false;
  // Front matter, as Mermaid finds it; a title on a line of its own is kept whatever the rest holds.
  const front = /^\s*---[^\S\n]*\n([\s\S]*?)\n[^\S\n]*---[^\S\n]*(?:\n|$)/.exec(body);
  if (front) {
    body = body.slice(front[0].length);
    let settings = front[1];
    if (/[{}\\@]/.test(settings.replace(/^title:[^\n]*$/m, ''))) {
      settings = /^title:[^\n{}\\@]*$/m.exec(settings)?.[0] ?? '';
      changed = true;
    }
    if (settings.trim()) head += `---\n${settings}\n---\n`;
  }
  // Settings anywhere in it, moved to the top, so none stands inside a class definition.
  body = body.replace(/%%\{[\s\S]*?\}%%/g, (directive) => {
    if (quotedRules(directive)) changed = true;
    else head += `${directive}\n`;
    return ' ';
  });
  if (body.includes('%%{')) changed = true; // never closed
  // [ \t], not \s: from every line start, \s ran over all the blank lines after it (80,000 of them took 4 s).
  body = body.replace(/%%\{/g, '%% ').replace(/^[ \t]*%%[^\n]*(?:\n|$)/gm, '');
  body = body.replace(/classDef\s+\S+\s+[^\n]*/gi, (def) => {
    const plain = def.replace(/[{}\\@]/g, '');
    if (plain !== def) changed = true;
    return plain;
  });
  return changed ? head + body : source;
}

/** Mermaid's maxTextSize, which a diagram can't change (see `secure` above). */
const MAX_DIAGRAM_CHARS = 50_000;

/** One diagram as an <img> (see asPicture). Calls are serialized; mermaid isn't re-entrant. */
export function renderMermaid(source: string, theme: 'light' | 'dark'): Promise<string> {
  // Mermaid draws nothing longer (its maxTextSize), but only after cleaning the text, in time that grows with its square.
  if (source.length > MAX_DIAGRAM_CHARS) return Promise.reject(new Error(`This diagram is too long to draw: over ${MAX_DIAGRAM_CHARS.toLocaleString('en')} characters.`));
  const key = `${theme}\u0000${source}`;
  const hit = cache.get(key);
  if (hit) return Promise.resolve(hit.img);
  const job = queue.then(async () => {
    const again = cache.get(key);
    if (again) return again.img;
    const mermaid = await load();
    configure(mermaid, theme);
    const id = `kbm-${++seq}`;
    try {
      // Runs of blank lines as one: Mermaid's own comment cleaning is slow over many of them, as plainStyles' was.
      const { svg } = await mermaid.render(id, plainStyles(source).replace(/\n\s*\n/g, '\n\n'));
      const picture = asPicture(svg, theme);
      cache.set(key, picture);
      // Let go with its cache entry, not with one <img>: the same drawing may be shown in several places (reading view,
      // an embed, the editor) or come back with an undo.
      // shortcut: one still on screen after 200 newer drawings can't be enlarged; give each <img> its own address if that's seen.
      if (cache.size > 200) {
        const [oldest, old] = cache.entries().next().value!;
        cache.delete(oldest);
        URL.revokeObjectURL(old.url);
      }
      return picture.img;
    } finally {
      document.getElementById(id)?.remove();
      document.getElementById(`d${id}`)?.remove();
    }
  });
  queue = job.catch(() => undefined);
  return job;
}

function mermaidErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error:\s*/, '').split('\n').slice(0, 6).join('\n');
}

// Drawn width as --w, so on a phone a wide diagram scrolls sideways at a readable size (prose.css).
function diagramWidth(img: string): string {
  const w = / width="(\d+)"/.exec(img)?.[1];
  return w ? ` style="--w:${w}px"` : '';
}

/** Fill every `.kb-mermaid` placeholder inside root with its drawing. */
export async function hydrateMermaid(root: HTMLElement, theme: 'light' | 'dark') {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>('.kb-mermaid')).filter(
    (el) => !(el.dataset.rendered === `${theme}:${(el.dataset.src ?? '').length}` && el.dataset.renderedSrc === el.dataset.src),
  );
  // Keep each diagram's space before the first one draws, so the text below doesn't jump.
  for (const el of blocks) {
    const known = knownDiagramHeight(decodeMermaidSource(el.dataset.src ?? ''), 'reading');
    if (known) el.style.minHeight = `${known}px`;
  }
  for (const el of blocks) {
    const encoded = el.dataset.src ?? '';
    const src = decodeMermaidSource(encoded);
    const token = String(++seq);
    el.dataset.token = token;
    try {
      const img = await renderMermaid(src, theme);
      if (el.dataset.token !== token || !el.isConnected) continue;
      el.innerHTML = `<div class="kb-mermaid-svg"${diagramWidth(img)}>${img}</div>`;
      el.style.minHeight = '';
      rememberDiagramHeight(src, 'reading', el.offsetHeight);
      el.classList.remove('is-error');
    } catch (err) {
      if (el.dataset.token !== token || !el.isConnected) continue;
      el.style.minHeight = '';
      el.classList.add('is-error');
      if (isChunkError(err)) {
        // Not the diagram's fault, and not marked as drawn: the next update tries again.
        el.innerHTML = `<div class="kb-mermaid-error"><strong>${OFFLINE_DIAGRAM_MESSAGE}</strong></div><pre class="kb-mermaid-pending">${escapeHtml(src)}</pre>`;
        continue;
      }
      el.innerHTML = `<div class="kb-mermaid-error"><strong>This diagram has a syntax error.</strong><pre>${escapeHtml(
        mermaidErrorMessage(err),
      )}</pre></div><pre class="kb-mermaid-pending">${escapeHtml(src)}</pre>`;
    }
    el.dataset.rendered = `${theme}:${encoded.length}`;
    el.dataset.renderedSrc = encoded;
  }
}

export function decodeMermaidSource(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

/** Starters for the slash menu's diagrams (Diagram and New diagram start from the flowchart). */
export const MERMAID_TEMPLATES: Array<{ id: string; code: string }> = [
  {
    id: 'flowchart',
    code: `flowchart TD
    A[Idea] --> B{Worth doing?}
    B -- Yes --> C[Plan it]
    B -- No --> D[Park it]
    C --> E[Ship it]`,
  },
  {
    id: 'sequence',
    code: `sequenceDiagram
    participant U as User
    participant A as App
    participant S as Server
    U->>A: Opens a note
    A->>S: GET /note
    S-->>A: Note content
    A-->>U: Rendered note`,
  },
  {
    id: 'mindmap',
    code: `mindmap
  root((Topic))
    Research
      Articles
      Interviews
    Ideas
      Quick wins
      Long shots
    Next steps`,
  },
  {
    id: 'gantt',
    code: `gantt
    title Project plan
    dateFormat YYYY-MM-DD
    section Discovery
    Research        :a1, 2026-01-05, 7d
    Interviews      :after a1, 5d
    section Build
    Prototype       :2026-01-19, 10d
    Launch          :milestone, 2026-02-02, 0d`,
  },
];
