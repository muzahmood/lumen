import { strToU8, strFromU8, unzipSync, Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import { api, ApiError, currentCodec, errorMessage, NetworkError } from './api';
import { toBase64Url } from './crypto';
import { flushAll, notesNotOnServer } from './saver';
import { DAMAGED_KEY, openSealedBackup, readSealedBackup, sealBackup } from './sealedBackup';
import { loadAll, useApp } from './store';
import type { DrawingInfo, FileInfo, Folder, KeyringData, Note } from './types';
import { currentKeyring, deviceKeys, keysFromSecret } from './vault';
import { uploadForNote } from './upload';
import { safeName, todayIso, uploadSafeName } from './utils';

/**
 * Backup .zip: kb-backup.json (everything a restore needs), files/<id>-<name>, drawings/<id>.excalidraw
 * and .svg, notes/<folders>/<title>.md (readable copies with relative links).
 */

interface Manifest {
  format: 'kb-backup';
  version: 1;
  exported_at: number;
  folders: Folder[];
  notes: BackupNote[];
  files: FileInfo[];
  drawings: DrawingInfo[];
}

type Field = 'title' | 'tags';

/** Undecryptable title or tags are left empty and named in `unreadable`, so a restore never writes stand-ins over them. */
type BackupNote = Note & { unreadable?: Field[] };

/** `titleUnreadable` is set by the codec (e2ee.ts). */
type OpenedNote = Note & { titleUnreadable?: boolean };

function backupNote(n: OpenedNote): BackupNote {
  const { titleUnreadable, tagsUnreadable, ...note } = n;
  const unreadable: Field[] = [...(titleUnreadable ? (['title'] as const) : []), ...(tagsUnreadable ? (['tags'] as const) : [])];
  if (!unreadable.length) return note;
  return { ...note, ...(titleUnreadable ? { title: '' } : {}), ...(tagsUnreadable ? { tags: [] } : {}), unreadable };
}

/** Fields a backed-up note lacks (see BackupNote), from a backup made by any version. */
function lostFields(n: BackupNote): Set<Field> {
  return new Set(Array.isArray(n.unreadable) ? n.unreadable.filter((f): f is Field => f === 'title' || f === 'tags') : []);
}

export type Progress = (message: string, fraction?: number) => void;

/** Files put in a backup as they are, not compressed (they hardly shrink): by their type. */
const STORED_AS_IS = /^(image|video|audio)\/|zip|pdf/;

/**
 * Decrypted bytes (a backup holds readable copies), fresh from the server: the device's copy may be an older
 * revision. Retried once for a brief drop; a 4xx refusal would only be refused again.
 */
async function fetchBytesRetry(url: string): Promise<Uint8Array> {
  try {
    return await api.assetBytes(url, { fresh: true });
  } catch (err) {
    if (err instanceof ApiError && err.status >= 400 && err.status < 500) throw err;
    await new Promise((r) => setTimeout(r, 1500));
    return api.assetBytes(url, { fresh: true });
  }
}

/**
 * Nothing more would get through, so a backup or restore stops; otherwise a backup would list every later
 * file as missing and be kept as if whole. Any other error is about one item, which is listed and skipped.
 */
function stopsAll(err: unknown): boolean {
  if (err instanceof NetworkError) return true;
  return err instanceof ApiError && (err.status === 401 || ['quota_exceeded', 'encryption_required'].includes(err.code));
}

/** YAML front matter (title, tags, dates) as Obsidian and most Markdown tools read it. */
export function frontMatter(n: Pick<Note, 'title' | 'tags' | 'created_at' | 'updated_at'>): string {
  const esc = (s: string) => JSON.stringify(s);
  const lines = ['---', `title: ${esc(n.title || 'Untitled')}`];
  if (n.tags.length) lines.push(`tags: [${n.tags.map(esc).join(', ')}]`);
  lines.push(`created: ${new Date(n.created_at).toISOString()}`, `updated: ${new Date(n.updated_at).toISOString()}`, '---', '');
  return lines.join('\n');
}

/**
 * `missing`: files and drawings that failed even after a retry, so the person knows now. `unreadable`: notes
 * this device can't decrypt, left out rather than stopping the backup. `encrypted`: a .lumenbackup
 * (sealedBackup.ts). `unsent`: notes whose edits still aren't on the server, which the backup is made from.
 */
export async function exportBackup(
  onProgress: Progress,
  opts: { encrypted?: boolean } = {},
): Promise<{ blob: Blob; filename: string; missing: string[]; unreadable: string[]; unsent: string[] }> {
  // Checked first, so a long download isn't wasted on a backup that can't be encrypted.
  const sealing = opts.encrypted ? await sealingKey() : null;
  onProgress('Reading notes…', 0);
  await flushAll().catch(() => undefined);
  // Never the offline copy: it may lack folders made since.
  const boot = await api.bootstrap({ fresh: true });
  // This device can't decrypt: a readable backup would hold ciphertext for every note.
  if (!currentCodec()) {
    throw new Error('Your notes are end-to-end encrypted, and this device can’t decrypt them yet. Reload Lumen and unlock it to back them up.');
  }
  const notes: BackupNote[] = [];
  const unreadableIds: string[] = [];
  let after = 0;
  for (;;) {
    const page = await api.exportNotes(after);
    notes.push(...page.notes.map(backupNote));
    unreadableIds.push(...page.unreadable);
    onProgress(`Reading notes… ${notes.length}`, 0.1);
    if (page.next === null) break;
    after = page.next;
  }
  const [{ files }, { drawings }] = await Promise.all([api.listFiles(), api.listDrawings()]);

  // Zipped as it comes, each item kept as a Blob once in, so the tab holds one download at a time, not the
  // whole library (a large one crashed a phone's tab).
  const parts: Blob[] = [];
  let chunks: Uint8Array[] = [];
  const zip = new Zip((err, chunk) => {
    if (err) throw err;
    chunks.push(chunk);
  });
  const add = (path: string, bytes: Uint8Array, level: 0 | 6 = 6) => {
    const entry = level ? new ZipDeflate(path, { level }) : new ZipPassThrough(path);
    zip.add(entry);
    entry.push(bytes, true);
    parts.push(new Blob(chunks as BlobPart[]));
    chunks = [];
  };
  const total = files.length + drawings.length;
  let done = 0;
  const fileNames = new Map<string, string>();
  const missing: string[] = [];
  for (const f of files) {
    const path = `files/${f.id}-${uploadSafeName(f.name)}`;
    fileNames.set(f.id, path);
    try {
      add(path, await fetchBytesRetry(`/api/files/${f.id}`), STORED_AS_IS.test(f.mime) ? 0 : 6);
    } catch (err) {
      if (stopsAll(err)) throw err;
      missing.push(f.name);
    }
    onProgress(`Downloading files… ${++done} of ${total}`, 0.15 + (0.75 * done) / Math.max(1, total));
  }
  for (const d of drawings) {
    try {
      add(`drawings/${d.id}.excalidraw`, await fetchBytesRetry(`/api/drawings/${d.id}/scene`));
      add(`drawings/${d.id}.svg`, await fetchBytesRetry(`/api/drawings/${d.id}.svg`));
    } catch (err) {
      if (stopsAll(err)) throw err;
      missing.push(`a drawing (${d.id})`);
    }
    onProgress(`Downloading drawings… ${++done} of ${total}`, 0.15 + (0.75 * done) / Math.max(1, total));
  }

  // Readable Markdown copies.
  const byId = new Map(boot.folders.map((f) => [f.id, f]));
  const folderDir = (id: string | null): string[] => {
    const parts: string[] = [];
    let cur = id ? byId.get(id) : undefined;
    let guard = 0;
    while (cur && guard++ < 50) {
      parts.unshift(safeName(cur.name, 'Folder'));
      cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    }
    return parts;
  };
  const used = new Set<string>();
  for (const n of notes) {
    if (n.deleted_at) continue;
    const dir = ['notes', ...folderDir(n.folder_id)];
    const base = safeName(n.title || 'Untitled');
    let path = `${dir.join('/')}/${base}.md`;
    for (let i = 2; used.has(path.toLowerCase()); i++) path = `${dir.join('/')}/${base} ${i}.md`;
    used.add(path.toLowerCase());
    const up = '../'.repeat(dir.length);
    const body = n.content
      .replace(/\/api\/files\/([A-Za-z0-9_-]+)(?:\/[^\s)"]*)?/g, (m, id: string) => (fileNames.has(id) ? up + fileNames.get(id) : m))
      .replace(/\/api\/drawings\/([A-Za-z0-9_-]+)\.svg/g, (_m, id: string) => `${up}drawings/${id}.svg`);
    add(path, strToU8(frontMatter(n) + body));
  }

  const manifest: Manifest = {
    format: 'kb-backup',
    version: 1,
    exported_at: Date.now(),
    folders: boot.folders,
    notes,
    files,
    drawings,
  };
  add('kb-backup.json', strToU8(JSON.stringify(manifest)));
  // Named by the title in the note list, which is encrypted separately and usually still opens.
  const titles = new Map(boot.notes.map((n) => [n.id, n.title]));
  const unreadable = unreadableIds.map((id) => titles.get(id) || 'Untitled');
  const listed = useApp.getState().notes;
  const unsent = notesNotOnServer().map((id) => listed[id]?.title || titles.get(id) || 'Untitled');
  zip.end();
  const data = new Blob([...parts, ...(chunks as BlobPart[])], { type: 'application/zip' });
  notes.length = 0;
  if (sealing) {
    onProgress('Encrypting…', 0.97);
    // Encrypted in one piece (the file's format), so here the tab holds it whole after all.
    const blob = await sealBackup(new Uint8Array(await data.arrayBuffer()), sealing.key, sealing.keyring, sealing.gen);
    onProgress('Done', 1);
    return { blob, filename: `lumen-${todayIso()}.lumenbackup`, missing, unreadable, unsent };
  }
  onProgress('Done', 1);
  return { blob: data, filename: `lumen-${todayIso()}.zip`, missing, unreadable, unsent };
}

async function sealingKey(): Promise<{ key: CryptoKey; keyring: KeyringData; gen: number }> {
  const [key] = deviceKeys();
  if (!key) throw new Error('Unlock Lumen on this device to make an encrypted backup.');
  const keyring = await currentKeyring();
  if (!keyring) throw new Error('Lumen can’t find your encryption settings right now. Check your connection and try again.');
  return { key, keyring: keyring.data, gen: keyring.data.gen ?? 0 };
}

/**
 * Opens with this device's key if it made the backup; otherwise asks for the passphrase or recovery key
 * from then, until it opens or the person gives up (null).
 */
async function backupZip(bytes: Uint8Array, askSecret: (retry: boolean) => Promise<string | null>): Promise<Uint8Array | null> {
  const sealed = readSealedBackup(bytes);
  if (!sealed) return bytes;
  const opened = await openSealedBackup(sealed, deviceKeys());
  if (opened) return opened;
  for (let attempt = 0; ; attempt++) {
    const secret = await askSecret(attempt > 0);
    if (secret === null) return null;
    // A passphrase is used exactly as set (end spaces too); trimmed only as a retry, for a pasted recovery key.
    const keys =
      (await keysFromSecret(sealed.header.keyring, secret)) ??
      (secret.trim() !== secret ? await keysFromSecret(sealed.header.keyring, secret.trim()) : null);
    if (!keys) continue;
    const zip = await openSealedBackup(sealed, keys);
    if (zip) return zip;
    // The secret opened the file's keyring, so it's right; the backup's own key was changed. Don't ask again.
    throw new Error(DAMAGED_KEY);
  }
}

/**
 * Above any backup Lumen makes, below what a tab can hold. A zip bomb is refused by its stated sizes before
 * anything unpacks, and nothing unpacks past a file's stated size.
 */
export const RESTORE_MAX_BYTES = 2 * 1024 ** 3;
export const RESTORE_MAX_ENTRY_BYTES = 512 * 1024 ** 2;

function unzipBackup(zip: Uint8Array): ReturnType<typeof unzipSync> {
  let total = 0;
  return unzipSync(zip, {
    filter: (file) => {
      total += file.originalSize;
      if (file.originalSize > RESTORE_MAX_ENTRY_BYTES || total > RESTORE_MAX_BYTES) {
        throw new Error('This backup unpacks to more than Lumen can restore in a browser (over 2 GB, or a file over 512 MB). Nothing was restored.');
      }
      // The readable Markdown copies aren't read back (kb-backup.json holds every note), so they stay packed.
      return !file.name.startsWith('notes/');
    },
  });
}

const NOT_IN_FILE = 'It isn’t in the backup file.';
const KEPT_AS_IS: Record<Field, string> = {
  title: 'Its title couldn’t be decrypted when the backup was made, so the note was left as it is.',
  tags: 'Its tags couldn’t be decrypted when the backup was made, so the note was left as it is.',
};

const utf8 = new TextEncoder();

/** Fingerprint of what a restore sets besides title, tags and trash. */
async function bodyPrint(n: Pick<Note, 'content' | 'folder_id' | 'pinned'>): Promise<string> {
  const text = JSON.stringify([n.content, n.folder_id ?? null, !!n.pinned]);
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(text))));
}

