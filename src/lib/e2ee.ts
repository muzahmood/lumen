// End-to-end encryption of notes, and the jobs the server can't do as it can't read them (search, backlinks, files in use).
// Each ciphertext is bound to its note/folder and field via AES-GCM additional data, so the server can't swap fields
// between notes. History snapshots are byte copies of the note's ciphertext, so they share its contexts.
import { cleanTags, cleanTitle, makeExcerpt, makeInfo, makeLinks } from '../../shared/noteText';
import { api, ApiError, type Codec, type NewNote, type NotePatch } from './api';
import { decryptBytes, decryptText, encryptBytes, encryptText, fromBase64Url, toBase64Url } from './crypto';
import { forgetLibrary, libraryDocs, onLibrarySynced, syncLibrary } from './library';
import { loadAll, useApp } from './store';
import type { ParsedQuery } from './searchQuery';
import type { Backlink, Folder, Note, NoteInfo, NoteLinks, NoteMeta, Sealed, SearchHit, Version, VersionInfo } from './types';
import { newId } from './utils';

const ctx = {
  content: (id: string) => `lumen/1/note/${id}/content`,
  title: (id: string) => `lumen/1/note/${id}/title`,
  tags: (id: string) => `lumen/1/note/${id}/tags`,
  preview: (id: string) => `lumen/1/note/${id}/preview`,
  folder: (id: string) => `lumen/1/folder/${id}/name`,
  /** An upload's own key, name and type, wrapped by the master key; and its bytes, under its own key. */
  fileMeta: (id: string) => `lumen/1/file/${id}/meta`,
  fileBody: (id: string) => `lumen/1/file/${id}/body`,
  /** A drawing revision's own key, wrapped by the master key; and its parts, under that key. */
  drawingKey: (id: string) => `lumen/1/drawing/${id}/key`,
  drawingPart: (id: string, part: 'scene' | 'svg') => `lumen/1/drawing/${id}/${part}`,
  /** The settings that follow the person to every device (settingsSync.ts). */
  settings: 'lumen/1/settings',
};

/** A random key per file or drawing revision, wrapped by the master key. */
async function newDataKey(): Promise<{ key: CryptoKey; raw: string }> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  return { key, raw: toBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', key))) };
}

function importDataKey(raw: string): Promise<CryptoKey> {
  const bytes = fromBase64Url(raw);
  if (bytes.length !== 32) throw new Error('Bad key');
  return crypto.subtle.importKey('raw', bytes as BufferSource, { name: 'AES-GCM' }, false, ['decrypt']);
}

const UNREADABLE_FILE = 'This file can’t be decrypted. It was encrypted with a different key, or changed outside Lumen.';

/** The server stores at most this much ciphertext for a note (D1 rows are capped at 2 MB). */
const MAX_CIPHER = 1_800_000;
const TOO_LARGE = 'This note is too large to encrypt (the limit is about 1.3 MB of text). Split it into smaller notes.';
const UNREADABLE_TITLE = 'Can’t decrypt this note';

// Plaintext from the server is treated as undecryptable: listed so it can be deleted, but never shown, opened,
// restored or encrypted as the person's own.
const REFUSED_TITLE = 'Unencrypted note';
const REFUSED_NOTE =
  'This note isn’t encrypted, so Lumen won’t open it. Once your notes are encrypted Lumen never saves one unencrypted, so this one was put on the server some other way. You can move it to the trash from the note list.';
const REFUSED_VERSION =
  'This version isn’t encrypted, so Lumen won’t open it. Once your notes are encrypted Lumen never saves one unencrypted, so this one was put on the server some other way.';

const utf8 = new TextEncoder();

/** What the remembered titles, tags and previews are sealed under when kept on the device (sealMemo). */
const MEMO_CONTEXT = 'lumen/1/local/list-memo';

// A note's preview: its excerpt and list summary (makeExcerpt, makeInfo), plus its links (`l`) so backlinks come
// from the note list. Raise `v` when how it's made changes: older previews are remade in the background (upgradePreviews).
const PREVIEW_VERSION = 6;

function previewOf(content: string): string {
  return JSON.stringify({ v: PREVIEW_VERSION, e: makeExcerpt(content), i: JSON.parse(makeInfo(content)) as NoteInfo, l: makeLinks(content) });
}

