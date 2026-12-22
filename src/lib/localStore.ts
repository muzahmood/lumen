/**
 * The copy of every note kept in this browser (IndexedDB "lumen-notes"), exactly as the server sends
 * it: ciphertext, the same as the server
 * holds, and useless without the key, which lives elsewhere (see vault.ts) and leaves when the device
 * locks. Signing out of the device deletes it.
 *
 * Every call tolerates a browser without IndexedDB (some private windows): it then keeps nothing.
 */
import type { Note } from './types';

/** A note as the server sends it: for an encrypted note, `content` and `sealed` are ciphertext. */
export type RawNote = Note;

const DB_NAME = 'lumen-notes';
const NOTES = 'notes';
const META = 'meta';

let opening: Promise<IDBDatabase | null> | null = null;
/** When opening last failed: tried again after a while, rather than never again this session. */
let failedAt = 0;
const RETRY_OPEN_MS = 10_000;

function open(): Promise<IDBDatabase | null> {
  if (opening) return opening;
  if (failedAt && Date.now() - failedAt < RETRY_OPEN_MS) return Promise.resolve(null);
  const attempt = new Promise<IDBDatabase | null>((resolve) => {
    const failed = () => {
      failedAt = Date.now();
      resolve(null);
    };
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, 1);
    } catch {
      failed();
      return;
    }
    req.onupgradeneeded = () => {
      req.result.createObjectStore(NOTES, { keyPath: 'id' });
      req.result.createObjectStore(META);
    };
    req.onsuccess = () => {
      const db = req.result;
      failedAt = 0;
      // Another tab deleting the database (signing out) needs this connection closed.
      db.onversionchange = () => {
        db.close();
        forget(db);
      };
      // Closed by the browser (Safari does when an installed app comes back from the background): the
      // next call opens it again, rather than every call failing for the rest of the session.
      db.onclose = () => forget(db);
      resolve(db);
    };
    req.onerror = failed;
    req.onblocked = failed;
  });
  opening = attempt;
  // A failed open isn't kept: a call after a while (see failedAt) tries again.
  void attempt.then((db) => {
    if (!db && opening === attempt) opening = null;
  });
  return attempt;
}

/** Lets go of a connection that's closed, so the next call opens a new one. */
function forget(db: IDBDatabase) {
  const current = opening;
  void current?.then((d) => {
    if (d === db && opening === current) opening = null;
  });
}

/**
 * Runs `fn` on the database, once more on a fresh connection if this one turned out to be lost (Safari's
 * "Connection to Indexed Database server lost", or one closed under it): `fallback` if it still fails.
 */
async function withDb<T>(fn: (db: IDBDatabase) => Promise<T>, fallback: T): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const db = await open();
    if (!db) return fallback;
    try {
      return await fn(db);
    } catch (err) {
      const lost = err instanceof DOMException && ['InvalidStateError', 'UnknownError', 'TransactionInactiveError'].includes(err.name);
      if (!lost) return fallback;
      forget(db);
      try {
        db.close();
      } catch {
        /* already closed */
      }
      await opening?.catch(() => null);
      opening = null;
    }
  }
  return fallback;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function readAll(): Promise<RawNote[]> {
  return withDb((db) => request(db.transaction(NOTES, 'readonly').objectStore(NOTES).getAll() as IDBRequest<RawNote[]>), []);
}

export function readOne(id: string): Promise<RawNote | null> {
  return withDb(async (db) => ((await request(db.transaction(NOTES, 'readonly').objectStore(NOTES).get(id))) as RawNote | undefined) ?? null, null);
}

/** Keeps notes as stored, each only over an older copy (or none): never a newer one with an older one. */
export async function putMany(rows: RawNote[]): Promise<void> {
  if (!rows.length) return;
  // Full or unavailable: the copy is a convenience, the server has everything.
  await withDb(async (db) => {
    const tx = db.transaction(NOTES, 'readwrite');
    const store = tx.objectStore(NOTES);
    for (const row of rows) {
      const kept = store.get(row.id);
      kept.onsuccess = () => {
        const old = kept.result as RawNote | undefined;
        if (!old || !(old.version > row.version)) store.put(row);
      };
    }
    await done(tx);
  }, undefined);
}

export async function removeMany(ids: string[]): Promise<void> {
  if (!ids.length) return;
  await withDb(async (db) => {
    const tx = db.transaction(NOTES, 'readwrite');
    const store = tx.objectStore(NOTES);
    for (const id of ids) store.delete(id);
    await done(tx);
  }, undefined);
}

export function getMeta<T>(key: string): Promise<T | undefined> {
  return withDb(async (db) => (await request(db.transaction(META, 'readonly').objectStore(META).get(key))) as T | undefined, undefined);
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  await withDb(async (db) => {
    const tx = db.transaction(META, 'readwrite');
    tx.objectStore(META).put(value, key);
    await done(tx);
  }, undefined);
}

/** Deletes the whole database (signing out of the device). */
export async function deleteLocalNotes(): Promise<void> {
  const db = await opening?.catch(() => null);
  db?.close();
  opening = null;
  failedAt = 0;
  await new Promise<void>((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}
