/**
 * Every note's text on this device, for what needs all of it at once (search, Tasks, renames, offline).
 * Decrypted text lives in memory only; on disk (encrypted libraries only) notes stay as ciphertext, so a
 * new session fetches only notes whose version moved on.
 */
import { api, currentCodec, NetworkError, setNoteHooks, type Codec } from './api';
import * as local from './localStore';
import type { RawNote } from './localStore';
import { onNoteSaved } from './saver';
import { noteCache, useApp } from './store';
import type { Note } from './types';

export interface Doc {
  version: number;
  content: string;
  /** `content` folded for matching (lowercase, accents removed), filled in by search when needed. */
  folded?: string;
}

const docs = new Map<string, Doc>();
/** Notes that couldn't be decrypted, at the version tried: not fetched again until they change. */
const unreadable = new Map<string, number>();
/** The on-disk copies, loaded once per session (encrypted libraries only). */
let stored: Map<string, RawNote> | null = null;
let storedFor: Codec | null = null;
/** The codec the texts in memory were decrypted with: a new unlock starts again. */
let docsFor: Codec | null | undefined;

const BATCH = 90;

/** Only while an encrypted library is unlocked, so what's on disk is ciphertext. */
const persisting = () => currentCodec() !== null;

/** A plaintext row (put on the server some other way) is never kept as the note. */
const currentCipher = (row: RawNote) => !!row.enc;

async function loadStored(): Promise<Map<string, RawNote>> {
  const codec = currentCodec();
  if (stored && storedFor === codec) return stored;
  const map = new Map<string, RawNote>();
  stored = map;
  storedFor = codec;
  // Locked: nothing on disk can be opened.
  if (!codec) return map;
  for (const row of await local.readAll()) {
    if (!row || typeof row.id !== 'string') continue;
    // A note kept meanwhile (fetched while this was reading) stays at its newer version.
    const have = map.get(row.id);
    if (!have || have.version < row.version) map.set(row.id, row);
  }
  return map;
}

function keep(rows: RawNote[]) {
  rows = rows.filter(currentCipher);
  if (!persisting() || !rows.length) return;
  const map = stored;
  // An older copy (a slow answer, the service worker's) never replaces a newer one.
  if (map && storedFor === currentCodec()) {
    for (const r of rows) {
      const old = map.get(r.id);
      if (!old || old.version <= r.version) map.set(r.id, r);
    }
  }
  void local.putMany(rows);
}

async function open(rows: RawNote[]) {
  for (const row of rows) {
    try {
      const note = await api.openRaw(row);
      docs.set(note.id, { version: note.version, content: note.content });
      unreadable.delete(note.id);
    } catch {
      unreadable.set(row.id, row.version);
    }
  }
}

let running: Promise<void> | null = null;

/** Offline it stops quietly with what it has; callers fall back to titles and previews. */
export function syncLibrary(): Promise<void> {
  running ??= (async () => {
    // Another pass if the list changed meanwhile, so waiting callers get current texts.
    for (let pass = 0; pass < 3; pass++) {
      const list = useApp.getState().notes;
      await doSync();
      if (useApp.getState().notes === list) break;
    }
  })().finally(() => (running = null));
  return running;
}

export function syncNotes(ids: Iterable<string>): Promise<void> {
  return doSync(new Set(ids));
}

// A save with no text changed only moves the version on.
onNoteSaved((id, version, content, base) => {
  const doc = docs.get(id);
  if (content !== undefined) docs.set(id, { version, content });
  else if (doc && doc.version === base) docs.set(id, { ...doc, version });
});

