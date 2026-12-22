/** Folders: making, renaming (encrypted names), moving (never into themselves), deleting (notes go to the trash). */
import { assert, HttpError, isCipher, isId } from '../util';
import { api, idParam, readJson } from './context';
import { currentGen, refusePlaintext } from '../encryption';

/** A folder row as the app sees it: `sealed` holds the encrypted name (`enc` unset: one put there some other way). */
export function folderOut(row: Record<string, unknown> | null) {
  return row ? { ...row, enc: !!row.enc } : row;
}

export const BAD_FOLDER_CIPHER = 'This folder name isn’t encrypted the way Lumen expects, so it wasn’t saved.';
const FOLDER_CYCLE = 'A folder can’t be moved inside itself or one of its own subfolders.';
const FOLDER_MISSING = 'That folder no longer exists. It may have been deleted on another device.';

/** Why a folder couldn't go under `parentId` (the statement checked both at once): it's gone, or it's inside the folder. */
async function refuseParent(db: D1Database, id: string, parentId: string | null): Promise<never> {
  if (parentId && parentId !== id) {
    const parent = await db.prepare('SELECT 1 AS ok FROM folders WHERE id = ?').bind(parentId).first();
    assert(parent, 409, 'folder_missing', FOLDER_MISSING);
  }
  throw new HttpError(400, 'cycle', FOLDER_CYCLE);
}

/** `anc`: the folder bound to the first `?` and all above it. UNION (not UNION ALL) ends even if older data loops. */
const ANCESTORS = `anc(id) AS (
  SELECT ? UNION SELECT f.parent_id FROM folders f JOIN anc ON f.id = anc.id WHERE f.parent_id IS NOT NULL
)`;

api.post('/folders', async (c) => {
  const body = await readJson<Record<string, unknown>>(c);
  const db = c.env.DB;
  refusePlaintext(body.enc === true || body.enc === 1);
  // Bound to the folder's id, so the app chooses it.
  assert(isId(body.id), 400, 'bad_id', 'An encrypted folder needs its id.');
  assert(isCipher(body.sealed, 4000), 400, 'bad_cipher', BAD_FOLDER_CIPHER);
  const id = body.id;
  const gen = await currentGen(db);
  const parentId = isId(body.parent_id) ? body.parent_id : null;
  const now = Date.now();
  // Parent must exist and (a reused id, as in a restore, updates that folder) not be inside it: one statement, like a move.
  const row = await db
    .prepare(
      `WITH RECURSIVE ${ANCESTORS}
       INSERT INTO folders (id, parent_id, name, sort, created_at, updated_at, enc, sealed, kgen)
       SELECT ?2, ?1, '', ?3, ?4, ?4, 1, ?5, ?6
       WHERE NOT EXISTS (SELECT 1 FROM anc WHERE anc.id = ?2) AND (?1 IS NULL OR EXISTS (SELECT 1 FROM folders p WHERE p.id = ?1))
       ON CONFLICT(id) DO UPDATE SET parent_id = excluded.parent_id, name = excluded.name, updated_at = excluded.updated_at,
         enc = excluded.enc, sealed = excluded.sealed, kgen = excluded.kgen
       RETURNING *`,
    )
    .bind(parentId, id, typeof body.sort === 'number' ? body.sort : 0, now, body.sealed, gen)
    .first();
  if (!row) return refuseParent(db, id, parentId);
  return c.json(folderOut(row), 201);
});

api.patch('/folders/:id', async (c) => {
  const id = idParam(c);
  const body = await readJson<Record<string, unknown>>(c);
  const db = c.env.DB;
  const sets: string[] = [];
  const params: unknown[] = [];
  refusePlaintext(!('name' in body));
  if ('sealed' in body) {
    // A new encrypted name.
    assert(isCipher(body.sealed, 4000), 400, 'bad_cipher', BAD_FOLDER_CIPHER);
    // The name is the folder's only encrypted field, so a new one is wholly in the current key.
    const gen = await currentGen(db);
    sets.push('enc = 1', "name = ''", 'sealed = ?', 'kgen = ?');
    params.push(body.sealed, gen);
  }
  let newParent: string | null = null;
  if ('parent_id' in body) {
    const parentId = body.parent_id === null ? null : body.parent_id;
    assert(parentId === null || isId(parentId), 400, 'bad_parent', 'Invalid parent folder.');
    assert(parentId !== id, 400, 'cycle', FOLDER_CYCLE);
    newParent = parentId;
    sets.push('parent_id = ?');
    params.push(parentId);
  }
  if (typeof body.sort === 'number') {
    sets.push('sort = ?');
    params.push(body.sort);
  }
  assert(sets.length, 400, 'nothing_to_update');
  sets.push('updated_at = ?');
  params.push(Date.now());
  // Move and checks in one statement, so two devices moving folders into each other can't both succeed and
  // make a loop, and nothing moves into a folder deleted meanwhile.
  const checks = newParent
    ? ` AND EXISTS (SELECT 1 FROM folders p WHERE p.id = ?) AND NOT EXISTS (WITH RECURSIVE ${ANCESTORS} SELECT 1 FROM anc WHERE anc.id = ?)`
    : '';
  const row = await db
    .prepare(`UPDATE folders SET ${sets.join(', ')} WHERE id = ?${checks} RETURNING *`)
    .bind(...params, id, ...(newParent ? [newParent, newParent, id] : []))
    .first();
  if (!row && newParent) {
    const exists = await db.prepare('SELECT 1 AS ok FROM folders WHERE id = ?').bind(id).first();
    if (exists) return refuseParent(db, id, newParent);
  }
  assert(row, 404, 'not_found', 'Folder not found.');
  return c.json(folderOut(row));
});

api.delete('/folders/:id', async (c) => {
  const id = idParam(c);
  const db = c.env.DB;
  // UNION, not UNION ALL: it stops at a folder already seen, so a loop in older data can't make it run forever.
  const sub = `WITH RECURSIVE sub(id) AS (SELECT ?1 UNION SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id)`;
  const [trashed] = await db.batch([
    db
      .prepare(
        `${sub} UPDATE notes SET deleted_at = COALESCE(deleted_at, ?2), folder_id = NULL
         WHERE folder_id IN (SELECT id FROM sub) RETURNING id`,
      )
      .bind(id, Date.now()),
    db.prepare(`${sub} DELETE FROM folders WHERE id IN (SELECT id FROM sub)`).bind(id),
  ]);
  // Counted from RETURNING: D1's change count also includes what triggers change (the list token).
  return c.json({ ok: true, trashed: trashed.results.length });
});
