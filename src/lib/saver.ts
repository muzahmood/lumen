/**
 * Autosave with offline safety. Every edit goes to a localStorage draft at once, then to the server after
 * a pause. A new note starts on this device and reaches the server with its first save that has text. A
 * 409 is settled without asking: changes to different lines are combined; otherwise the later edit stays,
 * and the other version goes into the note's history first.
 */
import { useSyncExternalStore } from 'react';
import { cleanTags, cleanTitle, makeExcerpt, makeInfo } from '../../shared/noteText';
import { api, ApiError, currentCodec, NetworkError, onReachabilityChange, serverReachable, type ConflictInfo } from './api';
import { merge3 } from './diff';
import { readLocalText, writeLocalText } from './localText';
import { noteCache, openNote, preferredMode, removeMeta, restoreNote, toast, updateNoteMeta, upsertMeta, useApp } from './store';
import type { Note, NoteInfo, NoteMeta } from './types';
import { keepStorage, newId, noteTitle } from './utils';

/** 'error' retries on its own; 'failed' would only repeat, so it waits for the next edit or Ctrl/⌘ S. */
export type SaveStatus = 'saved' | 'pending' | 'saving' | 'offline' | 'error' | 'failed';

const NO_RETRY = new Set([400, 401, 403, 413]);

interface Patch {
  title?: string;
  content?: string;
}

type Field = keyof Patch;
const FIELDS: Field[] = ['title', 'content'];

interface Entry {
  id: string;
  baseVersion: number;
  /** The text at baseVersion the edits were made on: no-op saves aren't sent, and merges start from it. */
  base: Patch;
  pending: Patch | null;
  /** Until confirmed, drafts keep it too. */
  sending: Patch | null;
  /** 0: no edits since this device loaded the note. */
  editedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  inflight: Promise<void> | null;
  status: SaveStatus;
  error: string | null;
  /** This device's later edits won a 409: saves are forced (the server keeps what they replace in history) until one lands. */
  keepMine?: boolean;
  /** Made here (keepNewNote) and not on the server yet: its first save with text creates it there. */
  create: LocalNote | null;
  /** What a try at making it carried that may have landed without a reply, so changes since follow it. */
  made?: Omit<LocalNote, 'created_at'>;
}

interface LocalNote {
  folder_id: string | null;
  tags: string[];
  pinned: boolean;
  created_at: number;
}

const isLocalNoteData = (c: unknown): c is LocalNote => {
  const x = c as Partial<LocalNote> | null;
  return (
    !!x &&
    typeof x === 'object' &&
    (x.folder_id === null || typeof x.folder_id === 'string') &&
    Array.isArray(x.tags) &&
    typeof x.pinned === 'boolean' &&
    typeof x.created_at === 'number'
  );
};

const DRAFT_PREFIX = 'kb.draft.';
const SAVE_DELAY = 900;
/** Past this size a draft doesn't keep its base (a merge then can't start from it). */
const DRAFT_BASE_LIMIT = 200_000;
/** So network delay or a busy device never decides which edits are older. */
const OLDER_MARGIN_MS = 2000;
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let retryTimer: ReturnType<typeof setTimeout> | null = null;

export interface Unsynced {
  id: string;
  status: SaveStatus;
}

const STUCK = new Set<SaveStatus>(['offline', 'error', 'failed']);
let unsynced: Unsynced[] = [];

function emit() {
  // A new array only when something changed, so readers re-render only then.
  const next = [...entries.values()].filter((e) => STUCK.has(e.status)).map((e) => ({ id: e.id, status: e.status }));
  if (next.length !== unsynced.length || next.some((u, i) => u.id !== unsynced[i].id || u.status !== unsynced[i].status)) unsynced = next;
  listeners.forEach((fn) => fn());
}

/** For a note that isn't open: otherwise its stuck edits would wait unseen. */
function tellIfInBackground(e: Entry, message: string) {
  const { noteId, notes } = useApp.getState();
  if (noteId === e.id) return;
  toast(`“${noteTitle(notes[e.id]?.title)}” ${message}`, {
    kind: 'error',
    timeout: 12_000,
    action: { label: 'Open', run: () => openNote(e.id) },
  });
}

function entry(id: string, baseVersion = 0): Entry {
  let e = entries.get(id);
  if (!e) {
    e = {
      id,
      baseVersion,
      base: {},
      pending: null,
      sending: null,
      editedAt: 0,
      timer: null,
      inflight: null,
      status: 'saved',
      error: null,
      create: null,
    };
    entries.set(id, e);
  }
  return e;
}

function setStatus(e: Entry, status: SaveStatus) {
  // Edits only this device has now.
  if (status === 'offline') keepThisStorage();
  // Each keystroke sets 'pending' again; an 'error' may carry a new message.
  if (e.status === status && status === 'pending') return;
  e.status = status;
  emit();
}

let keepAsked = false;
function keepThisStorage() {
  if (keepAsked) return;
  keepAsked = true;
  keepStorage();
}

interface Draft extends Patch {
  baseVersion: number;
  at: number;
  /** See Entry.base; left out when too large. */
  base?: Patch;
  /** See Entry.create. */
  create?: LocalNote;
}

/** As the server keeps it. */
const norm = (f: Field, s: string) => (f === 'title' ? cleanTitle(s) : s.replace(/\r\n?/g, '\n'));
const same = (f: Field, a: string, b: string) => a === b || norm(f, a) === norm(f, b);
const blank = (p: Patch) => !p.title?.trim() && !p.content?.trim();

const isPatch = (p: unknown): p is Patch =>
  !!p && typeof p === 'object' && FIELDS.every((k) => (p as Record<string, unknown>)[k] === undefined || typeof (p as Record<string, unknown>)[k] === 'string');

