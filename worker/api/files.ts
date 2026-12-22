/** Uploads: storing them encrypted, serving them safely, and removing those nothing uses. */
import { activeStorage, deleteBlob, drawingKey, fileKey, getBlob, KV_MAX_BYTES, putBlob, sealedFileKey, type StorageKind } from '../storage';
import { assert, isCipher, isId, newId } from '../util';
import { Ctx, api, idParam, readJson } from './context';
import { currentGen, refusePlaintext } from '../encryption';
import type { DrawingRow } from './drawings';

interface FileRow {
  id: string;
  note_id: string | null;
  name: string;
  mime: string;
  size: number;
  storage: StorageKind;
  created_at: number;
  /** 1 when end-to-end encrypted: name and type are in `sealed` with the file's key, the bytes under `blob`. */
  enc?: number;
  sealed?: string;
  kgen?: number;
  blob?: string;
}

/** A file row as the app sees it (the storage key stays on the server). Its address has only its id: its name is encrypted. */
function fileOut(f: FileRow) {
  const { blob: _b, ...rest } = f;
  return { ...rest, enc: !!f.enc, url: `/api/files/${f.id}` };
}

export const BAD_FILE_CIPHER = 'This file isn’t encrypted the way Lumen expects, so it wasn’t saved.';

/** So each encrypted copy of a file has a storage key of its own. */
const blobSuffix = () => newId(8);

/** Uploaded content can't run script, even when opened directly in a tab. */
export const SANDBOX_CSP = "default-src 'none'; img-src data: blob:; media-src 'self'; style-src 'unsafe-inline'; font-src data:; sandbox";

/** The wrapped key (and name and type) of an encrypted upload, from its request headers. */
function sealedHeader(c: Ctx): string {
  const sealed = c.req.header('x-kb-sealed') ?? '';
  assert(isCipher(sealed, 4000), 400, 'bad_cipher', BAD_FILE_CIPHER);
  return sealed;
}

/** The size of an upload's body, within the storage's limit. An encrypted file is 28 bytes longer (IV and tag). */
function uploadLength(c: Ctx): number {
  const length = Number(c.req.header('content-length') ?? '0');
  assert(length > 0, 400, 'empty', 'The file is empty.');
  assert(length <= KV_MAX_BYTES, 413, 'too_large', `Files can be up to ${KV_MAX_BYTES / 1024 / 1024} MB.`);
  return length;
}

api.get('/files', async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM files ORDER BY created_at DESC').all<FileRow>();
  return c.json({ files: results.map(fileOut) });
});

/** Only ciphertext (x-kb-enc: 1) under the app's id; its key, name and type come wrapped in x-kb-sealed. The server keeps no link to a note. */
api.post('/files', async (c) => {
  const kind = activeStorage(c.env);
  assert(kind, 503, 'no_storage', 'No file storage is set up. Add a KV namespace (FILES_KV).');
  refusePlaintext(c.req.header('x-kb-enc') === '1');
  const length = uploadLength(c);
  const body = c.req.raw.body;
  assert(body, 400, 'empty', 'The file is empty.');
  const db = c.env.DB;
  const sealed = sealedHeader(c);
  const gen = await currentGen(db);

  const id = c.req.header('x-file-id');
  assert(isId(id), 400, 'bad_id', 'An encrypted file needs its id.');
  const existing = await db.prepare('SELECT * FROM files WHERE id = ?').bind(id).first<FileRow>();
  if (existing) {
    await body.cancel();
    return c.json(fileOut(existing));
  }

  // Every upload under a key of its own, so the loser of two at once deletes only its copy.
  const key = sealedFileKey(id, blobSuffix());
  await putBlob(c.env, key, body);
  const row = await db
    .prepare(
      `INSERT INTO files (id, note_id, name, mime, size, storage, created_at, enc, sealed, kgen, blob)
       VALUES (?, NULL, '', 'application/octet-stream', ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING RETURNING *`,
    )
    .bind(id, length, kind, Date.now(), sealed, gen, key)
    .first<FileRow>();
  if (!row) {
    // The same file arrived twice at once (a restore on two devices): the first one stays.
    c.executionCtx.waitUntil(deleteBlob(c.env, key));
    const existing = await db.prepare('SELECT * FROM files WHERE id = ?').bind(id).first<FileRow>();
    assert(existing, 409, 'exists', 'A file with this id already exists.');
    return c.json(fileOut(existing));
  }
  return c.json(fileOut(row), 201);
});