const NO_LINKS: NoteLinks = Object.freeze({ n: [], w: [] }) as NoteLinks;

function linksOf(value: unknown): NoteLinks | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { n, w } = value as { n?: unknown; w?: unknown };
  if (!Array.isArray(n) || !Array.isArray(w)) return undefined;
  return { n: n.filter((x): x is string => typeof x === 'string'), w: w.filter((x): x is string => typeof x === 'string') };
}

/** Encrypts a note's preview with the unlocked key (set while a codec is in use). */
let sealPreview: ((id: string, content: string) => Promise<string>) | null = null;

/** Decrypts with the current key, or else an earlier one: text written before a key replacement (Lumen no longer makes them). */
async function decryptAny(keys: { key: CryptoKey; older: CryptoKey[] }, cipher: string, context: string): Promise<string> {
  try {
    return await decryptText(keys.key, cipher, context);
  } catch (err) {
    for (const k of keys.older) {
      try {
        return await decryptText(k, cipher, context);
      } catch {
        /* not this one */
      }
    }
    throw err;
  }
}

export function createCodec(key: CryptoKey, older: CryptoKey[] = []): Codec {
  const keys = { key, older };
  // Small fields are decrypted on every list refresh, so their plaintext is remembered. Keyed by context too, so
  // a ciphertext copied onto another note or field still has to pass decryption there (and fails).
  const memo = new Map<string, string>();
  const memoKey = (cipher: string, context: string) => `${context}|${cipher}`;

  async function sealSmall(text: string, context: string): Promise<string> {
    const cipher = await encryptText(key, text, context);
    memo.set(memoKey(cipher, context), text);
    return cipher;
  }

  async function openSmall(cipher: string | undefined, context: string): Promise<string | null> {
    if (!cipher) return null;
    const known = memo.get(memoKey(cipher, context));
    if (known !== undefined) return known;
    try {
      const text = await decryptAny(keys, cipher, context);
      // About 20,000 notes; past that drop the oldest quarter, not all, so a large library isn't decrypted afresh each refresh.
      if (memo.size > 60_000) {
        let drop = 15_000;
        for (const k of memo.keys()) {
          memo.delete(k);
          if (--drop === 0) break;
        }
      }
      memo.set(memoKey(cipher, context), text);
      return text;
    } catch {
      return null;
    }
  }

  async function sealBody(id: string, content: string): Promise<string> {
    const cipher = await encryptText(key, content, ctx.content(id));
    if (cipher.length > MAX_CIPHER) throw new ApiError(413, 'too_large', TOO_LARGE);
    return cipher;
  }

  function parse<T>(text: string | null, fallback: T): T {
    if (text === null) return fallback;
    try {
      return JSON.parse(text) as T;
    } catch {
      return fallback;
    }
  }

  async function openMeta(meta: NoteMeta): Promise<NoteMeta> {
    if (!meta.enc) {
      const { sealed: _s, ...rest } = meta;
      return { ...rest, title: REFUSED_TITLE, tags: [], excerpt: '', info: {}, links: NO_LINKS };
    }
    const s: Sealed = meta.sealed ?? {};
    const [title, tags, preview] = await Promise.all([
      openSmall(s.t, ctx.title(meta.id)),
      openSmall(s.g, ctx.tags(meta.id)),
      openSmall(s.p, ctx.preview(meta.id)),
    ]);
    const p = parse<{ v?: unknown; e?: unknown; i?: unknown; l?: unknown } | null>(preview, null);
    const tagList = parse<unknown>(tags, []);
    const { sealed: _s, ...rest } = meta;
    // An unreadable preview links nowhere, so it doesn't send every backlinks lookup down the slow path;
    // a readable one that predates links leaves `links` unset, for the one-time upgrade.
    const links = p ? linksOf(p.l) : NO_LINKS;
    const opened: NoteMeta & { titleUnreadable?: boolean } = {
      ...rest,
      title: title ?? UNREADABLE_TITLE,
      tags: Array.isArray(tagList) ? tagList.filter((t): t is string => typeof t === 'string') : [],
      excerpt: typeof p?.e === 'string' ? p.e : '',
      info: p?.i && typeof p.i === 'object' ? (p.i as NoteInfo) : {},
      ...(links ? { links } : {}),
      // An unreadable preview has nothing to remake it from, so it doesn't count as out of date.
      pv: p ? (typeof p.v === 'number' ? p.v : 1) : PREVIEW_VERSION,
      // Shown as no tags, but an edit mustn't save that over tags that are there.
      ...(s.g && tags === null ? { tagsUnreadable: true } : {}),
      // Likewise the title: shown as a stand-in, which a backup mustn't keep as the note's title.
      ...(title === null ? { titleUnreadable: true } : {}),
    };
    return opened;
  }

  async function openNote(note: Note): Promise<Note> {
    if (!note.enc) throw new ApiError(422, 'unencrypted', REFUSED_NOTE);
    const [meta, content] = await Promise.all([
      openMeta(note),
      decryptAny(keys, note.content, ctx.content(note.id)).catch(() => {
        throw new ApiError(
          422,
          'undecryptable',
          'This note can’t be decrypted. It was encrypted with a different key, or changed outside Lumen.',
        );
      }),
    ]);
    return { ...meta, content };
  }

  const codec: Codec = {
    openMeta,
    openNote,

    async sealMemo(noteIds, folderIds) {
      const wanted = new Set<string>();
      for (const id of noteIds) wanted.add(ctx.title(id)).add(ctx.tags(id)).add(ctx.preview(id));
      for (const id of folderIds) wanted.add(ctx.folder(id));
      // The last two of each field (memo is in insertion order): the current one, and the one before should the newest save not land.
      const last = new Map<string, Array<[string, string]>>();
      for (const [k, text] of memo) {
        const context = k.slice(0, k.indexOf('|'));
        if (!wanted.has(context)) continue;
        const kept = last.get(context);
        if (!kept) last.set(context, [[k, text]]);
        else {
          kept.push([k, text]);
          if (kept.length > 2) kept.shift();
        }
      }
      return encryptBytes(key, utf8.encode(JSON.stringify([...last.values()].flat())), MEMO_CONTEXT);
    },

    async openMemo(sealed) {
      let entries: unknown;
      try {
        entries = JSON.parse(new TextDecoder().decode(await decryptBytes(key, sealed, MEMO_CONTEXT)));
      } catch {
        return 0;
      }
      if (!Array.isArray(entries)) return 0;
      let added = 0;
      for (const e of entries) {
        // Keyed by context and ciphertext as openSmall keeps them, so an entry only matches that ciphertext in that place.
        if (!Array.isArray(e) || typeof e[0] !== 'string' || typeof e[1] !== 'string' || memo.has(e[0])) continue;
        memo.set(e[0], e[1]);
        added++;
      }
      return added;
    },

    async openFolder(folder: Folder): Promise<Folder> {
      const { sealed: _s, ...rest } = folder;
      // Stand-in names are marked nameUnreadable so a backup made here doesn't restore them over the real name.
      if (!folder.enc) return { ...rest, name: 'Unencrypted folder', nameUnreadable: true };
      const name = await openSmall(folder.sealed, ctx.folder(folder.id));
      return name === null ? { ...rest, name: 'Locked folder', nameUnreadable: true } : { ...rest, name };
    },

    async openVersionInfo(noteId: string, info: VersionInfo): Promise<VersionInfo> {
      const { sealed: _s, ...rest } = info;
      if (!info.enc) return { ...rest, title: 'Unencrypted version' };
      const title = await openSmall(info.sealed?.t, ctx.title(noteId));
      // `size` is the ciphertext's length; show roughly the text's.
      return { ...rest, title: title ?? '', size: Math.max(0, Math.round(((info.size - 3) * 3) / 4) - 28) };
    },

    async openVersion(version: Version, noteId: string): Promise<Version> {
      if (!version.enc) throw new ApiError(422, 'unencrypted', REFUSED_VERSION);
      // As a version of the note asked for, not whichever the server names: another note's text fails here, not restored into this one.
      const [title, content] = await Promise.all([
        openSmall(version.sealed?.t, ctx.title(noteId)),
        decryptAny(keys, version.content, ctx.content(noteId)).catch(() => {
          throw new ApiError(422, 'undecryptable', 'This version can’t be decrypted.');
        }),
      ]);
      const { sealed: _s, ...rest } = version;
      return { ...rest, note_id: noteId, title: title ?? '', content, ...(title === null ? { titleUnreadable: true } : {}) };
    },

    async sealNew(data: NewNote): Promise<Record<string, unknown>> {
      // Ciphertext is bound to the note's id, so the id is chosen here rather than by the server.
      const id = data.id ?? newId();
      const content = data.content ?? '';
      const [body, t, g, p] = await Promise.all([
        sealBody(id, content),
        sealSmall(cleanTitle(data.title), ctx.title(id)),
        sealSmall(JSON.stringify(cleanTags(data.tags ?? [])), ctx.tags(id)),
        sealSmall(previewOf(content), ctx.preview(id)),
      ]);
      return {
        id,
        folder_id: data.folder_id ?? null,
        pinned: data.pinned ?? false,
        restore: data.restore,
        created_at: data.created_at,
        updated_at: data.updated_at,
        deleted_at: data.deleted_at,
        enc: true,
        content: body,
        sealed: { t, g, p },
      };
    },

    async sealPatch(id: string, patch: NotePatch): Promise<Record<string, unknown>> {
      const { title, content, tags, ...rest } = patch;
      if (title === undefined && content === undefined && tags === undefined) return rest;
      const sealed: Sealed = {};
      const out: Record<string, unknown> = { ...rest, enc: true, sealed };
      await Promise.all([
        title !== undefined && sealSmall(cleanTitle(title), ctx.title(id)).then((c) => (sealed.t = c)),
        tags !== undefined && sealSmall(JSON.stringify(cleanTags(tags)), ctx.tags(id)).then((c) => (sealed.g = c)),
        content !== undefined && sealBody(id, content).then((c) => (out.content = c)),
        content !== undefined && sealSmall(previewOf(content), ctx.preview(id)).then((c) => (sealed.p = c)),
      ]);
      return out;
    },

    sealSettings: (json: string) => sealSmall(json, ctx.settings),
    openSettings: (cipher: string) => openSmall(cipher, ctx.settings),

    async sealFolder(id: string, data: Partial<Folder>): Promise<Record<string, unknown>> {
      const { name, enc: _e, sealed: _s, ...rest } = data;
      const creating = !id;
      const folderId = id || newId();
      if (name === undefined) return creating ? { ...rest, id: folderId } : rest;
      const clean = cleanTitle(name);
      if (!clean) throw new ApiError(400, 'bad_name', 'Folder name is required.');
      return { ...rest, id: folderId, enc: true, sealed: await sealSmall(clean, ctx.folder(folderId)) };
    },

    search: (query, limit, signal, keep) => searchNotes(query, limit, signal, keep),
    backlinks: (id) => findBacklinks(id),
    referencedFiles: () => referencedFiles(),

    async sealFile(id, bytes, meta) {
      const dk = await newDataKey();
      const [body, sealed] = await Promise.all([
        encryptBytes(dk.key, bytes, ctx.fileBody(id)),
        sealSmall(JSON.stringify({ k: dk.raw, n: meta.name, t: meta.mime }), ctx.fileMeta(id)),
      ]);
      return { body, sealed };
    },

    async openFileMeta(id, sealed) {
      const meta = await openFileKey(id, sealed);
      return meta ? { name: meta.name, mime: meta.mime } : null;
    },

    async openFile(id, sealed, body) {
      const meta = await openFileKey(id, sealed);
      if (!meta) throw new ApiError(422, 'undecryptable', UNREADABLE_FILE);
      try {
        const bytes = await decryptBytes(await importDataKey(meta.k), body, ctx.fileBody(id));
        return { bytes, name: meta.name, mime: meta.mime };
      } catch {
        throw new ApiError(422, 'undecryptable', UNREADABLE_FILE);
      }
    },

    async sealDrawing(id, parts) {
      const dk = await newDataKey();
      const [scene, svg, sealed] = await Promise.all([
        encryptBytes(dk.key, utf8.encode(parts.scene), ctx.drawingPart(id, 'scene')),
        encryptBytes(dk.key, utf8.encode(parts.svg), ctx.drawingPart(id, 'svg')),
        encryptText(key, JSON.stringify({ k: dk.raw }), ctx.drawingKey(id)),
      ]);
      return { scene, svg, sealed };
    },

    async openDrawing(id, part, sealed, body) {
      try {
        const { k } = JSON.parse(await decryptAny(keys, sealed, ctx.drawingKey(id))) as { k: string };
        return new TextDecoder().decode(await decryptBytes(await importDataKey(k), body, ctx.drawingPart(id, part)));
      } catch {
        throw new ApiError(422, 'undecryptable', 'This drawing can’t be decrypted. It was encrypted with a different key, or changed outside Lumen.');
      }
    },
  };

  /** An upload's own key, name and type (memoised like the other small fields), or null. */
  async function openFileKey(id: string, sealed: string): Promise<{ k: string; name: string; mime: string } | null> {
    const text = await openSmall(sealed, ctx.fileMeta(id));
    const v = parse<{ k?: unknown; n?: unknown; t?: unknown } | null>(text, null);
    if (!v || typeof v.k !== 'string') return null;
    return {
      k: v.k,
      name: typeof v.n === 'string' && v.n ? v.n : 'file',
      mime: typeof v.t === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(v.t) ? v.t : 'application/octet-stream',
    };
  }
  sealPreview = (id, content) => sealSmall(previewOf(content), ctx.preview(id));
  return codec;
}

