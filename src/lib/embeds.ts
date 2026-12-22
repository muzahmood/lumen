/**
 * Other notes shown inside a note: "![[Note]]" embeds in reading view, and the preview that appears
 * when a pointer rests on a [[link]]. Their text comes from this device (what's open or not yet sent,
 * or the on-device copy of the library: already decrypted when the library is encrypted), or else is
 * fetched as opening the note would, and decrypted here. Nothing about them goes anywhere new.
 *
 * What's shown is read-only: its tick boxes are off and its diagrams and drawings can't be edited
 * from here (their line numbers are another note's, and would change this one).
 */
import { api } from './api';
import { decryptingAssets, hydrateAssets } from './assets';
import { knownText } from './liveEdit';
import { extractHeadings, headingSlug, renderMarkdown, type RenderEnv } from './markdown';
import { hydrateMermaid } from './mermaid';
import { useApp } from './store';
import { noteTitle, slugify } from './utils';

/** How many embeds deep: a note embedding one that embeds another, and no further. */
export const MAX_EMBED_DEPTH = 3;

/** How many a note shows in all: three levels of a dozen each would be 1,884 notes rendered, enough to stop the page. */
const MAX_EMBEDS = 100;

/** Notes being fetched, by id and the version the note list shows (so each is fetched once). */
const fetching = new Map<string, Promise<string | null>>();

/** A note's text, from this device if it has it, or fetched (and decrypted here). Null if it can't be read. */
export async function noteText(id: string): Promise<{ content: string; version: number } | null> {
  const known = knownText(id);
  if (known) return known;
  const version = useApp.getState().notes[id]?.version ?? 0;
  const key = `${id}:${version}`;
  let pending = fetching.get(key);
  if (!pending) {
    pending = api.getNote(id).then(
      (n) => n.content,
      () => null,
    );
    fetching.set(key, pending);
    // Forgotten once settled: a failure (offline) is tried again next time.
    void pending.finally(() => setTimeout(() => fetching.delete(key), 30_000));
  }
  const content = await pending;
  return content === null ? null : { content, version };
}

/**
 * The part of `md` under the heading named `heading` (by its words, as links name it, or by its id, as
 * a link's address has it): from that heading to the next one at its level or above. Headings are
 * those reading view finds (underlined, indented, in a quote or callout) and are matched as their ids
 * are made, so a link reaches the same heading here as there. Null if there's no such heading.
 */
export function noteSection(md: string, heading: string): string | null {
  const want = headingSlug(heading);
  const headings = extractHeadings(md);
  // By its words first; a repeated heading's own id ("step-2") as well.
  let at = headings.findIndex((h) => slugify(h.text) === want);
  if (at < 0) at = headings.findIndex((h) => h.id === `h-${want}`);
  if (at < 0) return null;
  const { line, level } = headings[at];
  const end = headings.slice(at + 1).find((h) => h.level <= level)?.line;
  // Lines counted as the renderer counts them (a lone \r ends one too).
  return md.split(/\r\n?|\n/).slice(line, end).join('\n').trimEnd();
}

export interface PartOptions {
  resolveTitle: RenderEnv['resolveTitle'];
  remoteImages: 'load' | 'ask';
}

/** A note (or one heading's part of it) rendered to show inside another, read-only. Null if it can't be read. */
export async function renderNotePart(
  id: string,
  heading: string | null,
  opts: PartOptions,
): Promise<{ html: string; version: number; found: boolean } | null> {
  const text = await noteText(id);
  if (!text) return null;
  const section = heading ? noteSection(text.content, heading) : text.content;
  if (section === null) return { html: '', version: text.version, found: false };
  const env: RenderEnv = { resolveTitle: opts.resolveTitle, drawingRevs: useApp.getState().drawingRevs, headings: [] };
  let html = renderMarkdown(section, env, { remoteImages: opts.remoteImages, assets: decryptingAssets() ? 'decrypt' : 'load' });
  if (env.pending) {
    // Maths or code colours still loading: once in, rendered again (or as it is, if they can't load).
    await env.pending.catch(() => undefined);
    html = renderMarkdown(section, env, { remoteImages: opts.remoteImages, assets: decryptingAssets() ? 'decrypt' : 'load' });
  }
  return { html: readOnly(html), version: text.version, found: true };
}

