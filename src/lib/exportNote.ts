/**
 * Exporting a note, from its ⋯ menu or Ctrl K.
 *
 * - Markdown: the note as a .md file, its title as a heading. When it has images, files or drawings,
 *   they go into a .zip beside it and the links point at those copies, so the note reads the same
 *   outside Lumen.
 * - PDF: the note, its title on top, laid out for paper in a print-only copy of the page, then the
 *   browser's print window, where "Save as PDF" makes the file (and the paper size is chosen). Text
 *   stays selectable and math, diagrams and drawings stay sharp, because the browser itself draws them.
 */
import { zipSync, strToU8, type Zippable } from 'fflate';
import { api, errorMessage } from './api';
import { decryptingAssets, hydrateAssetsNow } from './assets';
import { knownText } from './liveEdit';
import { renderMarkdown } from './markdown';
import { hydrateMermaid } from './mermaid';
import { loadExtras } from './renderExtras';
import { remoteImagesNow } from './imagePolicy';
import { toast, useApp } from './store';
import type { Note } from './types';
import { downloadBlob, escapeHtml, noteTitle, safeName, uploadSafeName } from './utils';

export type ExportNote = Pick<Note, 'id' | 'title' | 'content' | 'tags' | 'created_at' | 'updated_at'>;

const FILE_URL = /\/api\/files\/([A-Za-z0-9_-]{6,64})(?:\/([^\s)"'<>]*))?/g;
const DRAWING_URL = /\/api\/drawings\/([A-Za-z0-9_-]{6,64})\.svg(?:\?[^\s)"'<>]*)?/g;

interface Attachment {
  kind: 'file' | 'drawing';
  id: string;
  /** Where the copy goes in the .zip. */
  path: string;
  fetch: string;
  /** For drawings: the editable Excalidraw scene, saved alongside. */
  scene?: { path: string; fetch: string };
}

/** Images, files and drawings the note links to, each once (however many times it's linked). */
export function noteAttachments(content: string): Attachment[] {
  const out = new Map<string, Attachment>();
  for (const m of content.matchAll(FILE_URL)) {
    if (out.has(`f:${m[1]}`)) continue;
    let name = 'file';
    try {
      name = m[2] ? decodeURIComponent(m[2]) : name;
    } catch {
      /* keep the default */
    }
    out.set(`f:${m[1]}`, { kind: 'file', id: m[1], path: `attachments/${m[1]}-${uploadSafeName(name)}`, fetch: `/api/files/${m[1]}` });
  }
  for (const m of content.matchAll(DRAWING_URL)) {
    if (out.has(`d:${m[1]}`)) continue;
    out.set(`d:${m[1]}`, {
      kind: 'drawing',
      id: m[1],
      path: `drawings/${m[1]}.svg`,
      fetch: `/api/drawings/${m[1]}.svg`,
      scene: { path: `drawings/${m[1]}.excalidraw`, fetch: `/api/drawings/${m[1]}/scene` },
    });
  }
  return [...out.values()];
}

/** Links that only work inside Lumen (other notes, uploads left out) point back at this Lumen. */
function absoluteLinks(md: string): string {
  return md.replace(/(\]\(|<|src=")\/(api|note)\//g, (_m, lead: string, kind: string) => `${lead}${location.origin}/${kind}/`);
}

/** The note as Markdown: a .md file, or a .zip with its attachments. `missing` counts files that couldn't be fetched. */
export async function exportMarkdown(note: ExportNote): Promise<{ blob: Blob; filename: string; missing: number }> {
  const name = safeName(noteTitle(note.title));
  const head = note.title.trim() && !/^#\s/.test(note.content.trimStart()) ? `# ${note.title.trim()}\n\n` : '';
  const attachments = noteAttachments(note.content);

  if (!attachments.length) {
    const text = head + absoluteLinks(note.content);
    return { blob: new Blob([text], { type: 'text/markdown;charset=utf-8' }), filename: `${name}.md`, missing: 0 };
  }

  const zip: Zippable = {};
  const included = new Map<string, string>();
  let missing = 0;
  for (const a of attachments) {
    try {
      // Decrypted when the library is encrypted: the copy in the .zip is readable.
      zip[a.path] = [await api.assetBytes(a.fetch), { level: /\.(png|jpe?g|gif|webp|avif|mp4|webm|mov|mp3|m4a|zip|pdf)$/i.test(a.path) ? 0 : 6 }];
      if (a.scene) {
        // The editable scene is a bonus (open it at excalidraw.com); the picture is what matters.
        const scene = await api.assetBytes(a.scene.fetch).catch(() => null);
        if (scene) zip[a.scene.path] = scene;
      }
      included.set(`${a.kind}:${a.id}`, a.path);
    } catch {
      // Not reachable (offline, deleted): its link keeps pointing at Lumen instead.
      missing++;
    }
  }
  const body = note.content
    .replace(FILE_URL, (m, id: string) => included.get(`file:${id}`) ?? m)
    .replace(DRAWING_URL, (m, id: string) => included.get(`drawing:${id}`) ?? m);
  zip[`${name}.md`] = strToU8(head + absoluteLinks(body));
  const data = zipSync(zip);
  return { blob: new Blob([data as BlobPart], { type: 'application/zip' }), filename: `${name}.zip`, missing };
}

function waitForImage(img: HTMLImageElement): Promise<void> {
  if (img.complete) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => resolve();
    img.addEventListener('load', done, { once: true });
    img.addEventListener('error', done, { once: true });
    setTimeout(done, 10_000);
  });
}

/**
 * Lays the note out in a print-only copy of the page and opens the print window. Resolves once the print
 * window has been opened.
 */
export async function printNote(note: ExportNote): Promise<void> {
  // A copy left behind by an earlier export whose print window never reported closing.
  document.querySelectorAll('.export-print, style[data-export-page]').forEach((el) => el.remove());

  const { notes, drawingRevs } = useApp.getState();
  const titles = new Map<string, string>();
  for (const n of Object.values(notes)) {
    const key = n.title.trim().toLowerCase();
    if (key && !n.deleted_at && !titles.has(key)) titles.set(key, n.id);
  }
  // Formulas and code colours, which load on demand. Offline without them, the TeX and plain code print.
  await loadExtras().catch(() => undefined);
  const html = renderMarkdown(
    note.content,
    { resolveTitle: (t) => titles.get(t.toLowerCase()) ?? null, drawingRevs, headings: [] },
    // Images from other websites as reading view shows them: under "Ask first" they print as their
    // placeholder (each fetch would tell that site).
    { assets: decryptingAssets() ? 'decrypt' : 'load', remoteImages: remoteImagesNow() },
  );

  const root = document.createElement('div');
  root.className = 'export-print';
  root.innerHTML = `<h1 class="export-title">${escapeHtml(noteTitle(note.title))}</h1><article class="kb-prose">${html}</article>`;

  // Paper has no app around it: links to other notes open them in Lumen, a link to a note that
  // doesn't exist yet is plain text, and buttons for editing are left out.
  root.querySelectorAll<HTMLAnchorElement>('a[href^="/"]').forEach((a) => a.setAttribute('href', location.origin + a.getAttribute('href')));
  root.querySelectorAll('a.kb-wikilink.is-missing').forEach((a) => a.replaceWith(document.createTextNode(a.textContent ?? '')));
  root.querySelectorAll('button').forEach((b) => b.remove());
  // Collapsed sections can't be opened on paper.
  root.querySelectorAll('details').forEach((d) => (d.open = true));
  // Hidden from the screen, so lazy images would never load: fetch them now.
  root.querySelectorAll('img').forEach((img) => (img.loading = 'eager'));

  document.body.appendChild(root);
  // Encrypted images and drawings are decrypted now: paper can't wait for them to scroll into view.
  await hydrateAssetsNow(root);
  await hydrateMermaid(root, 'light');
  root.querySelectorAll('.kb-block-edit').forEach((b) => b.remove());
  await Promise.all(Array.from(root.querySelectorAll('img'), waitForImage));
  await document.fonts?.ready;

  const page = document.createElement('style');
  page.dataset.exportPage = '';
  page.textContent = '@page { margin: 18mm 16mm 20mm; }';
  document.head.appendChild(page);
  document.body.classList.add('is-exporting');
  const previousTitle = document.title;
  // The PDF's name: browsers take it from the page title, which only says what kind of page it is (as pageTitle
  // in store.ts has it): browsers keep titles in their history, and may sync it.
  document.title = 'Note';

  const cleanup = () => {
    root.remove();
    page.remove();
    document.body.classList.remove('is-exporting');
    document.title = previousTitle;
  };
  window.addEventListener('afterprint', cleanup, { once: true });
  window.print();
}

/** Exports note `id` as this device has it (from the server when it doesn't have the text). */
export async function exportNote(id: string, format: 'pdf' | 'md'): Promise<void> {
  try {
    const meta = useApp.getState().notes[id];
    const known = knownText(id);
    const note: ExportNote = meta && known ? { ...meta, content: known.content } : await api.getNote(id);
    if (format === 'pdf') return await printNote(note);
    const { blob, filename, missing } = await exportMarkdown(note);
    downloadBlob(blob, filename);
    if (missing) {
      toast(`Downloaded ${filename}, but ${missing} ${missing === 1 ? 'attachment' : 'attachments'} couldn’t be fetched; ${missing === 1 ? 'its link points' : 'their links point'} to Lumen instead.`, {
        kind: 'error',
      });
    } else {
      toast(`Downloaded ${filename}`, { kind: 'success' });
    }
  } catch (err) {
    toast(`Couldn’t export the note: ${errorMessage(err)}`, { kind: 'error' });
  }
}
