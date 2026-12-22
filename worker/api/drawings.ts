/** Drawings: both parts uploaded encrypted, then saved as a revision in one step that checks none was saved meanwhile. */
import { activeStorage, deleteBlob, drawingKey, getBlob, KV_MAX_BYTES, putBlob, type StorageKind } from '../storage';
import { assert, isCipher, isId } from '../util';
import { api, idParam, readJson } from './context';
import { currentGen, refusePlaintext } from '../encryption';
import { SANDBOX_CSP } from './files';
import type { Env } from '../env';

export interface DrawingRow {
  id: string;
  note_id: string | null;
  rev: string;
  storage: StorageKind;
  text: string;
  size: number;
  created_at: number;
  updated_at: number;
  /** 1 when end-to-end encrypted: this revision's key, wrapped by the master key, is in `sealed`. */
  enc?: number;
  sealed?: string;
  kgen?: number;
}

const REV_RE = /^[0-9a-z]{4,24}$/;

const deleteRevision = (env: Env, id: string, rev: string) =>
  Promise.all([deleteBlob(env, drawingKey(id, rev, 'scene')), deleteBlob(env, drawingKey(id, rev, 'svg'))]);

api.get('/drawings', async (c) => {
  const { results } = await c.env.DB.prepare(
    'SELECT id, note_id, rev, storage, size, created_at, updated_at, enc FROM drawings ORDER BY updated_at DESC',
  ).all<{ enc: number }>();
  return c.json({ drawings: results.map((d) => ({ ...d, enc: !!d.enc })) });
});

/** Ciphertext, for the app to decrypt with the revision's key; a row with none (put there some other way) it refuses to show. */
function sealedDrawingHeaders(row: DrawingRow): Record<string, string> {
  return {
    ETag: `"${row.rev}"`,
    'Cache-Control': 'private, no-cache',
    'Content-Type': 'application/octet-stream',
    'Content-Security-Policy': SANDBOX_CSP,
    'X-Kb-Key': row.sealed ?? '',
  };
}

api.get('/drawings/:file{[A-Za-z0-9_-]+\\.svg}', async (c) => {
  const id = c.req.param('file').slice(0, -4);
  assert(isId(id), 400, 'bad_id', 'Invalid drawing id.');
  const row = await c.env.DB.prepare('SELECT * FROM drawings WHERE id = ?').bind(id).first<DrawingRow>();
  assert(row, 404, 'not_found', 'Drawing not found.');
  const headers = sealedDrawingHeaders(row);
  if (c.req.header('if-none-match') === headers.ETag) return new Response(null, { status: 304, headers });
  const stream = await getBlob(c.env, drawingKey(id, row.rev, 'svg'));
  assert(stream, 404, 'not_found', 'Drawing image is missing from storage.');
  return new Response(stream, { headers });
});

api.get('/drawings/:id/scene', async (c) => {
  const id = idParam(c);
  const row = await c.env.DB.prepare('SELECT * FROM drawings WHERE id = ?').bind(id).first<DrawingRow>();
  assert(row, 404, 'not_found', 'Drawing not found.');
  const stream = await getBlob(c.env, drawingKey(id, row.rev, 'scene'));
  assert(stream, 404, 'not_found', 'Drawing data is missing from storage.');
  return new Response(stream, { headers: sealedDrawingHeaders(row) });
});

/** Step 1 & 2 of a save: upload scene and SVG for a new revision (raw bodies, streamed). */
api.put('/drawings/:id/blob/:part', async (c) => {
  const id = idParam(c);
  const part = c.req.param('part');
  assert(part === 'scene' || part === 'svg', 400, 'bad_part');
  const rev = c.req.query('rev') ?? '';
  assert(REV_RE.test(rev), 400, 'bad_rev', 'Invalid revision.');
  const kind = activeStorage(c.env);
  assert(kind, 503, 'no_storage', 'No file storage is set up. Add a KV namespace (FILES_KV).');
  const length = Number(c.req.header('content-length') ?? '0');
  assert(length > 0, 400, 'empty');
  assert(length <= KV_MAX_BYTES, 413, 'too_large', 'This drawing is too large to save.');
  const body = c.req.raw.body;
  assert(body, 400, 'empty');
  const db = c.env.DB;
  // Only ciphertext (sent as octet-stream). Refused here, not at step 3, so readable parts never reach storage.
  refusePlaintext((c.req.header('content-type') ?? '').split(';')[0].trim() === 'application/octet-stream');
  // A revision already in use is never written over: its parts are what the drawing shows.
  const current = await db.prepare('SELECT rev FROM drawings WHERE id = ?').bind(id).first<{ rev: string }>();
  assert(current?.rev !== rev, 409, 'rev_in_use', 'That drawing revision is already saved.');
  await putBlob(c.env, drawingKey(id, rev, part), body);
  return c.json({ ok: true, size: length });
});