/** Then the text before goes into history at once, so a slip can't cost minutes of writing. */
export function replacesMuch(before: string | undefined, after: string | undefined): boolean {
  if (before === undefined || after === undefined || before.length < 300) return false;
  const n = Math.min(before.length, after.length);
  let start = 0;
  while (start < n && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  let end = 0;
  while (end < n - start && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++;
  const changed = before.length - start - end;
  return changed >= 2000 || changed * 2 >= before.length;
}

function unchangedFrom(patch: Patch, base: Patch): boolean {
  let any = false;
  for (const f of FIELDS) {
    const value = patch[f];
    if (value === undefined) continue;
    any = true;
    const was = base[f];
    if (was === undefined || !same(f, value, was)) return false;
  }
  return any;
}

/*
 * Drafts are per tab (kb.draft.<note>~<tab>), and an open tab's drafts are left alone: taking them would
 * send its text from two places and let one tab's save delete the other's copy. A dead tab's drafts go
 * to the next tab to open the note. The tab id survives reloads (session storage).
 */
const TAB_PREFIX = 'kb.tab.';
/** Background tabs may refresh their mark only about once a minute. */
const TAB_OPEN_MS = 3 * 60_000;

let tabId = (() => {
  try {
    const known = sessionStorage.getItem('kb.tab-id');
    if (known) return known;
    const id = newId();
    sessionStorage.setItem('kb.tab-id', id);
    return id;
  } catch {
    return newId();
  }
})();

function markOpen() {
  try {
    localStorage.setItem(TAB_PREFIX + tabId, String(Date.now()));
  } catch {
    /* ignore */
  }
}

function tabOpen(owner: string): boolean {
  if (owner === tabId) return true;
  try {
    const marked = Number(localStorage.getItem(TAB_PREFIX + owner) || 0);
    // Asked since its mark was refreshed, and it didn't answer (askTabs).
    return Date.now() - marked < TAB_OPEN_MS && !((silentSince.get(owner) ?? 0) > marked);
  } catch {
    return false;
  }
}

/*
 * A phone-killed home-screen app leaves a stale "open" mark, and its drafts would wait minutes (a note
 * made offline unlisted, a second journal entry made). So marked tabs with drafts are asked; silence
 * within ASK_MS counts as gone until the mark is refreshed.
 */
const ASK_MS = 1000;
const silentSince = new Map<string, number>();

/** Resolves with the tabs that didn't answer in time. */
function askTabs(owners: Set<string>): Promise<string[]> {
  const channel = tabsChannel;
  if (!channel || !owners.size) return Promise.resolve([]);
  const waiting = new Set(owners);
  return new Promise((resolve) => {
    const heard = (e: MessageEvent) => {
      const here = (e.data as { here?: unknown } | null)?.here;
      if (typeof here === 'string' && waiting.delete(here) && !waiting.size) done();
    };
    const done = () => {
      clearTimeout(timer);
      channel.removeEventListener('message', heard);
      const now = Date.now();
      for (const owner of waiting) silentSince.set(owner, now);
      resolve([...waiting]);
    };
    const timer = setTimeout(done, ASK_MS);
    channel.addEventListener('message', heard);
    channel.postMessage({ there: [...owners] });
  });
}

markOpen();
setInterval(markOpen, 20_000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') markOpen();
});
window.addEventListener('pagehide', (e) => {
  if (e.persisted) return;
  try {
    localStorage.removeItem(TAB_PREFIX + tabId);
  } catch {
    /* ignore */
  }
});

// Open tabs take up a closing tab's unsent edits a moment after it goes (so its last save lands first),
// and every few minutes for tabs that crashed or were killed.
window.addEventListener('storage', (e) => {
  if (e.key?.startsWith(TAB_PREFIX) && e.key !== TAB_PREFIX + tabId && e.newValue === null) setTimeout(recoverDrafts, 1500);
});
setInterval(() => recoverDrafts(), TAB_OPEN_MS);

// "Duplicate tab" copies session storage, id included: the copy notices and takes a new id.
const tabsChannel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('lumen-tabs');
const introducedAt = Date.now();
tabsChannel?.addEventListener('message', (e: MessageEvent) => {
  const msg = e.data as { hello?: string; taken?: string; there?: unknown } | null;
  if (Array.isArray(msg?.there) && msg.there.includes(tabId)) tabsChannel.postMessage({ here: tabId });
  else if (msg?.hello === tabId) tabsChannel.postMessage({ taken: tabId });
  else if (msg?.taken === tabId && Date.now() - introducedAt < 5_000) {
    tabId = newId();
    try {
      sessionStorage.setItem('kb.tab-id', tabId);
    } catch {
      /* ignore */
    }
    markOpen();
  }
});
tabsChannel?.postMessage({ hello: tabId });

const draftKey = (noteId: string) => `${DRAFT_PREFIX}${noteId}~${tabId}`;

function parseDraftKey(key: string | null): { noteId: string; owner: string | null } | null {
  if (!key?.startsWith(DRAFT_PREFIX)) return null;
  const rest = key.slice(DRAFT_PREFIX.length);
  const at = rest.indexOf('~');
  // Drafts saved before drafts had owners: anyone's to take.
  return at < 0 ? { noteId: rest, owner: null } : { noteId: rest.slice(0, at), owner: rest.slice(at + 1) };
}

function parseDraft(raw: string | null): Draft | null {
  try {
    const d = raw ? (JSON.parse(raw) as Draft) : null;
    return d && typeof d === 'object' ? d : null;
  } catch {
    return null; // sealed while this device is locked
  }
}

/**
 * Drops only the merge copy (base), keeping every edit, for when storage can't hold the whole draft while
 * locking (vault.ts). Null when there's nothing to drop.
 */
export function slimDraft(raw: string): string | null {
  const d = parseDraft(raw);
  if (d?.base === undefined) return null;
  delete d.base;
  return JSON.stringify(d);
}

export function draftMakesNote(raw: string | null): boolean {
  return !!parseDraft(raw)?.create;
}

/** This tab's first, then closed tabs', newest first. */
function usableDrafts(noteId: string): Array<{ key: string; draft: Draft; mine: boolean }> {
  const out: Array<{ key: string; draft: Draft; mine: boolean }> = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      const p = parseDraftKey(key);
      if (!p || p.noteId !== noteId) continue;
      if (p.owner !== null && p.owner !== tabId && tabOpen(p.owner)) continue;
      const draft = parseDraft(readLocalText(key!));
      if (draft) out.push({ key: key!, draft, mine: p.owner === tabId });
    }
  } catch {
    /* ignore */
  }
  return out.sort((a, b) => Number(b.mine) - Number(a.mine) || (b.draft.at ?? 0) - (a.draft.at ?? 0));
}

/** A new note with something in it, or a real change. */
const draftHasEdits = (d: Draft) =>
  isLocalNoteData(d.create) ? !blank(d) : (d.title !== undefined || d.content !== undefined) && !draftChangesNothing(d);