/** Title and tags are null when this device can't decrypt them. */
interface NoteNow {
  body: string;
  trashed: boolean;
  title: string | null;
  tags: string[] | null;
}

/** Fingerprints only, so the library's text isn't held twice. */
async function notesNow(): Promise<{ notes: Map<string, NoteNow>; unreadable: Set<string> }> {
  const notes = new Map<string, NoteNow>();
  const unreadable = new Set<string>();
  for (let after = 0; ; ) {
    const page = await api.exportNotes(after);
    for (const n of page.notes as OpenedNote[]) {
      notes.set(n.id, { body: await bodyPrint(n), trashed: !!n.deleted_at, title: n.titleUnreadable ? null : n.title, tags: n.tagsUnreadable ? null : n.tags });
    }
    for (const id of page.unreadable) unreadable.add(id);
    if (page.next === null) return { notes, unreadable };
    after = page.next;
  }
}

async function sameDrawing(id: string, scene: Uint8Array, svg: Uint8Array): Promise<boolean> {
  try {
    const [sceneNow, svgNow] = await Promise.all([api.drawingPart(id, 'scene', { fresh: true }), api.drawingPart(id, 'svg', { fresh: true })]);
    return sceneNow === strFromU8(scene) && svgNow === strFromU8(svg);
  } catch (err) {
    if (stopsAll(err)) throw err;
    // Unreadable: taken as changed, so it's kept.
    return false;
  }
}