/** Step 3: point the drawing at the uploaded revision and drop the old one. */
api.put('/drawings/:id', async (c) => {
  const id = idParam(c);
  const body = await readJson<{
    rev?: string;
    size?: number;
    created_at?: number;
    base_rev?: unknown;
    enc?: unknown;
    sealed?: unknown;
  }>(c);
  const rev = body.rev ?? '';
  assert(REV_RE.test(rev), 400, 'bad_rev', 'Invalid revision.');
  // base_rev (null: new drawing) refuses a save over a newer revision, so two devices can't overwrite each other.
  // Older app versions don't send it and save as before.
  const checked = 'base_rev' in body;
  const baseRev = body.base_rev ?? null;
  assert(!checked || baseRev === null || (typeof baseRev === 'string' && REV_RE.test(baseRev)), 400, 'bad_rev', 'Invalid base revision.');
  const kind = activeStorage(c.env);
  assert(kind, 503, 'no_storage');
  const db = c.env.DB;
  // Unused parts (refused, or another device saved first) are deleted, unless shown (this step resent after a lost answer).
  const dropRevision = async () => {
    const now = await db.prepare('SELECT rev FROM drawings WHERE id = ?').bind(id).first<{ rev: string }>();
    if (now?.rev !== rev) await deleteRevision(c.env, id, rev);
  };
  // The parts are ciphertext under this revision's own key, which comes wrapped by the master key in `sealed`.
  let sealed: string;
  let gen: number;
  try {
    refusePlaintext(body.enc === true);
    assert(isCipher(body.sealed, 4000), 400, 'bad_cipher', 'This drawing isn’t encrypted the way Lumen expects, so it wasn’t saved.');
    sealed = body.sealed;
    gen = await currentGen(db);
  } catch (err) {
    // Its parts were uploaded first; they'll never be used.
    c.executionCtx.waitUntil(dropRevision());
    throw err;
  }
  const previous = await db.prepare('SELECT * FROM drawings WHERE id = ?').bind(id).first<DrawingRow>();
  const now = Date.now();
  const size = typeof body.size === 'number' ? Math.max(0, Math.floor(body.size)) : 0;
  // `text` is what older versions kept for search: nothing reads it, so a save clears it.
  const row = await db
    .prepare(
      `INSERT INTO drawings (id, note_id, rev, storage, size, created_at, updated_at, enc, sealed, kgen) VALUES (?, NULL, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET note_id = NULL, rev = excluded.rev, storage = excluded.storage,
         text = '', size = excluded.size, updated_at = excluded.updated_at,
         enc = excluded.enc, sealed = excluded.sealed, kgen = excluded.kgen
       ${checked ? 'WHERE drawings.rev IS ?' : ''}
       RETURNING *`,
    )
    .bind(
      id,
      rev,
      kind,
      size,
      typeof body.created_at === 'number' ? body.created_at : now,
      now,
      sealed,
      gen,
      ...(checked ? [baseRev] : []),
    )
    .first<DrawingRow>();
  if (!row) {
    // Saved elsewhere first: this revision's files will never be used.
    c.executionCtx.waitUntil(dropRevision());
    const current = await db.prepare('SELECT * FROM drawings WHERE id = ?').bind(id).first<DrawingRow>();
    return c.json(
      { error: 'drawing_conflict', message: 'This drawing was changed on another device since you opened it.', drawing: current },
      409,
    );
  }
  if (previous && previous.rev !== rev) c.executionCtx.waitUntil(deleteRevision(c.env, id, previous.rev));
  return c.json(row);
});

api.delete('/drawings/:id', async (c) => {
  const id = idParam(c);
  const row = await c.env.DB.prepare('SELECT * FROM drawings WHERE id = ?').bind(id).first<DrawingRow>();
  assert(row, 404, 'not_found', 'Drawing not found.');
  await c.env.DB.prepare('DELETE FROM drawings WHERE id = ?').bind(id).run();
  await deleteRevision(c.env, id, row.rev);
  return c.json({ ok: true });
});