const sameEdits = (a: Draft, b: Draft) => !draftHasEdits(a) || (a.title === b.title && a.content === b.content);

/**
 * Other closed tabs' drafts are removed only if they hold the same edits; different ones stay, to be
 * taken up in turn (takeLeftover).
 */
function takeDraft(noteId: string): Draft | null {
  const [best, ...rest] = usableDrafts(noteId);
  if (!best) return null;
  try {
    if (!best.mine) {
      writeLocalText(draftKey(noteId), JSON.stringify(best.draft));
      localStorage.removeItem(best.key);
    }
    for (const r of rest) if (sameEdits(r.draft, best.draft)) localStorage.removeItem(r.key);
  } catch {
    /* the in-memory copy still works */
  }
  return best.draft;
}

/**
 * A closed tab's unsent edits, taken up once this tab is idle and saved like its own (merged or kept in
 * history, never dropped). Shown at once, so what's typed next goes on top of them.
 */
function takeLeftover(e: Entry) {
  if (frozen || !idle(e) || entries.get(e.id) !== e) return;
  for (let tries = 0; tries < 20; tries++) {
    const next = usableDrafts(e.id).find((d) => !d.mine);
    if (!next) return;
    try {
      localStorage.removeItem(next.key);
    } catch {
      return;
    }
    const draft = next.draft;
    if (!draftHasEdits(draft)) continue;
    if (FIELDS.every((f) => draft[f] === undefined || (e.base[f] !== undefined && same(f, draft[f]!, e.base[f]!)))) continue;
    const before = { ...e.base };
    resumeDraft(e, draft);
    // Now this tab's, so it survives this page closing too.
    writeDraft(e);
    setStatus(e, 'pending');
    const title = draft.title ?? before.title;
    const content = draft.content ?? before.content;
    if (title !== undefined && content !== undefined) replacedListeners.forEach((fn) => fn(e.id, { title, content }));
    schedule(e, 50);
    return;
  }
}

/** Leaves other open tabs' drafts alone. */
function dropDrafts(noteId: string) {
  try {
    for (const { key } of usableDrafts(noteId)) localStorage.removeItem(key);
    localStorage.removeItem(draftKey(noteId));
  } catch {
    /* ignore */
  }
}

function resumeDraft(e: Entry, draft: Draft) {
  e.pending = { title: draft.title, content: draft.content };
  e.baseVersion = draft.baseVersion;
  e.base = isPatch(draft.base) ? { title: draft.base.title, content: draft.base.content } : {};
  e.editedAt = typeof draft.at === 'number' ? draft.at : 0;
  const c = draft.create;
  e.create = isLocalNoteData(c) ? { folder_id: c.folder_id, tags: cleanTags(c.tags), pinned: c.pinned, created_at: c.created_at } : null;
}

/** Typed and undone, say. */
function draftChangesNothing(draft: Draft): boolean {
  return unchangedFrom({ title: draft.title, content: draft.content }, isPatch(draft.base) ? draft.base : {});
}

let warnedStorageFull = false;
const warnedLocal = new Set<string>();