/** Typographic apostrophes read as the plain one, so "don't" finds "don’t". */
const foldMemo = new Map<string, string>([
  ['\u2019', "'"],
  ['\u2018', "'"],
  ['\u201b', "'"],
  ['\u02bc', "'"],
]);

/** Lowercase and strip accents one UTF-16 unit at a time, so positions in the result match the original. */
export function fold(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 128) {
      out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : text[i];
      continue;
    }
    const ch = text[i];
    let f = foldMemo.get(ch);
    if (f === undefined) {
      const base = code >= 0xd800 && code <= 0xdfff ? ch : ch.normalize('NFD')[0].toLowerCase();
      f = base.length === 1 ? base : ch;
      foldMemo.set(ch, f);
    }
    out += f;
  }
  return out;
}

const WORD = /[\p{L}\p{N}_]/u;

/** Positions where `term` starts a word in `hay` (both folded), up to `cap`. */
function wordStarts(hay: string, term: string, cap: number, from = 0, to = hay.length): number[] {
  const out: number[] = [];
  let i = hay.indexOf(term, from);
  while (i !== -1 && i < to && out.length < cap) {
    if (i === 0 || !WORD.test(hay[i - 1])) out.push(i);
    i = hay.indexOf(term, i + 1);
  }
  return out;
}

