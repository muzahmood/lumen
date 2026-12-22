import type { RawNote } from './localStore';
import type { ParsedQuery } from './searchQuery';
import { newId } from './utils';
import type {
  Backlink,
  Bootstrap,
  DrawingInfo,
  FileInfo,
  Folder,
  Keyring,
  KeyringData,
  Me,
  Note,
  NoteMeta,
  SearchHit,
  StoredSettings,
  Version,
  VersionInfo,
} from './types';

export type NotePatch = Partial<Pick<Note, 'title' | 'content' | 'folder_id' | 'tags' | 'pinned'>> & {
  baseVersion?: number;
  force?: boolean;
  snapshot?: boolean;
};

export interface ConflictInfo {
  note?: Note;
  now?: number;
}

export type NewNote = Partial<Note> & { restore?: boolean };

/**
 * End-to-end encryption while this device holds the key (e2ee.ts), so the rest of the app only sees
 * plaintext. Search and backlinks need every note's text, so they run here too.
 */
export interface Codec {
  openMeta(meta: NoteMeta): Promise<NoteMeta>;
  openNote(note: Note): Promise<Note>;
  openFolder(folder: Folder): Promise<Folder>;
  /** The list's decrypted fields sealed with this key, so the next session skips decrypting them (library.ts). */
  sealMemo(noteIds: Iterable<string>, folderIds: Iterable<string>): Promise<Uint8Array>;
  /** How many it added (0 when this key can't open it). */
  openMemo(sealed: Uint8Array): Promise<number>;
  openVersionInfo(noteId: string, info: VersionInfo): Promise<VersionInfo>;
  openVersion(version: Version, noteId: string): Promise<Version>;
  sealNew(data: NewNote): Promise<Record<string, unknown>>;
  sealPatch(id: string, patch: NotePatch): Promise<Record<string, unknown>>;
  sealFolder(id: string, data: Partial<Folder>): Promise<Record<string, unknown>>;
  sealSettings(json: string): Promise<string>;
  openSettings(cipher: string): Promise<string | null>;
  search(query: ParsedQuery, limit: number, signal?: AbortSignal, keep?: (meta: NoteMeta) => boolean): Promise<SearchHit[]>;
  backlinks(id: string): Promise<Backlink[]>;
  referencedFiles(): Promise<string[]>;
  /** A file encrypted under a key of its own; `sealed` is that key with the name and type, wrapped. */
  sealFile(id: string, bytes: Uint8Array, meta: { name: string; mime: string }): Promise<{ body: Uint8Array; sealed: string }>;
  openFile(id: string, sealed: string, body: Uint8Array): Promise<{ bytes: Uint8Array; name: string; mime: string }>;
  openFileMeta(id: string, sealed: string): Promise<{ name: string; mime: string } | null>;
  /** Encrypted under a key of its own; `sealed` is that key, wrapped. */
  sealDrawing(id: string, parts: { scene: string; svg: string }): Promise<{ scene: Uint8Array; svg: Uint8Array; sealed: string }>;
  openDrawing(id: string, part: 'scene' | 'svg', sealed: string, body: Uint8Array): Promise<string>;
}

const LOCKED_FILE = 'Unlock Lumen to see this file.';
const UNENCRYPTED_FILE = 'This file isn’t encrypted, so Lumen won’t show it. Your files are encrypted, so it was put on the server some other way.';

let codec: Codec | null = null;

export function setCodec(next: Codec | null) {
  codec = next;
}

/** Set while the library is unlocked on this device. */
export function currentCodec(): Codec | null {
  return codec;
}

/** Every write of text is encrypted: locked, nothing is sent (the saver keeps edits until it's unlocked). */
function unlocked(): Codec {
  if (codec) return codec;
  throw new ApiError(409, 'encryption_required', 'Your notes are end-to-end encrypted: unlock Lumen on this device to save this. Nothing was sent unencrypted.');
}

// Hooks for library.ts rather than an import, since that module imports this one.
let noteFetched: ((raw: RawNote) => void) | null = null;
let offlineNote: ((id: string) => Promise<Note | null>) | null = null;

let listOpening: (() => Promise<void>) | null = null;