function isQuotaError(err: unknown): boolean {
  return err instanceof DOMException && (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED' || err.code === 22);
}

/**
 * On locking: drafts are written one last time, then left alone so the vault can encrypt them; otherwise
 * a failing save or unload flush could write one back in plaintext. The page reloads next.
 */
let frozen = false;
export function freezeDrafts() {
  for (const e of entries.values()) {
    if (e.timer) {
      clearTimeout(e.timer);
      e.timer = null;
    }
    writeDraft(e);
  }
  frozen = true;
}

function writeDraft(e: Entry) {
  const waiting = draftTimers.get(e);
  if (waiting) {
    clearTimeout(waiting);
    draftTimers.delete(e);
  }
  draftWrittenAt.set(e, Date.now());
  // Let go of (deleted for good, signed out): no draft of it may come back.
  if (frozen || entries.get(e.id) !== e) return;
  // Include the text in flight: if the page closes before it's confirmed, the draft is all that's left.
  const unsaved = e.sending || e.pending ? { ...e.sending, ...e.pending } : null;
  const key = draftKey(e.id);
  const sizeOf = (p: Patch) => (p.title?.length ?? 0) + (p.content?.length ?? 0);
  const draft = (withText: boolean): string => {
    const base = withText && sizeOf(e.base) > 0 && sizeOf(e.base) <= DRAFT_BASE_LIMIT ? e.base : null;
    return JSON.stringify({
      ...unsaved,
      baseVersion: e.baseVersion,
      at: e.editedAt || Date.now(),
      ...(base ? { base } : {}),
      ...(e.create ? { create: e.create } : {}),
    } satisfies Draft);
  };
  try {
    if (unsaved) writeLocalText(key, draft(true));
    else localStorage.removeItem(key);
  } catch (err) {
    if (!unsaved || !isQuotaError(err)) return; // private mode: the in-memory copy still exists
    // Storage full: drop the base text, then the drawing editor's crash copies,
    // since unsaved note text matters more. Failing that, say so once.
    const dropDrawingCopies = () => {
      for (const k of Object.keys(localStorage)) if (k === 'kb.drawing-backup' || k.startsWith('kb.drawing-backup.')) localStorage.removeItem(k);
    };
    for (const makeRoom of [() => undefined, dropDrawingCopies]) {
      try {
        makeRoom();
        writeLocalText(key, draft(false));
        return;
      } catch {
        /* still full */
      }
    }
    if (e.create) {
      // A note made offline is nowhere else: warn for each, by name.
      if (warnedLocal.has(e.id)) return;
      warnedLocal.add(e.id);
      toast(
        `This browser’s storage is full, so “${noteTitle(localText(e).title)}” isn’t being kept on this device, and it hasn’t reached the server yet. Keep this page open until you’re back online, or copy its text somewhere.`,
        { kind: 'error', timeout: 0 },
      );
    } else if (!warnedStorageFull) {
      warnedStorageFull = true;
      toast(
        'This browser’s storage is full, so unsaved edits aren’t being kept on this device. They still save to the server while you’re online.',
        { kind: 'error', timeout: 15_000 },
      );
    }
  }
}

function draftStored(noteId: string): boolean {
  try {
    return localStorage.getItem(draftKey(noteId)) !== null;
  } catch {
    return false;
  }
}

/** Without taking it. */
export function readDraft(id: string): Draft | null {
  return usableDrafts(id)[0]?.draft ?? null;
}

const idle = (e: Entry) => !e.pending && !e.sending && !e.inflight && !e.create;

/** Register a freshly loaded note. Returns the content to show (a local draft wins). */
export function track(note: Note): { title: string; content: string } {
  const e = entry(note.id, note.version);
  const unsaved = e.sending || e.pending ? { ...e.sending, ...e.pending } : null;
  if (unsaved) return { title: unsaved.title ?? note.title, content: unsaved.content ?? note.content };
  const draft = takeDraft(note.id);
  if (draft && (draft.content !== undefined || draft.title !== undefined)) {
    const differs =
      (draft.content !== undefined && draft.content !== note.content) || (draft.title !== undefined && draft.title !== note.title);
    // A no-op draft isn't an edit.
    if (differs && !draftChangesNothing(draft)) {
      resumeDraft(e, draft);
      // Made on the version shown: that's its base, if the draft didn't keep one.
      if (note.version === draft.baseVersion) e.base = { title: e.base.title ?? note.title, content: e.base.content ?? note.content };
      setStatus(e, 'pending');
      schedule(e, 50);
      return { title: draft.title ?? note.title, content: draft.content ?? note.content };
    }
    try {
      localStorage.removeItem(draftKey(note.id));
    } catch {
      /* ignore */
    }
  }
  if (idle(e)) {
    e.baseVersion = note.version;
    e.base = { title: note.title, content: note.content };
  }
  return { title: note.title, content: note.content };
}

/**
 * An edit from outside the editor names the version (and text) it came from; when idle that becomes the
 * base, so newer text elsewhere is merged instead of overwritten and a stale base can't cause a false conflict.
 */
export function edit(id: string, patch: Patch, baseVersion?: number, baseText?: Patch) {
  const e = entry(id, baseVersion);
  if (baseVersion && idle(e)) {
    if (baseText) e.base = { ...baseText };
    else if (baseVersion !== e.baseVersion) e.base = {};
    e.baseVersion = baseVersion;
  }
  e.pending = { ...e.pending, ...patch };
  e.editedAt = Date.now();
  noteDraft(e);
  setStatus(e, 'pending');
  schedule(e, SAVE_DELAY);
}

/**
 * On a long note a per-keystroke draft cost more than the editor itself, so it's throttled while typing
 * and written at once before a save, on hide/close, and on lock or freeze. Only a silent crash loses typing.
 */
const DRAFT_LARGE = 20_000;
const DRAFT_EVERY = 400;
const draftTimers = new Map<Entry, ReturnType<typeof setTimeout>>();
const draftWrittenAt = new WeakMap<Entry, number>();

function noteDraft(e: Entry) {
  const size = (e.pending?.content?.length ?? 0) + (e.sending?.content?.length ?? 0) + (e.base.content?.length ?? 0);
  if (size < DRAFT_LARGE) return writeDraft(e);
  if (draftTimers.has(e)) return;
  const wait = (draftWrittenAt.get(e) ?? 0) + DRAFT_EVERY - Date.now();
  if (wait <= 0) return writeDraft(e);
  draftTimers.set(
    e,
    setTimeout(() => {
      draftTimers.delete(e);
      writeDraft(e);
    }, wait),
  );
}

function writeWaitingDrafts() {
  for (const e of [...draftTimers.keys()]) writeDraft(e);
}

function schedule(e: Entry, delay: number) {
  if (e.timer) clearTimeout(e.timer);
  e.timer = setTimeout(() => {
    e.timer = null;
    void flush(e.id);
  }, delay);
}

export async function flush(id: string, opts: { force?: boolean; keepalive?: boolean } = {}): Promise<void> {
  const e = entries.get(id);
  if (!e || frozen) return;
  if (e.timer) {
    clearTimeout(e.timer);
    e.timer = null;
  }
  while (e.inflight) await e.inflight;
  if (!e.pending || frozen) return;
  // Nothing in it yet: it stays only here, and is forgotten if left so (discardIfEmpty).
  if (e.create && blank(localText(e))) {
    e.pending = null;
    writeDraft(e);
    setStatus(e, 'saved');
    return;
  }
  // A retry after a dropped connection stays forced.
  if (e.keepMine) opts = { ...opts, force: true };
  if (Date.now() < pausedUntil) {
    e.error = pausedReason;
    setStatus(e, 'error');
    return;
  }
  // Locked: nothing goes unencrypted; sent once unlocked.
  if (mustEncrypt && !currentCodec()) {
    e.error = 'Your notes are end-to-end encrypted. Unlock this device to save these edits.';
    setStatus(e, 'error');
    scheduleBackoff();
    return;
  }
  if (e.create) {
    const making = createRemotely(e, e.create, opts.keepalive);
    e.inflight = making;
    try {
      await making;
    } finally {
      e.inflight = null;
    }
    return;
  }
  // A no-op save would meet any newer version as a false conflict (and, encrypted, make a new version).
  if (!opts.force && unchangedFrom(e.pending, e.base)) {
    e.pending = null;
    writeDraft(e);
    setStatus(e, 'saved');
    return;
  }

  const sending = e.pending;
  const base = e.baseVersion;
  e.pending = null;
  e.sending = sending;
  // On disk before it goes, so a page killed before the reply still has it.
  writeDraft(e);
  setStatus(e, 'saving');
  const snapshot = replacesMuch(e.base.content, sending.content);
  const run = (async () => {
    try {
      const meta = await api.updateNote(
        id,
        { ...sending, baseVersion: e.baseVersion, force: opts.force || undefined, snapshot: snapshot || undefined },
        { keepalive: opts.keepalive },
      );
      // Deleted for good or signed out meanwhile: don't put the note or its draft back.
      if (entries.get(id) !== e) return;
      e.sending = null;
      e.baseVersion = meta.version;
      e.base = {
        title: sending.title !== undefined ? cleanTitle(sending.title) : (e.base.title ?? meta.title),
        content: sending.content ?? e.base.content,
      };
      e.error = null;
      // A title-only save gives the service worker no text, so its copy is refreshed.
      if (sending.content === undefined) refreshOfflineCopy(id);
      const before = useApp.getState().notes[id];
      if (meta.deleted_at && before && !before.deleted_at) {
        toast(`“${noteTitle(meta.title)}” was moved to the trash on another device. Your edits were saved in it.`, {
          timeout: 12_000,
          action: { label: 'Restore', run: () => void restoreNote(id) },
        });
      }
      // Read before upsertMeta drops it as older; only a cache at `base` may be carried to the new version.
      const cached = noteCache.get(id);
      upsertMeta(meta);
      if (cached && cached.version === base) {
        noteCache.set(id, {
          ...cached,
          ...meta,
          title: sending.title ?? cached.title,
          content: sending.content ?? cached.content,
        });
      }
      savedListeners.forEach((fn) => fn(id, meta.version, sending.content, base));
      failedRounds = 0;
      e.keepMine = false;
      writeDraft(e);
      setStatus(e, e.pending ? 'pending' : 'saved');
      if (e.pending) schedule(e, SAVE_DELAY);
      else setTimeout(() => takeLeftover(e), 0);
    } catch (err) {
      if (entries.get(id) !== e) return;
      e.sending = null;
      e.pending = { ...sending, ...e.pending };
      writeDraft(e);
      let failure: unknown = err;
      // Only the server's own "not found", not a proxy's 404.
      if (err instanceof ApiError && err.status === 404 && err.code === 'not_found') {
        try {
          rescueDeleted(e);
          return;
        } catch (rescueErr) {
          failure = rescueErr;
        }
      }
      if (failure instanceof ApiError && failure.status === 409 && failure.code === 'conflict') {
        const info = (failure.data ?? {}) as ConflictInfo;
        await settle(e, info.note ?? null, info.now);
      } else {
        saveFailed(e, failure);
      }
    }
  })();
  e.inflight = run;
  try {
    await run;
  } finally {
    e.inflight = null;
  }
}

function saveFailed(e: Entry, failure: unknown) {
  if (failure instanceof NetworkError) {
    setStatus(e, 'offline');
    scheduleBackoff();
  } else if (failure instanceof ApiError && failure.code === 'encryption_required' && !currentCodec()) {
    mustEncrypt = true;
    e.error = failure.message;
    setStatus(e, 'error');
    scheduleBackoff();
  } else if (failure instanceof ApiError && failure.code === 'quota_exceeded') {
    e.error = failure.message;
    setStatus(e, 'error');
    pauseUntilReset(failure);
  } else {
    e.error = failure instanceof Error ? failure.message : 'Save failed';
    if (failure instanceof ApiError && NO_RETRY.has(failure.status)) {
      setStatus(e, 'failed');
      // A session that ended has its own banner; anything else is about this note.
      if (failure.status !== 401 && failure.status !== 403) tellIfInBackground(e, `couldn’t be saved: ${e.error}`);
    } else {
      setStatus(e, 'error');
      scheduleBackoff();
    }
  }
}

function localText(e: Entry): { title: string; content: string } {
  return { title: e.pending?.title ?? e.sending?.title ?? '', content: e.pending?.content ?? e.sending?.content ?? '' };
}

function localMeta(e: Entry, c: LocalNote): NoteMeta {
  const { title, content } = localText(e);
  let info: NoteInfo = {};
  try {
    info = JSON.parse(makeInfo(content)) as NoteInfo;
  } catch {
    /* no summary: the list shows the note without one */
  }
  return {
    id: e.id,
    folder_id: c.folder_id,
    title: cleanTitle(title),
    excerpt: makeExcerpt(content),
    info,
    tags: c.tags,
    pinned: c.pinned,
    // Version 0: not on the server (it makes a note at version 1).
    version: 0,
    created_at: c.created_at,
    updated_at: e.editedAt || c.created_at,
    deleted_at: null,
  };
}

/** A new note's first save with text: made on the server under the id chosen here. */
async function createRemotely(e: Entry, c: LocalNote, keepalive?: boolean): Promise<void> {
  const sending = localText(e);
  e.pending = null;
  e.sending = sending;
  writeDraft(e);
  setStatus(e, 'saving');
  upsertMeta(localMeta(e, c));
  let meta: NoteMeta;
  try {
    meta = await api.createNote(
      { id: e.id, ...sending, folder_id: c.folder_id, tags: c.tags, pinned: c.pinned, created_at: c.created_at },
      { keepalive },
    );
  } catch (err) {
    if (entries.get(e.id) !== e) return;
    e.sending = null;
    // Read afresh: edits may have arrived during the request.
    e.pending = { ...sending, ...(e.pending as Patch | null) };
    // Only a 4xx means it wasn't made.
    if (!(err instanceof ApiError && err.status >= 400 && err.status < 500)) e.made ??= { folder_id: c.folder_id, tags: c.tags, pinned: c.pinned };
    writeDraft(e);
    if (err instanceof ApiError && err.status === 409 && err.code === 'exists') madeAlready(e, c, (err.data as ConflictInfo | undefined)?.note);
    else saveFailed(e, err);
    return;
  }
  if (entries.get(e.id) !== e) return;
  e.create = null;
  e.sending = null;
  e.baseVersion = meta.version;
  e.base = { title: cleanTitle(sending.title), content: sending.content };
  e.error = null;
  upsertMeta(meta);
  noteCache.set(e.id, { ...meta, content: sending.content });
  savedListeners.forEach((fn) => fn(e.id, meta.version, sending.content, 0));
  failedRounds = 0;
  writeDraft(e);
  setStatus(e, e.pending ? 'pending' : 'saved');
  if (e.pending) schedule(e, SAVE_DELAY);
}

/**
 * The random id chosen here was taken, so by an earlier try whose reply was lost: carried on from as an
 * edit of that note. At version 1 it holds what a try sent, the base of the edits here; past that, the
 * base is unknown and a 409 settles it.
 */
function madeAlready(e: Entry, c: LocalNote, there: Note | undefined) {
  e.create = null;
  e.base = there?.version === 1 ? { title: there.title, content: there.content } : {};
  if (there?.version === 1) e.baseVersion = 1;
  const made = e.made;
  if (there) {
    const { content: _c, ...listed } = there;
    upsertMeta(listed);
    // Moved, tagged or pinned here after that try went.
    const since: Partial<Omit<LocalNote, 'created_at'>> = {};
    if (made && c.folder_id !== made.folder_id) since.folder_id = c.folder_id;
    if (made && c.tags.join('\n') !== made.tags.join('\n')) since.tags = c.tags;
    if (made && c.pinned !== made.pinned) since.pinned = c.pinned;
    if (Object.keys(since).length) void updateNoteMeta(e.id, since);
  }
  setStatus(e, 'pending');
  schedule(e, 50);
}

/**
 * Every new note starts here, and reaches the server with its first save that has text (createRemotely).
 * Refused only when it has text that can't be kept on this device while offline, so the caller keeps it.
 */
export function keepNewNote(
  id: string,
  data: { title: string; content: string; folder_id: string | null; tags: string[]; pinned: boolean },
): NoteMeta {
  const e = entry(id, 0);
  const c: LocalNote = { folder_id: data.folder_id, tags: cleanTags(data.tags), pinned: data.pinned, created_at: Date.now() };
  const text = { title: data.title, content: data.content };
  e.create = c;
  e.editedAt = Date.now();
  if (blank(text)) return localMeta(e, c);
  e.pending = { ...text };
  writeDraft(e);
  const kept = draftStored(id);
  if (!kept && !serverReachable()) {
    entries.delete(id);
    emit();
    throw new Error('This browser’s storage is full, so a new note can’t be kept on this device while you’re offline. Free some space, or try again once you’re online.');
  }
  setStatus(e, serverReachable() ? 'pending' : 'offline');
  // Not kept on this device (storage full, say): sent at once.
  schedule(e, kept ? SAVE_DELAY : 0);
  return localMeta(e, c);
}

/** A new note left with nothing in it: never sent, so simply forgotten (true). */
export function discardIfEmpty(id: string): boolean {
  const e = entries.get(id);
  if (!e?.create || e.inflight || !blank(localText(e))) return false;
  forget(id);
  removeMeta(id);
  return true;
}

/** Made here and not on the server yet (see keepNewNote). */
export function isLocalNote(id: string): boolean {
  return !!entries.get(id)?.create;
}

function localNotes(): NoteMeta[] {
  const out: NoteMeta[] = [];
  for (const e of entries.values()) if (e.create) out.push(localMeta(e, e.create));
  return out;
}

/** Opened by address before App recovered drafts, it's taken up now. */
export function localNote(id: string): Note | null {
  if (!entries.has(id) && isLocalNoteData(readDraft(id)?.create)) recoverNote(id);
  const e = entries.get(id);
  return e?.create ? { ...localMeta(e, e.create), content: localText(e).content } : null;
}

/** False when not a local note, or already on its way (then the change goes to the server as usual). */
export function amendLocalNote(id: string, patch: Partial<Pick<NoteMeta, 'folder_id' | 'tags' | 'pinned'>>): boolean {
  const e = entries.get(id);
  if (!e?.create || e.inflight) return false;
  if (patch.folder_id !== undefined) e.create.folder_id = patch.folder_id;
  if (patch.tags !== undefined) e.create.tags = cleanTags(patch.tags);
  if (patch.pinned !== undefined) e.create.pinned = patch.pinned;
  writeDraft(e);
  upsertMeta(localMeta(e, e.create));
  return true;
}

/** Settles a 409 without asking (see the top of this file). */
async function settle(e: Entry, theirs: Note | null, serverNow: number | undefined) {
  // Unreadable here (it couldn't be decrypted): ours goes on top, and the server keeps theirs in history.
  if (!theirs) return keepOurs(e, null, {});
  const mine = e.pending ?? {};
  const rest: Patch = {};
  let clash = false;
  for (const f of FIELDS) {
    const value = mine[f];
    if (value === undefined || same(f, value, theirs[f])) continue;
    const was = e.base[f];
    // Nothing changed here: the newer version stands.
    if (was !== undefined && same(f, value, was)) continue;
    // Changed only here.
    if (was !== undefined && same(f, theirs[f], was)) {
      rest[f] = value;
      continue;
    }
    const merged = was !== undefined && f === 'content' ? merge3(norm(f, was), norm(f, value), norm(f, theirs[f])) : null;
    if (merged === null) {
      clash = true;
      rest[f] = value;
    } else if (merged !== norm(f, theirs[f])) rest[f] = merged;
  }
  if (!clash) {
    // Said when the note changes under the person's eyes (not when theirs was all in ours already).
    const shown = { title: mine.title ?? e.base.title, content: mine.content ?? e.base.content };
    const changes = FIELDS.some((f) => shown[f] !== undefined && !same(f, shown[f]!, rest[f] ?? theirs[f]));
    adopt(e, theirs, rest);
    if (e.pending && changes) {
      toast(`“${noteTitle(e.pending.title ?? theirs.title)}” was also changed on another device. Both sets of changes are kept.`, { timeout: 8000 });
    }
    return;
  }
  if (olderHere(e, theirs, serverNow)) return keepNewer(e, theirs);
  keepOurs(e, theirs, rest);
}

/** `rest` (still different here) is saved on top. */
function adopt(e: Entry, theirs: Note, rest: Patch) {
  e.baseVersion = theirs.version;
  e.base = { title: theirs.title, content: theirs.content };
  const { content: _content, ...meta } = theirs;
  upsertMeta(meta);
  noteCache.set(e.id, theirs);
  e.pending = rest.title !== undefined || rest.content !== undefined ? rest : null;
  writeDraft(e);
  setStatus(e, e.pending ? 'pending' : 'saved');
  const shown = { title: rest.title ?? theirs.title, content: rest.content ?? theirs.content };
  replacedListeners.forEach((fn) => fn(e.id, shown));
  if (e.pending) schedule(e, 50);
  else {
    refreshOfflineCopy(e.id);
    setTimeout(() => takeLeftover(e), 0);
  }
}

/** Each age is measured on its own clock, so a device with a wrong clock can't change the answer. */
function olderHere(e: Entry, theirs: Note, serverNow: number | undefined): boolean {
  if (!e.editedAt) return false;
  const theirsAge = (typeof serverNow === 'number' ? serverNow : Date.now()) - theirs.updated_at;
  return Date.now() - e.editedAt > theirsAge + OLDER_MARGIN_MS;
}

const historyAction = (id: string) => ({
  label: 'Version history',
  run: () => {
    if (useApp.getState().noteId !== id) openNote(id);
    useApp.setState({ historyFor: id });
  },
});

/** The newer version stays and our older edits go into history first; failing that, the save is tried again later. */
async function keepNewer(e: Entry, theirs: Note) {
  const editedAt = e.editedAt;
  const mine = e.pending ?? {};
  const kept = { title: mine.title ?? e.base.title ?? theirs.title, content: mine.content ?? e.base.content ?? theirs.content };
  try {
    await api.keepVersion(e.id, kept, editedAt);
  } catch (err) {
    if (entries.get(e.id) === e) saveFailed(e, err);
    return;
  }
  if (entries.get(e.id) !== e) return;
  // Typed meanwhile, so now the later edit: settled again on the next try.
  if (e.editedAt !== editedAt) return schedule(e, 50);
  adopt(e, theirs, {});
  toast(
    `“${noteTitle(theirs.title)}” was changed on another device after your edits here, so it shows that newer version. Your edits are kept in its version history.`,
    { timeout: 12_000, action: historyAction(e.id) },
  );
}

/** Ours is the later edit: saved over theirs by a forced save, and the server keeps what that replaces in history. */
function keepOurs(e: Entry, theirs: Note | null, rest: Patch) {
  e.keepMine = true;
  if (theirs) adopt(e, theirs, rest);
  else {
    setStatus(e, 'pending');
    schedule(e, 50);
  }
  toast(
    `“${noteTitle(e.pending?.title ?? theirs?.title ?? useApp.getState().notes[e.id]?.title)}” had another version saved meanwhile. Your edits here are kept, and the other version is in its version history.`,
    { timeout: 12_000, action: historyAction(e.id) },
  );
}

const replacedListeners = new Set<(id: string, text: { title: string; content: string }) => void>();

/** After a 409 was settled without asking, the text the note's view should show in place. */
export function onTextReplaced(fn: (id: string, text: { title: string; content: string }) => void): () => void {
  replacedListeners.add(fn);
  return () => {
    replacedListeners.delete(fn);
  };
}

const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * For saves the note-saved message doesn't cover (title-only, or settled from theirs): otherwise reopening
 * offline would show older text, and edits on top of it would conflict.
 */
function refreshOfflineCopy(id: string) {
  if (!navigator.serviceWorker?.controller) return;
  clearTimeout(refreshTimers.get(id));
  refreshTimers.set(
    id,
    setTimeout(() => {
      refreshTimers.delete(id);
      void fetch(`/api/notes/${encodeURIComponent(id)}`, { credentials: 'same-origin', redirect: 'manual' })
        .then((res) => res.arrayBuffer())
        .catch(() => undefined);
    }, 4000),
  );
}

/** Deleted for good elsewhere while edits were pending here: save them as a new note, not drop them. */
function rescueDeleted(e: Entry) {
  const lost = e.pending;
  const cached = noteCache.get(e.id);
  const title = lost?.title ?? cached?.title ?? '';
  const content = lost?.content ?? cached?.content ?? '';
  if (title.trim() || content.trim()) {
    const { folders } = useApp.getState();
    const folderId = cached?.folder_id && folders.some((f) => f.id === cached.folder_id) ? cached.folder_id : null;
    const meta = keepNewNote(newId(), { title, content, folder_id: folderId, tags: cached?.tags ?? [], pinned: false });
    upsertMeta(meta);
    noteCache.set(meta.id, { ...meta, content });
    const viewing = useApp.getState().noteId === e.id;
    if (viewing) {
      preferredMode.set(meta.id, 'edit');
      openNote(meta.id, { replace: true });
    }
    toast('This note was deleted on another device, so your edits here were saved as a new note.', {
      timeout: 9000,
      ...(viewing ? {} : { action: { label: 'Open', run: () => openNote(meta.id) } }),
    });
  }
  // Including by a flush already waiting its turn.
  e.pending = null;
  forget(e.id);
  removeMeta(e.id);
}

function scheduleRetry(delay: number) {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void flushAll();
  }, delay);
}