async function serveFile(c: Ctx) {
  const id = idParam(c);
  const cacheControl = 'private, max-age=31536000, immutable';
  // An encrypted file never changes under its id, so that copy is answered without a lookup.
  const inm = c.req.header('if-none-match');
  if (inm === `"${id}.e"`) {
    return new Response(null, { status: 304, headers: { ETag: inm, 'Cache-Control': cacheControl } });
  }
  const row = await c.env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first<FileRow>();
  assert(row, 404, 'not_found', 'File not found.');
  const stream = await getBlob(c.env, fileKey(id, row.blob));
  assert(stream, 404, 'not_found', 'File content is missing from storage.');
  // Ciphertext, for the app to decrypt; the wrapped key (and the name and type inside it) travels in a header.
  // A row with none (put there some other way) the app refuses to show.
  return new Response(stream, {
    headers: {
      ETag: `"${id}.e"`,
      'Cache-Control': cacheControl,
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': "attachment; filename*=UTF-8''encrypted",
      'Content-Security-Policy': SANDBOX_CSP,
      'X-Kb-Key': row.sealed ?? '',
    },
  });
}

api.get('/files/:id/:name', serveFile);
api.get('/files/:id', serveFile);

api.delete('/files/:id', async (c) => {
  const id = idParam(c);
  const row = await c.env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first<FileRow>();
  assert(row, 404, 'not_found', 'File not found.');
  await c.env.DB.prepare('DELETE FROM files WHERE id = ?').bind(id).run();
  await deleteBlob(c.env, fileKey(id, row.blob));
  return c.json({ ok: true });
});

/** Files and drawings added or changed this recently are never offered for deletion. */
const CLEANUP_GRACE_MS = 7 * 86_400_000;

/**
 * Finds unused uploads and drawings; with dryRun: false deletes only those confirmed. `referenced` comes from the
 * device (every note, trash, version and unsent edit, decrypted there; too slow for the Worker), so restoring a
 * version never loses images. Last week's are spared: a note linking to them may not have synced yet.
 */
api.post('/files/cleanup', async (c) => {
  const body = await readJson<{ dryRun?: boolean; referenced?: unknown; confirm?: unknown }>(c).catch(() => ({ dryRun: true }) as { dryRun: boolean; referenced?: unknown; confirm?: unknown });
  const dryRun = body.dryRun !== false;
  assert(Array.isArray(body.referenced), 409, 'needs_client', 'This copy of Lumen is out of date. Reload the page and try again.');
  const refs = new Set(body.referenced.filter(isId));
  let agreed: { files: Set<string>; drawings: Set<string> } | null = null;
  if (!dryRun) {
    const confirm = body.confirm as { files?: unknown; drawings?: unknown } | undefined;
    assert(confirm && Array.isArray(confirm.files) && Array.isArray(confirm.drawings), 400, 'bad_request', 'Say which files to delete.');
    agreed = { files: new Set(confirm.files.filter(isId)), drawings: new Set(confirm.drawings.filter(isId)) };
  }
  const db = c.env.DB;
  const before = Date.now() - CLEANUP_GRACE_MS;
  const [files, drawings] = await db.batch([
    db.prepare('SELECT id, size, sealed, blob FROM files WHERE created_at < ?').bind(before),
    db.prepare('SELECT id, rev, size FROM drawings WHERE updated_at < ?').bind(before),
  ]);
  type Unused = Pick<FileRow, 'id' | 'size' | 'sealed' | 'blob'>;
  let unusedFiles = (files.results as unknown as Unused[]).filter((f) => !refs.has(f.id));
  let unusedDrawings = (drawings.results as unknown as Pick<DrawingRow, 'id' | 'rev' | 'size'>[]).filter((d) => !refs.has(d.id));

  if (agreed) {
    // Only what was shown and agreed to: anything the check finds unused now that wasn't, stays.
    const ok = agreed;
    unusedFiles = unusedFiles.filter((f) => ok.files.has(f.id));
    unusedDrawings = unusedDrawings.filter((d) => ok.drawings.has(d.id));
    const each = (ids: string[]) => JSON.stringify(ids);
    await db.batch([
      db.prepare('DELETE FROM files WHERE id IN (SELECT value FROM json_each(?))').bind(each(unusedFiles.map((f) => f.id))),
      db.prepare('DELETE FROM drawings WHERE id IN (SELECT value FROM json_each(?))').bind(each(unusedDrawings.map((d) => d.id))),
    ]);
    const keys = [
      ...unusedFiles.map((f) => fileKey(f.id, f.blob)),
      ...unusedDrawings.flatMap((d) => [drawingKey(d.id, d.rev, 'scene'), drawingKey(d.id, d.rev, 'svg')]),
    ];
    await Promise.all(keys.map((key) => deleteBlob(c.env, key)));
  }
  const bytes = unusedFiles.reduce((s, f) => s + f.size, 0) + unusedDrawings.reduce((s, d) => s + d.size, 0);
  return c.json({
    dryRun,
    // Its name is in `sealed`, for the app to show.
    files: unusedFiles.map((f) => ({ id: f.id, size: f.size, sealed: f.sealed })),
    drawings: unusedDrawings.map((d) => ({ id: d.id, size: d.size })),
    bytes,
  });
});