export function setNoteHooks(hooks: {
  fetched: (raw: RawNote) => void;
  offline: (id: string) => Promise<Note | null>;
  listOpening?: () => Promise<void>;
}) {
  noteFetched = hooks.fetched;
  offlineNote = hooks.offline;
  listOpening = hooks.listOpening ?? null;
}

/** Updates the offline copies at once. */
function savedAsStored(meta: NoteMeta, content: unknown, base?: number) {
  const text = typeof content === 'string' ? content : undefined;
  try {
    // Hidden (a phone locking), the service worker writes its list copy at once.
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    navigator.serviceWorker?.controller?.postMessage({ type: 'note-saved', meta, content: text, base, hidden });
  } catch {
    /* no service worker here: nothing kept for offline */
  }
  if (text !== undefined) noteFetched?.({ ...(meta as Note), content: text });
}

const offlineCopies = new WeakSet<object>();
export const fromOfflineCopy = (value: unknown): boolean => typeof value === 'object' && value !== null && offlineCopies.has(value);

/** Only from the server itself: an offline copy's ETag could be out of step with its body. */
const etags = new WeakMap<object, string>();
const NOT_MODIFIED: unknown = Object.freeze({});

/** Stands in for the list when a refresh gets a 304. */
let lastList: { etag: string; data: Bootstrap } | null = null;
const listCopy = (d: Bootstrap): Bootstrap => ({ ...d, notes: d.notes.slice(), folders: d.folders.slice() });

function checkId<T extends { id: string | number }>(item: T, id: string | number | undefined): T {
  if (id !== undefined && item.id !== id) {
    throw new ApiError(502, 'wrong_item', 'The server sent back a different item than the one asked for. Try again.');
  }
  return item;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public data?: unknown,
  ) {
    super(message);
  }
}

/** Thrown when the request never reached the server (offline, DNS, etc). */
export class NetworkError extends Error {}

/** Cloudflare's free daily allowances reset at 00:00 UTC. */
export function quotaResetAt(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function quotaError(): ApiError {
  const at = quotaResetAt();
  const hours = Math.max(1, Math.round((at - Date.now()) / 3_600_000));
  const local = new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return new ApiError(
    429,
    'quota_exceeded',
    `Lumen has used up today’s Cloudflare free allowance. Your edits are kept on this device and saved once it resets at ${local} (in about ${hours} ${hours === 1 ? 'hour' : 'hours'}).`,
    { resetAt: at },
  );
}

const authListeners = new Set<() => void>();
export function onAuthExpired(fn: () => void) {
  authListeners.add(fn);
  return () => authListeners.delete(fn);
}
function authExpired(): never {
  authListeners.forEach((fn) => fn());
  throw new ApiError(401, 'auth', 'Your sign-in session has ended. Reload the page to sign in again.');
}

/** Whether the last request got an answer: a network error means offline, any HTTP answer online. */
const reachabilityListeners = new Set<(reachable: boolean) => void>();
let lastReachable = true;

export function onReachabilityChange(fn: (reachable: boolean) => void) {
  reachabilityListeners.add(fn);
  return () => reachabilityListeners.delete(fn);
}

export function serverReachable(): boolean {
  return lastReachable;
}

function reached(reachable: boolean) {
  if (reachable === lastReachable) return;
  lastReachable = reachable;
  reachabilityListeners.forEach((fn) => fn(reachable));
}

/** Whether the server answers at all (a redirect to sign in counts). */
export async function probe(): Promise<boolean> {
  try {
    // HEAD skips the service worker (GETs only) and the database.
    await fetch('/', {
      method: 'HEAD',
      cache: 'no-store',
      redirect: 'manual',
      credentials: 'same-origin',
      signal: withTimeout(undefined, 10_000),
    });
    return true;
  } catch {
    return false;
  }
}

// Browsers refuse keepalive requests past 64 KiB in flight in total, so it's a shared budget.
const KEEPALIVE_LIMIT = 60_000;
let keepaliveInFlight = 0;

function bodyBytes(payload: BodyInit | undefined): number | null {
  if (payload === undefined) return 0;
  if (typeof payload !== 'string') return null;
  return payload.length * 3 <= KEEPALIVE_LIMIT ? payload.length * 3 : new TextEncoder().encode(payload).byteLength;
}

interface CallOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  raw?: boolean;
  keepalive?: boolean;
}