/** Every 20 s forever was ~4,300 requests a day per note, of the free plan's 100,000. */
const RETRY_FIRST = 20_000;
const RETRY_LONGEST = 15 * 60_000;
let failedRounds = 0;
function scheduleBackoff() {
  if (retryTimer) return;
  scheduleRetry(Math.min(RETRY_LONGEST, RETRY_FIRST * 2 ** Math.min(failedRounds++, 6)));
}

/** A daily Cloudflare allowance is used up: nothing is sent until it resets at 00:00 UTC. */
let pausedUntil = 0;
let pausedReason = '';

/** Locked: nothing is sent until this device is unlocked and can encrypt. */
let mustEncrypt = false;

function pauseUntilReset(err: ApiError) {
  const resetAt = (err.data as { resetAt?: number } | undefined)?.resetAt ?? Date.now() + 3_600_000;
  // Spread over a minute so devices don't all come back at once.
  const until = resetAt + Math.round(Math.random() * 60_000);
  const told = pausedUntil > Date.now();
  pausedUntil = until;
  pausedReason = err.message;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    pausedUntil = 0;
    void flushAll();
  }, until - Date.now());
  if (!told) toast(err.message, { kind: 'error', timeout: 0 });
}

export async function flushAll(opts: { keepalive?: boolean } = {}) {
  // 'failed' waits for the next edit or Ctrl/⌘ S.
  await Promise.all(
    [...entries.values()]
      .filter((e) => e.pending && e.status !== 'failed')
      .map((e) => flush(e.id, opts)),
  );
}