async function doSync(only?: ReadonlySet<string>) {
  const codec = currentCodec();
  if (docsFor !== codec) {
    docs.clear();
    unreadable.clear();
    docsFor = codec;
  }
  const metas = useApp.getState().notes;
  if (useApp.getState().status !== 'ready') return;
  const disk = await loadStored();

  for (const id of [...docs.keys()]) if (!metas[id]) docs.delete(id);
  // Not from an offline list: it may lack newer notes, and these copies are all there is of them offline.
  const gone = useApp.getState().offlineList ? [] : [...disk.keys()].filter((id) => !metas[id]);
  if (gone.length) {
    gone.forEach((id) => disk.delete(id));
    void local.removeMany(gone);
  }

  const fromDisk: RawNote[] = [];
  const missing: string[] = [];
  for (const m of Object.values(metas)) {
    if (only && !only.has(m.id)) continue;
    // Not on the server yet; saver.ts has its text.
    if (m.version === 0) continue;
    if (docs.get(m.id)?.version === m.version) continue;
    if (unreadable.get(m.id) === m.version) continue;
    const cached = noteCache.get(m.id);
    if (cached && cached.version === m.version) {
      docs.set(m.id, { version: m.version, content: cached.content });
      continue;
    }
    const row = disk.get(m.id);
    if (row && row.version === m.version && currentCipher(row)) fromDisk.push(row);
    else missing.push(m.id);
  }
  await open(fromDisk);
  while (missing.length) {
    const asked = missing.splice(0, BATCH);
    let rows: RawNote[];
    try {
      rows = await api.rawNotes(asked);
    } catch (err) {
      if (err instanceof NetworkError) return;
      throw err;
    }
    // The server stops at about 8 MB of text: the rest go with the next request (none back: none left).
    if (rows.length) missing.unshift(...asked.filter((id) => !rows.some((r) => r.id === id)));
    // Only rows that decrypt are kept on disk.
    await open(rows);
    keep(rows.filter((r) => docs.get(r.id)?.version === r.version));
  }
}

/** Complete only after syncLibrary. */
export function libraryDocs(): ReadonlyMap<string, Doc> {
  return docs;
}

export function forgetLibrary() {
  docs.clear();
  unreadable.clear();
}

/* ----------------------------------------------- hooks from the API --- */

setNoteHooks({
  // A note fetched for any reason refreshes its copy on disk.
  fetched: (raw) => {
    if (persisting()) keep([raw]);
  },
  // Offline, with no copy in the service worker: the copy on disk, if it's the note list's version.
  // An older one is still better than nothing to read, but its folder, tags and pin come from the list.
  offline: async (id): Promise<Note | null> => {
    if (!persisting()) return null;
    const row = (await loadStored()).get(id) ?? (await local.readOne(id));
    if (!row || row.id !== id) return null;
    const note = await api.openRaw(row);
    const meta = useApp.getState().notes[id];
    return meta ? { ...note, ...meta, version: note.version, title: meta.version === note.version ? meta.title : note.title, content: note.content } : note;
  },
  listOpening: openRemembered,
});

/* ---------------------------------------------- opening without waiting --- */

/**
 * The device's copy of a note at the list's version, so NoteView opens it without a round trip. Null
 * when there's no such copy.
 */
export async function deviceCopy(id: string): Promise<Note | null> {
  const w = warming.get(id);
  if (w && Date.now() - w.at < WARM_MS) {
    warming.delete(id);
    const copy = await w.copy.catch(() => null);
    const meta = useApp.getState().notes[id];
    if (copy && meta && copy.version === meta.version) return { ...copy, ...meta, content: copy.content };
  }
  return readCopy(id);
}

/** Starts reading a note's copy before it's opened; with no copy, `fetch` gets it instead. */
export function warmNote(id: string, fetch?: (id: string) => void) {
  const meta = useApp.getState().notes[id];
  if (meta && (meta.version === 0 || noteCache.get(id)?.version === meta.version)) return;
  const w = warming.get(id);
  if (w && Date.now() - w.at < WARM_MS) return;
  const copy = readCopy(id);
  warming.set(id, { at: Date.now(), copy });
  if (warming.size > 16) warming.delete(warming.keys().next().value!);
  if (fetch) void copy.then((found) => !found && fetch(id), () => undefined);
}

const WARM_MS = 20_000;
const warming = new Map<string, { at: number; copy: Promise<Note | null> }>();

async function readCopy(id: string): Promise<Note | null> {
  // The list says which version is current.
  await listLoaded();
  const listed = () => useApp.getState().notes[id];
  const meta = listed();
  // Not sent yet (saver.ts answers for those), or not listed.
  if (!meta || meta.version === 0) return null;
  // Pin, folder and tags can change without a new text version, so they come from the list.
  const withMeta = (note: Note): Note | null => {
    const now = listed();
    return now && now.version === note.version ? { ...note, ...now, content: note.content } : null;
  };
  const doc = docsFor === currentCodec() ? docs.get(id) : undefined;
  if (doc && doc.version === meta.version) return withMeta({ ...meta, content: doc.content });
  if (persisting()) {
    const row = (stored && storedFor === currentCodec() ? stored.get(id) : undefined) ?? (await local.readOne(id));
    if (row && row.id === id && row.version === meta.version && currentCipher(row)) {
      const note = await api.openRaw(row).catch(() => null);
      if (note) return withMeta(note);
    }
  }
  const kept = await api.keptNote(id);
  if (!kept || kept.version !== meta.version) return null;
  const note = await api.openRaw(kept).catch(() => null);
  return note ? withMeta(note) : null;
}