/** Rendered HTML made safe to show inside another note: nothing in it can change either note. */
function readOnly(html: string): string {
  const t = document.createElement('template');
  t.innerHTML = html;
  const root = t.content;
  for (const box of root.querySelectorAll<HTMLInputElement>('input.kb-task-box')) {
    box.disabled = true;
    box.removeAttribute('data-task-line');
  }
  // Editing a drawing from here would change lines of this note, not that one.
  for (const button of root.querySelectorAll('[data-action="edit-drawing"]')) button.remove();
  // Its headings aren't this note's: not in its outline, or where its #links go.
  for (const el of root.querySelectorAll('[id]')) el.removeAttribute('id');
  // So its #links (footnotes, [[#Heading]]) would jump to this note's instead. A link that makes a note stays.
  for (const a of root.querySelectorAll('a[href^="#"]:not([data-wikilink-new])')) a.removeAttribute('href');
  for (const el of root.querySelectorAll('[data-line], [data-line-end]')) {
    el.removeAttribute('data-line');
    el.removeAttribute('data-line-end');
  }
  return t.innerHTML;
}

export interface EmbedOptions extends PartOptions {
  theme: 'light' | 'dark';
  /** The note these are in, and those around it: none is shown inside itself. */
  within: string[];
  /** Embeds this showing may still render, shared by every level of it (MAX_EMBEDS). */
  budget?: { left: number };
}

/**
 * Fills in the "![[Note]]" embeds under `root` that aren't yet (or whose note has changed since), and
 * then theirs, up to MAX_EMBED_DEPTH. One that can't be (offline, deleted, too deep, itself) stays a link.
 */
export async function hydrateEmbeds(root: ParentNode, opts: EmbedOptions, depth = 1): Promise<void> {
  const budget = opts.budget ?? { left: MAX_EMBEDS };
  const spans = Array.from(root.querySelectorAll<HTMLElement>('span.kb-embed[data-embed-id]')).filter(
    // Only this level's: those inside a filled one are its own, filled with it.
    (el) => el.parentElement?.closest('.kb-embed-body') === (root instanceof Element ? root.closest('.kb-embed-body') : null),
  );
  await Promise.all(spans.map((span) => fill(span, { ...opts, budget }, depth)));
}

async function fill(span: HTMLElement, opts: EmbedOptions & { budget: { left: number } }, depth: number) {
  const id = span.dataset.embedId!;
  const heading = span.dataset.embedHeading ?? null;
  const inside = { ...opts, within: [...opts.within, id] };
  const listed = useApp.getState().notes[id];
  const version = listed && (knownText(id)?.version ?? listed.version);
  // Shown already: only the ones inside it may have changed since.
  if (listed && span.dataset.embedShown === String(version)) {
    const body = span.querySelector('.kb-embed-body');
    if (body) await hydrateEmbeds(body, inside, depth + 1);
    return;
  }
  if (depth > MAX_EMBED_DEPTH || opts.within.includes(id) || opts.budget.left <= 0) {
    span.classList.add('is-unshown');
    span.title = opts.within.includes(id)
      ? 'This note is already shown here'
      : depth > MAX_EMBED_DEPTH
        ? 'Shown in its own note (embedded too deeply here)'
        : 'Shown in its own note (this one shows too many)';
    return;
  }
  if (!listed || listed.deleted_at) return;
  opts.budget.left--;
  const part = await renderNotePart(id, heading, opts);
  if (!part || !span.isConnected) return;
  const title = `${noteTitle(listed.title)}${heading ? ` › ${heading}` : ''}`;
  const head = document.createElement('span');
  head.className = 'kb-embed-head';
  const link = span.querySelector<HTMLAnchorElement>('a.kb-embed-link');
  if (link) {
    link.textContent = title;
    head.append(link);
  }
  const body = document.createElement('span');
  body.className = 'kb-embed-body';
  if (part.found) body.innerHTML = part.html;
  else {
    const missing = document.createElement('span');
    missing.className = 'kb-embed-missing';
    missing.textContent = `There’s no heading “${heading}” in that note.`;
    body.append(missing);
  }
  span.replaceChildren(head, body);
  span.classList.add('is-filled');
  span.dataset.embedShown = String(part.version);
  hydrateAssets(body);
  void hydrateMermaid(body, opts.theme);
  await hydrateEmbeds(body, inside, depth + 1);
}