/** This tab's leftover drafts and those of closed tabs; an open tab's are its own to send. */
export function recoverDrafts() {
  // Signing out or locking: drafts are being cleared or encrypted, not taken up.
  if (frozen) return;
  const notes = new Set<string>();
  const ask = new Set<string>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      const p = parseDraftKey(key);
      if (p) {
        notes.add(p.noteId);
        if (p.owner !== null && p.owner !== tabId && tabOpen(p.owner)) ask.add(p.owner);
      }
      else if (key?.startsWith(TAB_PREFIX) && Date.now() - Number(localStorage.getItem(key) || 0) > 86_400_000) {
        localStorage.removeItem(key);
        i--;
      }
    }
  } catch {
    /* ignore */
  }
  for (const id of notes) {
    const known = entries.get(id);
    if (known) takeLeftover(known);
    else recoverNote(id);
  }
  for (const meta of localNotes()) if (!useApp.getState().notes[meta.id]) upsertMeta(meta);
  // Silent tabs are gone: take their drafts now, not once their marks are old.
  if (ask.size) void askTabs(ask).then((silent) => silent.length && recoverDrafts());
}

/** Resumes the newest draft with edits, dropping empty ones; others wait their turn (takeLeftover). */
function recoverNote(id: string) {
  if (frozen) return;
  for (let tries = 0; tries < 20; tries++) {
    const draft = takeDraft(id);
    if (!draft) break;
    if (draftHasEdits(draft)) {
      const e = entry(id, draft.baseVersion);
      resumeDraft(e, draft);
      e.status = 'pending';
      schedule(e, 1500);
      emit();
      break;
    }
    try {
      localStorage.removeItem(draftKey(id));
    } catch {
      break;
    }
  }
}