function listLoaded(ms = 3000): Promise<void> {
  if (useApp.getState().status !== 'loading') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(done, ms);
    const unsubscribe = useApp.subscribe((s) => {
      if (s.status !== 'loading') done();
    });
  });
}

/* ----------------------------------------- the list's remembered fields --- */

/*
 * The list's decrypted titles, tags and previews, sealed with the key on disk so the next launch skips
 * thousands of decryptions (a second or more on a phone). Unreadable once locked.
 */
const MEMO = 'list-memo';
let memoRead: { codec: Codec; done: Promise<void> } | null = null;

function openRemembered(): Promise<void> {
  const codec = currentCodec();
  if (!codec) return Promise.resolve();
  if (memoRead?.codec === codec) return memoRead.done;
  const done = (async () => {
    const kept = await local.getMeta<{ sealed?: unknown }>(MEMO);
    const sealed = kept?.sealed;
    // isView: an array from another realm still counts.
    if (!ArrayBuffer.isView(sealed)) return;
    await codec.openMemo(new Uint8Array(sealed.buffer, sealed.byteOffset, sealed.byteLength));
  })().catch(() => undefined);
  memoRead = { codec, done };
  return done;
}

/** Each write is the whole list (~1 KB a note) and saves come with every typing pause, so throttle it. */
const MEMO_GAP_MS = 120_000;
let memoTimer: ReturnType<typeof setTimeout> | null = null;
let memoWrittenAt = 0;
let memoFor: { notes: object; folders: object; codec: Codec } | null = null;

async function keepRemembered(): Promise<void> {
  const codec = currentCodec();
  const s = useApp.getState();
  if (!codec || !persisting() || s.status !== 'ready') return;
  if (memoFor && memoFor.notes === s.notes && memoFor.folders === s.folders && memoFor.codec === codec) return;
  memoFor = { notes: s.notes, folders: s.folders, codec };
  memoWrittenAt = Date.now();
  const sealed = await codec.sealMemo(Object.keys(s.notes), s.folders.map((f) => f.id));
  // Locked meanwhile: nothing written with a key that's gone.
  if (codec !== currentCodec()) return;
  await local.setMeta(MEMO, { sealed });
}

function scheduleRemembered() {
  if (!persisting() || memoTimer) return;
  memoTimer = setTimeout(
    () => {
      memoTimer = null;
      const run = () => void keepRemembered().catch(() => undefined);
      if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 10_000 });
      else run();
    },
    Math.max(5000, memoWrittenAt + MEMO_GAP_MS - Date.now()),
  );
}

if (typeof document !== 'undefined') {
  // A hidden phone page may be killed at any moment, so a due write happens now.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden' || !memoTimer || Date.now() - memoWrittenAt < MEMO_GAP_MS) return;
    clearTimeout(memoTimer);
    memoTimer = null;
    void keepRemembered().catch(() => undefined);
  });
}

/* -------------------------------------------- keeping it up to date --- */

const syncedListeners = new Set<() => void>();
export function onLibrarySynced(fn: () => void) {
  syncedListeners.add(fn);
  return () => syncedListeners.delete(fn);
}

let timer: ReturnType<typeof setTimeout> | null = null;

/** Encrypted libraries only: keeps every note on the device so search is instant and notes open offline. */
function scheduleSync() {
  if (!persisting() || timer) return;
  timer = setTimeout(() => {
    timer = null;
    const run = () =>
      void syncLibrary().then(
        () => syncedListeners.forEach((fn) => fn()),
        () => undefined,
      );
    // By type: a note's HTML can put an element with that id on window, which "in" would take for the function.
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 10_000 });
    else run();
  }, 4000);
}

useApp.subscribe((s, prev) => {
  if (s.status !== 'ready') return;
  if (s.notes !== prev.notes || prev.status !== 'ready') scheduleSync();
  if (s.notes !== prev.notes || s.folders !== prev.folders || prev.status !== 'ready') scheduleRemembered();
});