export interface RestoreResult {
  notes: number;
  /** Of those, how many went back into the trash, as in the backup. */
  toTrash: number;
  files: number;
  drawings: number;
  /** Changed since the backup, so left as they are (drawings keep no history to fall back on). */
  keptDrawings: number;
  failed: string[];
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const restoredCounts = (r: RestoreResult) => `${plural(r.notes, 'note', 'notes')}, ${plural(r.files, 'file', 'files')} and ${plural(r.drawings, 'drawing', 'drawings')}`;

export function restoreSummary(r: RestoreResult): { message: string; kind: 'success' | 'error' } {
  const parts = [`Restored ${restoredCounts(r)}.`];
  if (r.toTrash) {
    parts.push(
      r.toTrash === 1
        ? 'One note went back into the trash, where it was when the backup was made; it stays there 30 days.'
        : `${r.toTrash} notes went back into the trash, where they were when the backup was made; they stay there 30 days.`,
    );
  }
  if (r.keptDrawings) {
    parts.push(
      r.keptDrawings === 1
        ? 'A drawing changed since the backup was made was kept as it is.'
        : `${r.keptDrawings} drawings changed since the backup was made were kept as they are.`,
    );
  }
  if (r.failed.length) {
    const shown = r.failed.slice(0, 5).join(', ');
    parts.push(`Couldn’t restore ${shown}${r.failed.length > 5 ? ` and ${r.failed.length - 5} more` : ''}.`);
  }
  return { message: parts.join(' '), kind: r.failed.length ? 'error' : 'success' };
}

export async function restoreBackup(
  file: File,
  onProgress: Progress,
  askSecret: (retry: boolean) => Promise<string | null> = async () => null,
): Promise<RestoreResult | null> {
  onProgress('Opening backup…', 0);
  let zip = await backupZip(new Uint8Array(await file.arrayBuffer()), askSecret);
  if (!zip) return null;
  const entries = unzipBackup(zip);
  // The .zip, and each file's bytes once restored, are dropped so a large backup isn't held several times over.
  zip = null;
  const raw = entries['kb-backup.json'];
  if (!raw) throw new Error('This zip isn’t a Lumen backup (kb-backup.json is missing).');
  const manifest = JSON.parse(strFromU8(raw)) as Manifest;
  delete entries['kb-backup.json'];
  if (manifest.format !== 'kb-backup') throw new Error('Unrecognised backup format.');

  // Parents before children.
  const depth = (f: Folder, seen = 0): number => {
    const parent = manifest.folders.find((p) => p.id === f.parent_id);
    return parent && seen < 50 ? 1 + depth(parent, seen + 1) : 0;
  };
  const folders = [...manifest.folders].sort((a, b) => depth(a) - depth(b));

  const steps = folders.length + manifest.notes.length + manifest.files.length + manifest.drawings.length;
  let done = 0;
  const tick = (label: string) => onProgress(`${label} ${++done} of ${steps}`, done / Math.max(1, steps));
  const result: RestoreResult = { notes: 0, toTrash: 0, files: 0, drawings: 0, keptDrawings: 0, failed: [] };

  /**
   * A failed item is listed and the rest carry on, unless stopsAll. Restoring the same backup again then
   * finishes it: items already as in the backup are left alone.
   */
  const stopped = async (err: unknown) => {
    await loadAll(true).catch(() => undefined);
    return new Error(`The restore stopped after ${restoredCounts(result)}: ${errorMessage(err)} Restore the same backup again to finish it.`);
  };
  const each = async <T>(items: T[], label: string, name: (item: T) => string, put: (item: T) => Promise<void>) => {
    for (const item of items) {
      try {
        await put(item);
      } catch (err) {
        if (stopsAll(err)) throw await stopped(err);
        result.failed.push(`${name(item)} (${errorMessage(err)})`);
      }
      tick(label);
    }
  };
  /** A list of what's there, or null when it can't be had (each item is then checked as it's sent). */
  const listed = async <T>(list: () => Promise<T>): Promise<T | null> => {
    try {
      return await list();
    } catch (err) {
      if (stopsAll(err)) throw await stopped(err);
      return null;
    }
  };

  // A folder changed since the backup (folders keep no history), or whose backed-up name is a stand-in, stays.
  const foldersNow = new Map(useApp.getState().folders.map((f) => [f.id, f]));
  await each(folders, 'Restoring folders…', (f) => `Folder “${f.name}”`, async (f) => {
    const there = foldersNow.get(f.id);
    if (there && (f.nameUnreadable || there.updated_at > manifest.exported_at)) return;
    try {
      await api.createFolder({ id: f.id, name: f.name, parent_id: f.parent_id, sort: f.sort });
    } catch (err) {
      // Parent gone from both: top level rather than not at all, so its notes still have it.
      if (!(err instanceof ApiError && err.code === 'folder_missing' && f.parent_id)) throw err;
      await api.createFolder({ id: f.id, name: f.name, parent_id: null, sort: f.sort });
    }
  });

  // Notes already as in the backup are skipped: resending adds history and a version every device fetches
  // (re-encrypted, the server can't tell it's the same). Without the list, each note is sent.
  const now = await listed(notesNow);

  // Notes before files and drawings: they matter most, and the files can use up the day's storage writes.
  await each(manifest.notes, 'Restoring notes…', (n) => `“${n.title || 'Untitled'}”`, async (n) => {
    const lost = lostFields(n);
    const there = now?.notes.get(n.id);
    if (
      there &&
      there.body === (await bodyPrint(n)) &&
      // Restoring never moves a note into the trash (one the backup has there stays where it is now),
      // and takes one the backup has out of the trash out of it.
      (!!n.deleted_at || !there.trashed) &&
      (lost.has('title') || there.title === n.title) &&
      (lost.has('tags') || JSON.stringify(there.tags) === JSON.stringify(n.tags))
    ) {
      result.notes++;
      return;
    }
    let { title, tags } = n;
    if (lost.size) {
      // Lost in the backup: a note still here keeps its own, a gone one comes back without. If this device
      // can't tell or can't read them either, the note is left as it is rather than lose them.
      const field = lost.has('title') ? 'title' : 'tags';
      if (!now || now.unreadable.has(n.id) || (there && [...lost].some((f) => there[f] === null))) throw new Error(KEPT_AS_IS[field]);
      if (lost.has('title')) title = there?.title ?? '';
      if (lost.has('tags')) tags = there?.tags ?? [];
    }
    await api.createNote({
      restore: true,
      id: n.id,
      title,
      content: n.content,
      folder_id: n.folder_id,
      tags,
      pinned: n.pinned,
      created_at: n.created_at,
      updated_at: n.updated_at,
      deleted_at: n.deleted_at,
    });
    result.notes++;
    // Gone, and trashed in the backup: back in the trash for 30 days from now.
    if (n.deleted_at && !there && now) result.toTrash++;
  });

  // Without these lists, each file is sent (the server skips an id it has) and each drawing saved only as new.
  const haveFiles = await listed(async () => (await api.listFiles()).files);
  const haveDrawings = await listed(async () => (await api.listDrawings()).drawings);
  const hasFile = new Set((haveFiles ?? []).map((f) => f.id));
  const drawingNow = new Map((haveDrawings ?? []).map((d) => [d.id, d.rev]));

  // Found by id: how a name was made safe for the .zip changed over time (names in other scripts).
  const fileKeys = Object.keys(entries).filter((k) => k.startsWith('files/'));
  await each(manifest.files, 'Restoring files…', (f) => f.name, async (f) => {
    const exact = `files/${f.id}-${uploadSafeName(f.name)}`;
    const key = exact in entries ? exact : fileKeys.find((k) => k.startsWith(`files/${f.id}-`));
    const bytes = key ? entries[key] : undefined;
    try {
      if (hasFile.has(f.id)) return;
      if (!bytes) throw new Error(NOT_IN_FILE);
      await api.uploadFile(new Blob([bytes as BlobPart], { type: f.mime }), f.name, { id: f.id });
      result.files++;
    } finally {
      if (key) delete entries[key];
    }
  });

  await each(manifest.drawings, 'Restoring drawings…', (d) => `Drawing ${d.id}`, async (d) => {
    const parts = [`drawings/${d.id}.excalidraw`, `drawings/${d.id}.svg`];
    const [scene, svg] = parts.map((p) => entries[p]);
    try {
      const rev = drawingNow.get(d.id);
      if (rev !== undefined) {
        // Same revision or content: nothing to do. Changed since, it stays: drawings keep no history, so
        // replacing it would lose the newer one for good.
        if (rev !== d.rev && !(scene && svg && (await sameDrawing(d.id, scene, svg)))) result.keptDrawings++;
        return;
      }
      if (!scene || !svg) throw new Error(NOT_IN_FILE);
      try {
        // Only as a new drawing (baseRev null): one saved meanwhile under this id is kept, not replaced.
        await api.saveDrawing(d.id, { scene: strFromU8(scene), svg: strFromU8(svg), createdAt: d.created_at, baseRev: null });
        result.drawings++;
      } catch (err) {
        if (!(err instanceof ApiError && err.code === 'drawing_conflict')) throw err;
        result.keptDrawings++;
      }
    } finally {
      for (const p of parts) delete entries[p];
    }
  });

  await loadAll(true);
  return result;
}

/** Double-quoted values as JSON (as frontMatter writes them), single-quoted with YAML's '' for a quote. */
function scalar(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(v);
      if (typeof parsed === 'string') return parsed;
    } catch {
      /* not JSON: the text between the quotes */
    }
    return v.slice(1, -1);
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

function parseFrontMatter(text: string): { title?: string; tags?: string[]; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { body: text };
  const out: { title?: string; tags?: string[]; body: string } = { body: text.slice(m[0].length) };
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(\w+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, value] = kv;
    if (key === 'title') out.title = scalar(value);
    if (key === 'tags') {
      // A JSON list as frontMatter writes it, else a YAML-style [a, 'b', "c"].
      let list: unknown = null;
      try {
        list = JSON.parse(value.trim());
      } catch {
        list = null;
      }
      const items = Array.isArray(list)
        ? list.filter((t): t is string => typeof t === 'string')
        : value.trim().replace(/^\[|\]$/g, '').split(',').map(scalar);
      out.tags = items.map((t) => t.trim().replace(/^#+/, '')).filter(Boolean);
    }
  }
  return out;
}

/**
 * Import plain .md / .txt files as new notes in the current folder; those of a folder chosen whole, in
 * folders like its own, made as needed, with the pictures they show from it. `failed`: the files not imported,
 * by name; `reason` is why the last of them wasn't. `others`: how many of a folder's files were left out.
 */
export async function importMarkdownFiles(chosen: File[], onProgress: Progress): Promise<{ count: number; failed: string[]; reason: string; others: number }> {
  const { filter, folders } = useApp.getState();
  // Folders by their path in the chosen one, itself the first ("" is where it all goes).
  const made = new Map([['', filter.kind === 'folder' ? filter.id : null]]);
  const folderFor = async (path: string): Promise<string | null> => {
    const known = made.get(path);
    if (known !== undefined) return known;
    const cut = path.lastIndexOf('/');
    const parent = await folderFor(path.slice(0, Math.max(0, cut)));
    const name = path.slice(cut + 1);
    const there = folders.find((f) => f.parent_id === parent && f.name.toLowerCase() === name.toLowerCase());
    const { id } = there ?? (await api.createFolder({ name, parent_id: parent }));
    made.set(path, id);
    return id;
  };
  // A folder brings everything in it: what its app keeps there for itself (.obsidian, .git) is passed over.
  const seen = chosen.filter((f) => !/(^|\/)\./.test(f.webkitRelativePath));
  const files = seen.filter((f) => !f.webkitRelativePath || /\.(md|markdown|txt)$/i.test(f.name));
  let count = 0;
  const failed: string[] = [];
  let reason = '';
  // The folder's other files by path (any case, as the disks they come from mostly ignore it), uploaded when
  // a note shows them.
  const notes = new Set(files);
  const others = new Map(seen.filter((f) => !notes.has(f)).map((f) => [f.webkitRelativePath.toLowerCase(), f]));
  const uploads = new Map<File, Promise<string>>();
  let uploaded = 0;
  /** `![…](path)`, a path relative to the note, now to the file uploaded (or as it was, if that failed). */
  const showPictures = async (body: string, dir: string) => {
    const urls = new Map<string, string>();
    for (const [, , link] of body.matchAll(EMBED)) {
      const file = others.get(pathFrom(dir, link)?.toLowerCase() ?? '');
      if (!file || urls.has(link)) continue;
      if (!uploads.has(file)) {
        uploads.set(
          file,
          uploadForNote(file).then(({ file: info }) => {
            uploaded++;
            return info.url;
          }),
        );
      }
      try {
        urls.set(link, await uploads.get(file)!);
      } catch (err) {
        if (stopsAll(err)) throw err;
        if (!failed.includes(file.name)) failed.push(file.name);
        reason = errorMessage(err);
      }
    }
    return body.replace(EMBED, (all, start: string, link: string, end: string) => (urls.has(link) ? start + urls.get(link) + end : all));
  };
  for (const [i, file] of files.entries()) {
    try {
      // Windows line breaks (\r\n) as the editor keeps them (\n), so lists and tables read the same.
      const text = (await file.text()).replace(/\r\n?/g, '\n');
      const fm = parseFrontMatter(text);
      let body = fm.body;
      let title = fm.title;
      if (!title) {
        const h1 = /^#\s+(.+)\n?/.exec(body.trimStart());
        if (h1) {
          title = h1[1].trim();
          body = body.trimStart().slice(h1[0].length).replace(/^\n+/, '');
        } else {
          title = file.name.replace(/\.(md|markdown|txt)$/i, '');
        }
      }
      const dir = file.webkitRelativePath.split('/').slice(0, -1).join('/');
      const folder_id = await folderFor(dir);
      await api.createNote({ title, content: await showPictures(body, dir), folder_id, tags: fm.tags ?? [] });
    } catch (err) {
      reason = errorMessage(err);
      if (stopsAll(err)) {
        failed.push(...files.slice(i).map((f) => f.name));
        break;
      }
      failed.push(file.name);
      continue;
    }
    count++;
    onProgress(`Imported ${count} of ${files.length}`, count / files.length);
  }
  await loadAll(true);
  return { count, failed, reason, others: seen.length - files.length - uploaded };
}

/** A note's `![alt](path)` or `![alt](<path> "title")`: before the path, the path, after it. */
const EMBED = /(!\[[^\]\n]*\]\(\s*)(<[^>\n]+>|[^\s)]+)([^)\n]*\))/g;

/** Where a link relative to a note in `dir` points, within the folder chosen; null for an address or outside it. */
function pathFrom(dir: string, link: string): string | null {
  const path = link.replace(/^<|>$/g, '');
  if (/^([a-z][\w+.-]*:|[/#])/i.test(path)) return null;
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    /* a bare % in the name: as written */
  }
  const parts = dir ? dir.split('/') : [];
  for (const part of decoded.split('/')) {
    if (part === '..') {
      if (!parts.pop()) return null;
    } else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}