/** Positions where `phrase` stands as whole words in `hay`: "next quarter" but not "next quarterly". */
function wholeWords(hay: string, phrase: string, cap: number): number[] {
  const out: number[] = [];
  for (const i of wordStarts(hay, phrase, Infinity)) {
    const after = hay[i + phrase.length];
    if (after === undefined || !WORD.test(after)) out.push(i);
    if (out.length >= cap) break;
  }
  return out;
}

/** The words of a query: each a prefix to match. */
function queryTerms(q: string): string[] {
  return q
    .replace(/[\u0000-\u001f]/g, ' ')
    .split(/\s+/)
    .map((t) => fold(t.replace(/^#/, '').replace(/"/g, '').trim()))
    .filter((t) => t.length > 0)
    .slice(0, 12);
}

/** A short passage around the first match, with matches marked \u0001…\u0002. */
function snippetOf(text: string, folded: string, terms: string[]): string {
  let pos = -1;
  for (const t of terms) {
    const [p] = wordStarts(folded, t, 1);
    if (p !== undefined && (pos === -1 || p < pos)) pos = p;
  }
  if (pos === -1) return makeExcerpt(text).slice(0, 160);
  let start = Math.max(0, pos - 50);
  if (start > 0) {
    const space = text.indexOf(' ', start);
    if (space !== -1 && space < pos) start = space + 1;
  }
  let end = Math.min(text.length, pos + 150);
  if (end < text.length) {
    const space = text.lastIndexOf(' ', end);
    if (space > pos) end = space;
  }
  const ranges: Array<[number, number]> = [];
  for (const t of terms) for (const p of wordStarts(folded, t, 20, start, end)) ranges.push([p, Math.min(p + t.length, end)]);
  ranges.sort((a, b) => a[0] - b[0]);
  let out = '';
  let at = start;
  for (const [a, b] of ranges) {
    if (a < at) continue;
    out += `${text.slice(at, a)}\u0001${text.slice(a, b)}\u0002`;
    at = b;
  }
  out += text.slice(at, end);
  // Line breaks kept, so snippetToHtml can tell a list marker or task box at a line's start from text.
  return `${start > 0 ? '…' : ''}${out.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim()}${end < text.length ? '…' : ''}`;
}

/** Searches the text on this device: words as word prefixes, phrases as written, none of `without`, only notes `keep` passes. */
async function searchNotes(query: ParsedQuery, limit: number, signal?: AbortSignal, keep: (m: NoteMeta) => boolean = () => true): Promise<SearchHit[]> {
  const terms = queryTerms(query.words.join(' '));
  const phrases = query.phrases.map((p) => fold(p.replace(/\s+/g, ' ').trim())).filter(Boolean);
  const without = query.without.map((w) => fold(w.replace(/\s+/g, ' ').trim())).filter(Boolean);
  const needsText = terms.length + phrases.length + without.length > 0;
  if (needsText) await syncLibrary();
  if (signal?.aborted) throw new DOMException('Search cancelled', 'AbortError');
  const docs = libraryDocs();
  const hits: Array<{ meta: NoteMeta; score: number; text: string; folded: string }> = [];
  for (const meta of Object.values(useApp.getState().notes)) {
    if (meta.deleted_at || !keep(meta)) continue;
    if (!needsText) {
      hits.push({ meta, score: 0, text: meta.excerpt, folded: '' });
      continue;
    }
    const doc = docs.get(meta.id);
    const text = doc?.content ?? meta.excerpt;
    const folded = doc ? (doc.folded ??= fold(doc.content)) : fold(text);
    const title = fold(meta.title);
    const tags = fold(meta.tags.join(' '));
    // Whitespace runs match as one space; the \u0000 (no query contains it) keeps matches from spanning title, tags and text.
    const flat = phrases.length || without.length ? `${title}\u0000${tags}\u0000${folded}`.replace(/\s+/g, ' ') : '';
    if (without.some((w) => wordStarts(flat, w, 1).length)) continue;
    let score = 0;
    let all = true;
    for (const t of terms) {
      // Weighted: title, then tags, then the body.
      const s = wordStarts(title, t, 5).length * 8 + wordStarts(tags, t, 5).length * 4 + wordStarts(folded, t, 10).length;
      if (!s) {
        all = false;
        break;
      }
      score += s;
    }
    for (const p of phrases) {
      if (!all) break;
      const s = wholeWords(flat, p, 10).length;
      if (!s) all = false;
      score += s * 2;
    }
    if (all) hits.push({ meta, score, text, folded });
  }
  hits.sort((a, b) => b.score - a.score || b.meta.updated_at - a.meta.updated_at);
  if (!needsText) {
    return hits.slice(0, limit).map(({ meta }) => ({ id: meta.id, title: meta.title, folder_id: meta.folder_id, updated_at: meta.updated_at, tags: meta.tags, snippet: meta.excerpt }));
  }
  terms.push(...phrases);
  return hits.slice(0, limit).map(({ meta, text, folded }) => ({
    id: meta.id,
    title: meta.title,
    folder_id: meta.folder_id,
    updated_at: meta.updated_at,
    tags: meta.tags,
    snippet: snippetOf(text, folded, terms),
  }));
}

// Notes linking to `id`, from the links in each note's preview, so none is downloaded. Only notes whose preview
// predates links are read in full, and their previews upgraded once.
async function findBacklinks(id: string): Promise<Backlink[]> {
  let metas = useApp.getState().notes;
  const others = () => Object.values(metas).filter((m) => !m.deleted_at && m.id !== id);
  if (others().some((m) => !m.links)) {
    await syncLibrary();
    void upgradePreviews();
    metas = useApp.getState().notes;
  }
  const docs = libraryDocs();
  const title = metas[id]?.title.trim() ?? '';
  const key = title.toLowerCase();
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wiki = title ? new RegExp(`\\[\\[\\s*${escaped}\\s*(\\||#|\\]\\])`, 'i') : null;
  const out: Backlink[] = [];
  for (const m of others()) {
    let linked: boolean;
    if (m.links) {
      linked = m.links.n.includes(id) || (!!key && m.links.w.includes(key));
    } else {
      const content = docs.get(m.id)?.content;
      linked = !!content && (content.includes(`/note/${id}`) || !!wiki?.test(content));
    }
    if (!linked) continue;
    out.push({ id: m.id, title: m.title, excerpt: m.excerpt, updated_at: m.updated_at });
    if (out.length >= 50) break;
  }
  return out;
}

let upgrading: Promise<void> | null = null;

/** An encrypted note whose preview was made by an earlier version (or predates links): remade from its text. */
const staleNote = (m: NoteMeta) => m.enc && !m.deleted_at && (!m.links || (m.pv ?? 1) < PREVIEW_VERSION);

// Remakes stale previews from this device's copy of the text, stored only if the note is still at that version;
// nothing else about the note changes. Notes edited meanwhile get the new preview with their next save.
function upgradePreviews(): Promise<void> {
  upgrading ??= (async () => {
    const seal = sealPreview;
    if (!seal) return;
    const pending: Array<{ id: string; version: number; p: string; meta: Pick<NoteMeta, 'excerpt' | 'info' | 'links' | 'pv'> }> = [];
    const docs = libraryDocs();
    for (const m of Object.values(useApp.getState().notes)) {
      const doc = docs.get(m.id);
      if (!staleNote(m) || !doc || doc.version !== m.version) continue;
      pending.push({
        id: m.id,
        version: m.version,
        p: await seal(m.id, doc.content),
        meta: { excerpt: makeExcerpt(doc.content), info: JSON.parse(makeInfo(doc.content)) as NoteInfo, links: makeLinks(doc.content), pv: PREVIEW_VERSION },
      });
    }
    for (let i = 0; i < pending.length; i += 50) {
      const batch = pending.slice(i, i + 50);
      const { updated } = await api.sealPreviews(batch.map(({ id, version, p }) => ({ id, version, p })));
      const done = new Set(updated);
      useApp.setState((s) => {
        const notes = { ...s.notes };
        for (const item of batch) if (done.has(item.id) && notes[item.id]) notes[item.id] = { ...notes[item.id], ...item.meta };
        return { notes };
      });
    }
  })()
    .catch(() => undefined)
    .finally(() => (upgrading = null));
  return upgrading;
}

/** Remakes out-of-date previews from the copy on this device, if any are out of date. */
export function refreshStalePreviews(): Promise<void> {
  return Object.values(useApp.getState().notes).some(staleNote) ? upgradePreviews() : Promise.resolve();
}

onLibrarySynced(() => void refreshStalePreviews());

/** Ids of the uploads and drawings any note links to, trashed notes included (unsent edits: see cleanup.ts). */
async function referencedFiles(): Promise<string[]> {
  // Against the current note list: a file missed here would be offered for deletion.
  await loadAll(true);
  forgetLibrary();
  await syncLibrary();
  const docs = libraryDocs();
  // A note made here offline (version 0) has no copy yet: its text is among the unsent edits.
  const metas = Object.values(useApp.getState().notes).filter((m) => m.version !== 0);
  // A note that can't be decrypted (or fetched) may still link to files: without its text, they'd look unused.
  const unread = metas.filter((m) => docs.get(m.id)?.version !== m.version).length;
  if (unread) {
    throw new Error(
      `${unread === 1 ? 'A note' : `${unread} notes`} couldn’t be read, so Lumen can’t tell which files ${
        unread === 1 ? 'it uses' : 'they use'
      }. Nothing was removed.`,
    );
  }
  const ids = new Set<string>();
  const re = /\/api\/(?:files|drawings)\/([A-Za-z0-9_-]{6,64})/g;
  for (const d of docs.values()) for (const m of d.content.matchAll(re)) ids.add(m[1]);
  return [...ids];
}