async function call<T>(method: string, path: string, body?: unknown, opts: CallOptions = {}): Promise<T> {
  const headers: Record<string, string> = { 'x-kb-client': '1', ...opts.headers };
  let payload: BodyInit | undefined;
  if (body instanceof Blob || body instanceof ArrayBuffer || typeof body === 'string') {
    payload = body as BodyInit;
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  // keepalive lets a save finish after the page closes; one that doesn't fit goes normally (its draft is on disk).
  const keepBytes = opts.keepalive ? bodyBytes(payload) : null;
  const keepalive = keepBytes !== null && keepaliveInFlight + keepBytes <= KEEPALIVE_LIMIT;
  if (keepalive) keepaliveInFlight += keepBytes;
  // Uploads and downloads may rightly be slow; everything else gets a limit.
  const bulk = opts.raw || payload instanceof Blob || payload instanceof ArrayBuffer;
  const signal = bulk ? opts.signal : withTimeout(opts.signal, REQUEST_TIMEOUT_MS);
  try {
    return await send<T>(path, { method, headers, body: payload, signal, keepalive }, opts.raw);
  } finally {
    if (keepalive) keepaliveInFlight -= keepBytes;
  }
}

/** A hung request would otherwise stay "Saving…" for good and block later saves of that note. */
const REQUEST_TIMEOUT_MS = 30_000;

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal | undefined {
  if (typeof AbortSignal.timeout !== 'function') return signal;
  const timer = AbortSignal.timeout(ms);
  if (!signal) return timer;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timer]) : signal;
}

const unreachable = () => new NetworkError('Can’t reach the server. Check your connection.');

async function send<T>(path: string, init: RequestInit, raw?: boolean): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      credentials: 'same-origin',
      // Cloudflare Access answers expired sessions with a redirect to its login page.
      redirect: 'manual',
    });
  } catch (err) {
    // Aborted by the caller; a timeout (TimeoutError) is treated as the connection dropping.
    if ((err as Error).name === 'AbortError') throw err;
    reached(false);
    throw unreachable();
  }
  // An offline copy means the worker's request failed; a cached file never asked the server at all.
  if (res.headers.get('x-kb-offline') === '1') reached(false);
  else if (res.headers.get('x-kb-cached') !== '1') reached(true);

  if (res.type === 'opaqueredirect' || res.status === 0 || res.status === 401) authExpired();
  if (res.status === 304) return NOT_MODIFIED as T;
  const type = res.headers.get('content-type') ?? '';
  if (raw && res.ok) return res as unknown as T;
  if (!type.includes('application/json')) {
    const html = type.includes('text/html');
    // Access's sign-in or refusal page…
    if (html && (res.status < 300 || res.status === 403)) authExpired();
    // …or Cloudflare's daily limit (error 1027, or any 429): retrying won't help before midnight UTC.
    if (res.status === 429 || (html && /\b1027\b/.test(await res.text().catch(() => '')))) throw quotaError();
    // Anything else (a 5xx, a proxy's page) is passing, and retried.
    throw new ApiError(res.status, 'http', `Request failed (${res.status}).`);
  }
  let data: { error?: string; message?: string } & Record<string, unknown>;
  try {
    data = await res.json();
    if (data && typeof data === 'object') {
      if (res.headers.get('x-kb-offline') === '1') offlineCopies.add(data);
      else if (res.ok && res.headers.get('etag')) etags.set(data, res.headers.get('etag')!);
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    // The reply was cut off partway: the connection dropped.
    reached(false);
    throw unreachable();
  }
  // Not let in any more: the page the server sends in place of the app says why.
  if (!res.ok && (data?.error === 'access_required' || data?.error === 'not_allowed')) authExpired();
  if (!res.ok && data?.error === 'quota_exceeded') throw quotaError();
  if (!res.ok) {
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? `Request failed (${res.status}).`, data);
  }
  return data as T;
}

const enc = encodeURIComponent;