export function pendingText(id: string): Patch | null {
  return entries.get(id)?.pending ?? null;
}

/**
 * Before restoring a version: unsaved edits go into history, then are let go so they don't come back
 * over the restored text. False (nothing changed) when they couldn't be kept.
 */
export async function setAsideUnsaved(id: string): Promise<boolean> {
  const e = entries.get(id);
  if (!e) return true;
  if (e.timer) {
    clearTimeout(e.timer);
    e.timer = null;
  }
  while (e.inflight) await e.inflight;
  const unsaved = e.sending || e.pending ? { ...e.sending, ...e.pending } : null;
  if (unsaved && !unchangedFrom(unsaved, e.base)) {
    const shown = noteCache.get(id);
    try {
      await api.keepVersion(
        id,
        {
          title: unsaved.title ?? e.base.title ?? shown?.title ?? useApp.getState().notes[id]?.title ?? '',
          content: unsaved.content ?? e.base.content ?? shown?.content ?? '',
        },
        e.editedAt || Date.now(),
      );
    } catch {
      // Not restored, so the edits stay, and still need sending: their timer was stopped above.
      schedule(e, SAVE_DELAY);
      return false;
    }
  }
  if (entries.get(id) !== e) return true;
  e.pending = null;
  e.sending = null;
  e.keepMine = false;
  e.error = null;
  writeDraft(e);
  setStatus(e, 'saved');
  return true;
}