async function openList(data: Bootstrap): Promise<Bootstrap> {
  const c = codec;
  if (!c) return data;
  await listOpening?.().catch(() => undefined);
  const [notes, folders] = await Promise.all([Promise.all(data.notes.map(c.openMeta)), Promise.all(data.folders.map(c.openFolder))]);
  return { ...data, notes, folders };
}

/** Reads the service worker's cache (public/sw.js) directly. */
async function keptCopy(path: string): Promise<Response | null> {
  if (typeof caches === 'undefined') return null;
  try {
    const hit = await caches.match(new URL(path, window.location.origin).href);
    return hit?.ok ? hit : null;
  } catch {
    return null;
  }
}

export const api = {
  /**
   * The note list, waiting for the network (the app shows the service worker's copy meanwhile, from
   * bootstrapLocal); the copy answers only when there's no network. `fresh` goes past the service worker.
   */
  async bootstrap(opts: { fresh?: boolean } = {}): Promise<Bootstrap> {
    const known = lastList;
    const path = opts.fresh ? `/api/bootstrap?fresh=${Date.now()}` : '/api/bootstrap';
    const headers: Record<string, string> = {};
    if (known) headers['if-none-match'] = known.etag;
    const answer = await call<Bootstrap>('GET', path, undefined, { headers });
    let data: Bootstrap;
    if (answer === NOT_MODIFIED) {
      // A copy, since callers may add to it.
      if (!known) throw new ApiError(502, 'http', 'Request failed (304).');
      data = listCopy(known.data);
    } else {
      data = answer;
      const tag = etags.get(answer);
      if (!fromOfflineCopy(answer)) lastList = tag ? { etag: tag, data: listCopy(answer) } : null;
      if (fromOfflineCopy(answer)) data.offline = true;
    }
    return openList(data);
  },
  /**
   * The note list as the service worker last kept it (marked offline: it may lack what changed since),
   * for the app to open on at once while the server is asked; null when it has none. Tagged, it's the
   * server's answer as it was sent, so the server is asked for the list only if it has changed since.
   */
  async bootstrapLocal(): Promise<Bootstrap | null> {
    const hit = await keptCopy('/api/bootstrap');
    if (!hit) return null;
    let data: Bootstrap;
    try {
      data = (await hit.json()) as Bootstrap;
    } catch {
      return null;
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.notes) || !Array.isArray(data.folders)) return null;
    const tag = hit.headers.get('etag');
    if (tag && !lastList) lastList = { etag: tag, data: listCopy(data) };
    offlineCopies.add(data);
    data.offline = true;
    return openList(data);
  },
  /** The service worker's copy of a note, as the server last sent it (ciphertext and all), or null. */
  async keptNote(id: string): Promise<RawNote | null> {
    const hit = await keptCopy(`/api/notes/${enc(id)}`);
    if (!hit) return null;
    try {
      const raw = (await hit.json()) as RawNote;
      return raw && raw.id === id && typeof raw.version === 'number' && typeof raw.content === 'string' ? raw : null;
    } catch {
      return null;
    }
  },
  me: () => call<Me>('GET', '/api/me'),

  /** Saves the synced settings (JSON), encrypted, over what's stored; `at` is the server's time of it. */
  async saveSettings(json: string): Promise<{ at: number }> {
    return call('PUT', '/api/settings', { enc: true, data: await unlocked().sealSettings(json) });
  },
  /**
   * Stored settings as JSON text, or null if this device can't read them (no key for them) or won't:
   * unencrypted settings can only have been put there by someone else (the Worker refuses them), like
   * unencrypted notes. This device's own then replace them.
   */
  async openSettings(stored: StoredSettings): Promise<string | null> {
    return stored.enc && codec ? codec.openSettings(stored.data) : null;
  },
  stats: () =>
    call<{
      notes: { active: number; trashed: number; chars: number };
      files: { count: number; bytes: number };
      drawings: { count: number; bytes: number };
      storage: 'kv' | null;
    }>('GET', '/api/stats'),

  async getNote(id: string): Promise<Note> {
    let note: RawNote;
    try {
      note = checkId(await call<RawNote>('GET', `/api/notes/${enc(id)}`), id);
    } catch (err) {
      if (err instanceof NetworkError && offlineNote) {
        const kept = await offlineNote(id).catch(() => null);
        if (kept) return kept;
      }
      throw err;
    }
    // The device copy may be newer than the service worker's (saved since).
    if (fromOfflineCopy(note) && offlineNote) {
      const kept = await offlineNote(id).catch(() => null);
      if (kept && kept.version > note.version) return kept;
    }
    const opened = await api.openRaw(note);
    noteFetched?.(note);
    return opened;
  },
  /** A note as the server sent it, decrypted after the same checks as getNote. */
  async openRaw(note: RawNote): Promise<Note> {
    return unlocked().openNote(note);
  },
  /** Up to 90 notes by id, as stored (ciphertext for encrypted notes): for the on-device copy. */
  async rawNotes(ids: string[]): Promise<RawNote[]> {
    if (!ids.length) return [];
    const { notes } = await call<{ notes: RawNote[] }>('POST', '/api/notes/batch', { ids });
    const asked = new Set(ids);
    return notes.filter((n) => n && typeof n.id === 'string' && asked.has(n.id));
  },
  async createNote(data: NewNote, opts?: CallOptions): Promise<NoteMeta> {
    const c = unlocked();
    try {
      const body = await c.sealNew(data);
      const meta = checkId(await call<NoteMeta>('POST', '/api/notes', body, opts), (body as { id?: string }).id);
      savedAsStored(meta, (body as { content?: unknown }).content ?? '');
      return c.openMeta(meta);
    } catch (err) {
      // Decrypt the note under the taken id, which the device carries on from (saver.ts).
      const there = err instanceof ApiError && err.code === 'exists' ? (err.data as { note?: Note } | undefined)?.note : undefined;
      if (there) {
        const note = there.id === data.id ? await c.openNote(there).catch(() => undefined) : undefined;
        throw new ApiError((err as ApiError).status, 'exists', (err as ApiError).message, { ...((err as ApiError).data as object), note });
      }
      throw err;
    }
  },
  async updateNote(id: string, patch: NotePatch, opts?: CallOptions): Promise<NoteMeta> {
    const c = unlocked();
    try {
      const body = await c.sealPatch(id, patch);
      const meta = checkId(await call<NoteMeta>('PATCH', `/api/notes/${enc(id)}`, body, opts), id);
      savedAsStored(meta, body.content, patch.baseVersion);
      return c.openMeta(meta);
    } catch (err) {
      // The conflict's note is shown beside the local edits, so decrypt it.
      const saved = err instanceof ApiError ? (err.data as { note?: Note } | undefined) : undefined;
      if (err instanceof ApiError && err.code === 'conflict' && saved?.note) {
        const note = saved.note.id === id ? await c.openNote(saved.note).catch(() => undefined) : undefined;
        throw new ApiError(err.status, err.code, err.message, { ...saved, note });
      }
      throw err;
    }
  },
  /**
   * Keeps `text` in the note's history without changing the note (edits made here that a newer version
   * from another device replaced). `at` is when they were made. Encrypted like the note's own text.
   */
  async keepVersion(id: string, text: { title: string; content: string }, at: number): Promise<void> {
    const sealed = (await unlocked().sealPatch(id, text)) as { content: string; sealed: { t: string } };
    await call('POST', `/api/notes/${enc(id)}/versions`, { enc: true, content: sealed.content, sealed: { t: sealed.sealed.t }, at });
  },
  async trashNote(id: string): Promise<NoteMeta> {
    const c = unlocked();
    return c.openMeta(checkId(await call<NoteMeta>('POST', `/api/notes/${enc(id)}/trash`, {}), id));
  },
  async restoreNote(id: string): Promise<NoteMeta> {
    const c = unlocked();
    return c.openMeta(checkId(await call<NoteMeta>('POST', `/api/notes/${enc(id)}/restore`, {}), id));
  },
  deleteNote: (id: string) => call<{ ok: true; deleted: boolean }>('DELETE', `/api/notes/${enc(id)}`),
  /** Empties the browser's HTTP cache for this site (Clear-Site-Data), as part of signing out. */
  signOut: () => call<{ ok: true }>('POST', '/api/signout', {}),
  emptyTrash: () => call<{ ok: true; deleted: number }>('POST', '/api/trash/empty', {}),
  async versions(id: string): Promise<{ versions: VersionInfo[] }> {
    const c = unlocked();
    const { versions } = await call<{ versions: VersionInfo[] }>('GET', `/api/notes/${enc(id)}/versions`);
    return { versions: await Promise.all(versions.map((v) => c.openVersionInfo(id, v))) };
  },
  /** A history snapshot of `noteId`. */
  async version(vid: number, noteId: string): Promise<Version> {
    const c = unlocked();
    const version = checkId(await call<Version>('GET', `/api/versions/${vid}`), vid);
    if (version.note_id !== noteId) throw new ApiError(404, 'not_found', 'Version not found.');
    return c.openVersion(version, noteId);
  },
  async backlinks(id: string): Promise<{ backlinks: Backlink[] }> {
    return { backlinks: await unlocked().backlinks(id) };
  },

  async createFolder(data: Partial<Folder>): Promise<Folder> {
    const c = unlocked();
    const body = await c.sealFolder(data.id ?? '', data);
    return c.openFolder(checkId(await call<Folder>('POST', '/api/folders', body), (body as { id?: string }).id));
  },
  async updateFolder(id: string, patch: Partial<Pick<Folder, 'name' | 'parent_id' | 'sort'>>): Promise<Folder> {
    const c = unlocked();
    return c.openFolder(checkId(await call<Folder>('PATCH', `/api/folders/${enc(id)}`, await c.sealFolder(id, patch)), id));
  },
  deleteFolder: (id: string) => call<{ ok: true; trashed: number }>('DELETE', `/api/folders/${enc(id)}`),

  /** Every upload, its name and type decrypted here (its `url` then carries the name). */
  async listFiles(): Promise<{ files: FileInfo[] }> {
    const c = codec;
    const { files } = await call<{ files: FileInfo[] }>('GET', '/api/files');
    return { files: await Promise.all(files.map((f) => openFileInfo(c, f))) };
  },
  deleteFile: (id: string) => call<{ ok: true }>('DELETE', `/api/files/${enc(id)}`),
  /**
   * Uploads and drawings that nothing in `referenced` links to (see cleanup.ts, which works that out);
   * with dryRun false, deletes those of them in `confirm`, and no others.
   */
  async cleanup(body: { dryRun: boolean; referenced: string[]; confirm?: { files: string[]; drawings: string[] } }) {
    const c = codec;
    const result = await call<{
      dryRun: boolean;
      files: Array<{ id: string; size: number; sealed: string }>;
      drawings: Array<{ id: string; size: number }>;
      bytes: number;
    }>('POST', '/api/files/cleanup', body);
    const files = await Promise.all(
      result.files.map(async (f) => ({ ...f, name: (c && (await c.openFileMeta(f.id, f.sealed))?.name) || 'Encrypted file' })),
    );
    return { ...result, files };
  },
  /**
   * Uploads a file, encrypted here first under its own key, with an id chosen here (the ciphertext is
   * bound to it); the server never learns its name or type, nor which note it's in.
   */
  async uploadFile(file: Blob, name: string, opts: { id?: string } = {}): Promise<FileInfo> {
    const c = unlocked();
    const id = opts.id ?? newId(16);
    const mime = file.type || 'application/octet-stream';
    const { body, sealed } = await c.sealFile(id, new Uint8Array(await file.arrayBuffer()), { name, mime });
    const info = checkId(
      await call<FileInfo>('POST', '/api/files', new Blob([body as BlobPart]), {
        headers: {
          'content-type': 'application/octet-stream',
          'x-kb-enc': '1',
          'x-file-id': id,
          'x-kb-sealed': sealed,
        },
      }),
      id,
    );
    return openFileInfo(c, info);
  },
  fetchRaw: (url: string) => call<Response>('GET', url, undefined, { raw: true }),

  /**
   * An upload's bytes, decrypted, with its name and type. Asked for by id alone, so a request never
   * carries the file's name. `fresh` goes past copies kept on the device.
   */
  async fileBlob(id: string, opts: { fresh?: boolean } = {}): Promise<{ blob: Blob; name: string; mime: string }> {
    const res = await call<Response>('GET', `/api/files/${enc(id)}${opts.fresh ? `?fresh=${Date.now()}` : ''}`, undefined, { raw: true });
    const sealed = res.headers.get('x-kb-key');
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (sealed) {
      const c = codec;
      if (!c) throw new ApiError(423, 'locked', LOCKED_FILE);
      const opened = await c.openFile(id, sealed, bytes);
      return { blob: new Blob([opened.bytes as BlobPart], { type: opened.mime }), name: opened.name, mime: opened.mime };
    }
    // Maybe a copy kept from before encryption: ask the server once more.
    if (!opts.fresh) return api.fileBlob(id, { fresh: true });
    throw new ApiError(422, 'unencrypted', UNENCRYPTED_FILE);
  },

  /** A drawing's picture (SVG) or editable scene (JSON) as text, decrypted. */
  async drawingPart(id: string, part: 'svg' | 'scene', opts: { fresh?: boolean } = {}): Promise<string> {
    return (await api.drawingPartWithRev(id, part, opts)).text;
  },

  /**
   * The same, with the revision it is (its ETag) and whether it's the copy kept on this device rather
   * than the server's answer (offline, or the connection too slow): that copy may be an older revision.
   */
  async drawingPartWithRev(id: string, part: 'svg' | 'scene', opts: { fresh?: boolean } = {}): Promise<{ text: string; rev: string | null; offline: boolean }> {
    const path = part === 'svg' ? `/api/drawings/${enc(id)}.svg` : `/api/drawings/${enc(id)}/scene`;
    const res = await call<Response>('GET', `${path}${opts.fresh ? `?fresh=${Date.now()}` : ''}`, undefined, { raw: true });
    const rev = /^(?:W\/)?"([0-9a-z]{4,24})"$/.exec(res.headers.get('etag') ?? '')?.[1] ?? null;
    const offline = res.headers.get('x-kb-offline') === '1';
    const sealed = res.headers.get('x-kb-key');
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (sealed) {
      const c = codec;
      if (!c) throw new ApiError(423, 'locked', LOCKED_FILE);
      return { text: await c.openDrawing(id, part, sealed, bytes), rev, offline };
    }
    if (!opts.fresh) return api.drawingPartWithRev(id, part, { fresh: true });
    throw new ApiError(422, 'unencrypted', 'This drawing isn’t encrypted, so Lumen won’t show it.');
  },

  /**
   * An attachment's bytes by the address a note uses for it (/api/files/…, /api/drawings/….svg or
   * /scene). `fresh` reads a drawing from the server itself, never the copy kept on this device (which
   * may be an older revision): as a backup needs.
   */
  async assetBytes(url: string, opts: { fresh?: boolean } = {}): Promise<Uint8Array> {
    const file = /^\/api\/files\/([A-Za-z0-9_-]{6,64})/.exec(url);
    if (file) return new Uint8Array(await (await api.fileBlob(file[1])).blob.arrayBuffer());
    const drawing = /^\/api\/drawings\/([A-Za-z0-9_-]{6,64})(\.svg|\/scene)/.exec(url);
    if (drawing) return new TextEncoder().encode(await api.drawingPart(drawing[1], drawing[2] === '.svg' ? 'svg' : 'scene', { fresh: opts.fresh }));
    return new Uint8Array(await (await api.fetchRaw(url)).arrayBuffer());
  },

  listDrawings: () => call<{ drawings: DrawingInfo[] }>('GET', '/api/drawings'),
  /** A drawing's editable scene, with the revision it is and whether it's the copy kept on this device (see drawingPartWithRev). */
  async getDrawingScene(id: string): Promise<{ scene: Record<string, unknown>; rev: string | null; offline: boolean }> {
    const { text, rev, offline } = await api.drawingPartWithRev(id, 'scene');
    return { scene: JSON.parse(text) as Record<string, unknown>, rev, offline };
  },
  deleteDrawing: (id: string) => call<{ ok: true }>('DELETE', `/api/drawings/${enc(id)}`),
  /**
   * `baseRev` is the revision the editor started from (null for a new drawing): the server then
   * refuses (409 drawing_conflict, with the current drawing) to save over a revision saved since.
   * Left out, the save replaces whatever is there. Both parts are encrypted here under a new key for
   * this revision. Each revision it's saved under is added to `sent`: an editor that keeps them can tell
   * its own save, landed without an answer, from another device's.
   */
  async saveDrawing(id: string, data: { scene: string; svg: string; createdAt?: number; baseRev?: string | null; sent?: Set<string> }): Promise<DrawingInfo> {
    const sealed = await unlocked().sealDrawing(id, { scene: data.scene, svg: data.svg });
    const scene = new Blob([sealed.scene as BlobPart]);
    const svg = new Blob([sealed.svg as BlobPart]);
    const rev = newRev();
    data.sent?.add(rev);
    const octets = { headers: { 'content-type': 'application/octet-stream' } };
    await call('PUT', `/api/drawings/${enc(id)}/blob/scene?rev=${rev}`, scene, octets);
    await call('PUT', `/api/drawings/${enc(id)}/blob/svg?rev=${rev}`, svg, octets);
    const saved = await call<DrawingInfo>('PUT', `/api/drawings/${enc(id)}`, {
      rev,
      size: scene.size + svg.size,
      created_at: data.createdAt,
      ...(data.baseRev !== undefined ? { base_rev: data.baseRev } : {}),
      enc: true,
      sealed: sealed.sealed,
    });
    drawingSaved(id);
    return saved;
  },
  /** Records that a backup of the whole library was just downloaded (for the reminder on Home). */
  markBackup: () => call<{ ok: true; at: number }>('POST', '/api/backups/made', {}),
  /** Empties the browser's HTTP cache for this site (signing out, when it couldn't then). */
  clearHttpCache: () => call<{ ok: true }>('POST', '/api/cache/clear', {}),

  /**
   * Every note, a page at a time, decrypted. A note this device can't open (encrypted with another key,
   * changed outside Lumen, or unencrypted) is left out and its id put in `unreadable`, so one such note
   * doesn't stop a whole backup.
   */
  async exportNotes(after: number): Promise<{ notes: Note[]; next: number | null; unreadable: string[] }> {
    const c = unlocked();
    const page = await call<{ notes: Note[]; next: number | null }>('GET', `/api/export/notes?after=${after}&limit=100`);
    const opened = await Promise.allSettled(page.notes.map(c.openNote));
    const notes: Note[] = [];
    const unreadable: string[] = [];
    for (const [i, result] of opened.entries()) {
      if (result.status === 'fulfilled') notes.push(result.value);
      else if (result.reason instanceof ApiError && result.reason.status === 422) unreadable.push(page.notes[i].id);
      else throw result.reason;
    }
    return { ...page, notes, unreadable };
  },

  /* ------------------------------------------- end-to-end encryption --- */

  keyring: () => call<{ keyring: Keyring | null }>('GET', '/api/keyring'),
  saveKeyring: (data: KeyringData, replaces: number | null) =>
    call<{ keyring: Keyring }>('POST', '/api/keyring', { data, replaces }),
  /** Every saved version as stored (ciphertext), a page at a time: what old versions link to. */
  exportVersions: (after: number) => call<{ versions: Version[]; next: number | null }>('GET', `/api/versions/export?after=${after}`),
  /** Replaces encrypted notes' previews (`p`), each only while the note is still at `version`. */
  sealPreviews: (notes: Array<{ id: string; version: number; p: string }>) =>
    call<{ updated: string[] }>('POST', '/api/notes/previews', { notes }),
};

const newRev = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6).padEnd(4, '0');

/** The service worker's offline copies are now stale. */
function drawingSaved(id: string) {
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: 'drawing-saved', id });
  } catch {
    /* no service worker here */
  }
}

async function openFileInfo(c: Codec | null, f: FileInfo): Promise<FileInfo> {
  if (!f.enc) return f;
  const meta = c ? await c.openFileMeta(f.id, f.sealed ?? '') : null;
  const name = meta?.name || 'file';
  return { ...f, name: meta ? name : 'Encrypted file', mime: meta?.mime ?? 'application/octet-stream', url: `/api/files/${f.id}/${enc(name)}` };
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError || err instanceof NetworkError) return err.message;
  if (err instanceof Error) return err.message;
  return 'Something went wrong.';
}