/** Sets the base for further edits (after a restore, say). */
export function settleAt(id: string, version: number, text: { title: string; content: string }) {
  const e = entry(id, version);
  if (!idle(e)) return;
  e.baseVersion = version;
  e.base = { ...text };
  setStatus(e, 'saved');
}

export function unsavedPatch(id: string): Patch | null {
  const e = entries.get(id);
  return e && (e.sending || e.pending) ? { ...e.sending, ...e.pending } : null;
}

const savedListeners = new Set<(id: string, version: number, content: string | undefined, base: number) => void>();

/** `content` only if the save changed it; `base` is the version it was saved on top of. */
export function onNoteSaved(fn: (id: string, version: number, content: string | undefined, base: number) => void) {
  savedListeners.add(fn);
  return () => savedListeners.delete(fn);
}

export function statusOf(id: string): SaveStatus {
  return entries.get(id)?.status ?? 'saved';
}

export function errorOf(id: string): string | null {
  return entries.get(id)?.error ?? null;
}

/** On sign-out (here or in another tab). */
export function discardAll() {
  for (const e of entries.values()) if (e.timer) clearTimeout(e.timer);
  for (const t of draftTimers.values()) clearTimeout(t);
  draftTimers.clear();
  entries.clear();
  // A save on its way mustn't write its draft back into the storage being cleared.
  frozen = true;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  // Nor refetch a note into the offline copies being deleted.
  for (const t of refreshTimers.values()) clearTimeout(t);
  refreshTimers.clear();
  emit();
}

export function forget(id: string) {
  const e = entries.get(id);
  if (e?.timer) clearTimeout(e.timer);
  const waiting = e && draftTimers.get(e);
  if (waiting) {
    clearTimeout(waiting);
    draftTimers.delete(e);
  }
  entries.delete(id);
  dropDrafts(id);
  emit();
}

export function baseVersionOf(id: string): number {
  return entries.get(id)?.baseVersion ?? 0;
}

export function hasUnsaved(): boolean {
  for (const e of entries.values()) if (e.pending || e.inflight) return true;
  return false;
}

/** So files linked only from unsent text aren't taken for unused (cleanup.ts). */
export function unsentTexts(): string[] {
  const out: string[] = [];
  for (const e of entries.values()) {
    for (const p of [e.pending, e.sending]) if (p?.content !== undefined) out.push(p.content);
  }
  return out;
}

/** What a backup made from the server now would be missing, across all tabs' drafts. */
export function notesNotOnServer(): string[] {
  const ids = new Set<string>();
  for (const e of entries.values()) if (e.pending || e.sending) ids.add(e.id);
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const p = parseDraftKey(localStorage.key(i));
      if (p) ids.add(p.noteId);
    }
  } catch {
    /* no storage: this tab's own are all there is */
  }
  return [...ids];
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useUnsynced(): Unsynced[] {
  return useSyncExternalStore(subscribe, () => unsynced);
}

export function useSaveStatus(id: string | null): SaveStatus {
  return useSyncExternalStore(subscribe, () => (id ? entries.get(id)?.status ?? 'saved' : 'saved'));
}

window.addEventListener('online', () => void flushAll());
onReachabilityChange((reachable) => {
  if (!reachable) return;
  // Back: the backoff starts over, but never the wait for the daily allowance.
  if (retryTimer && Date.now() >= pausedUntil) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  failedRounds = 0;
  void flushAll();
});
document.addEventListener('visibilitychange', () => {
  // Back on screen: a save waiting out its backoff goes now.
  if (document.visibilityState !== 'hidden') return void flushAll();
  // A phone may stop the page any moment once it's hidden.
  writeWaitingDrafts();
  void flushAll({ keepalive: true });
  // The service worker otherwise waits a while between list rewrites.
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: 'flush-list' });
  } catch {
    /* no service worker here */
  }
});
window.addEventListener('pagehide', () => {
  writeWaitingDrafts();
  if (hasUnsaved()) void flushAll({ keepalive: true });
});
window.addEventListener('beforeunload', writeWaitingDrafts);
// A frozen page (a background tab on a phone) may be discarded without another event.
document.addEventListener('freeze', writeWaitingDrafts);
