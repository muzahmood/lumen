/** Notes: encrypted saves (version-checked so two devices can't overwrite each other), trash, history. */
import { assert, cleanSealed, HttpError, isCipher, isId, MAX_CONTENT_BYTES, META_COLUMNS, type NoteRow, parseSealed, textPage, toMeta } from '../util';
import { Ctx, api, idParam, objectItem, readJson } from './context';
import { currentGen, refusePlaintext } from '../encryption';

/** A note as stored, for a device's copy. */
const stored = (row: NoteRow) => ({ ...toMeta(row), content: row.content });

const SNAPSHOT_INTERVAL_MS = 10 * 60 * 1000;
/** A snapshot a save asks for (one that replaces most of the note) is taken at most this often. */
const SNAPSHOT_ASKED_MS = 60 * 1000;
const MAX_VERSIONS_PER_NOTE = 50;
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const trimHistory = (db: D1Database, id: string) =>
  db
    .prepare(
      `DELETE FROM note_versions WHERE note_id = ?1 AND id NOT IN
         (SELECT id FROM note_versions WHERE note_id = ?1 ORDER BY id DESC LIMIT ${MAX_VERSIONS_PER_NOTE})`,
    )
    .bind(id);

export const purgeTrash = (db: D1Database, before = Number.MAX_SAFE_INTEGER) =>
  db.batch([
    db.prepare('DELETE FROM note_versions WHERE note_id IN (SELECT id FROM notes WHERE deleted_at < ?)').bind(before),
    db.prepare('DELETE FROM notes WHERE deleted_at < ? RETURNING id').bind(before),
  ]);

api.get('/notes/:id', async (c) => {
  const id = idParam(c);
  const row = await c.env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(id).first<NoteRow>();
  assert(row, 404, 'not_found', 'Note not found.');
  return c.json(stored(row));
});

/**
 * Notes as stored (ciphertext if encrypted) for each device's copy; it asks only for ones whose version moved on.
 * Cut at PAGE_TEXT like the other pages: the device asks again for the ones left out.
 */
api.post('/notes/batch', async (c) => {
  const body = await readJson<{ ids?: unknown }>(c);
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter(isId))] : [];
  assert(ids.length > 0 && ids.length <= 90, 400, 'bad_request', 'Send between 1 and 90 note ids.');
  const page = await textPage<NoteRow>(c.env.DB, 'seq', `SELECT * FROM notes WHERE id IN (${ids.map(() => '?').join(',')})`, ids, ids.length);
  return c.json({
    notes: page.rows.map(stored),
  });
});

export const TOO_LARGE = 'Note is too large (limit is about 1.3 MB of text).';
export const BAD_CIPHER = 'This note isn’t encrypted the way Lumen expects, so it wasn’t saved.';

api.post('/notes', async (c) => {
  const body = await readJson<Record<string, unknown>>(c);
  const db = c.env.DB;
  const restore = body.restore === true;
  refusePlaintext(body.enc === true || body.enc === 1);
  // Its ciphertext is bound to its id, so the app chooses the id.
  assert(isId(body.id), 400, 'bad_id', 'An encrypted note needs its id.');
  const id = body.id;
  const content = typeof body.content === 'string' ? body.content : '';
  assert(content.length <= MAX_CONTENT_BYTES, 413, 'too_large', TOO_LARGE);
  const sealed = cleanSealed(body.sealed);
  assert(isCipher(content) && sealed && sealed.t && sealed.g && sealed.p, 400, 'bad_cipher', BAD_CIPHER);
  const gen = await currentGen(db);
  const folderId = isId(body.folder_id) ? body.folder_id : null;
  const now = Date.now();
  // Made offline: keep the device's date, if within the last month (so a wrong clock can't date it anywhere).
  const madeAt = typeof body.created_at === 'number' && body.created_at <= now && body.created_at >= now - 30 * 86_400_000 ? body.created_at : now;
  const createdAt = restore && typeof body.created_at === 'number' ? body.created_at : madeAt;
  const updatedAt = restore && typeof body.updated_at === 'number' ? body.updated_at : now;
  // Restored into the trash as of today: the backup's old trash date could get it purged that night.
  const deletedAt = restore && typeof body.deleted_at === 'number' ? now : null;

  // A folder deleted elsewhere files the note at the top level. Restore never trashes a live note (the backup's
  // old date would purge it and its history that night), but does bring one out of the trash.
  const sql = `INSERT INTO notes (id, folder_id, title, content, excerpt, info, tags, pinned, version, created_at, updated_at, deleted_at, enc, sealed, kgen)
     VALUES (?, (SELECT id FROM folders WHERE id = ?), ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
     ${
       restore
         ? `ON CONFLICT(id) DO UPDATE SET folder_id = excluded.folder_id, title = excluded.title, content = excluded.content,
            excerpt = excluded.excerpt, info = excluded.info, tags = excluded.tags, pinned = excluded.pinned, version = notes.version + 1,
            created_at = excluded.created_at, updated_at = excluded.updated_at,
            deleted_at = CASE WHEN excluded.deleted_at IS NULL THEN NULL ELSE notes.deleted_at END,
            enc = excluded.enc, sealed = excluded.sealed, kgen = excluded.kgen`
         : ''
     }
     RETURNING ${META_COLUMNS}`;
  // Restoring over an existing note keeps its current text in history, so an older backup can't silently undo newer work.
  const keepCurrent = restore
    ? [
        db
          .prepare(
            `INSERT INTO note_versions (note_id, title, content, created_at, enc, sealed, kgen)
             SELECT id, title, content, ?2, enc, json_object('t', json_extract(sealed, '$.t')), kgen
             FROM notes WHERE id = ?1 AND content != ?3 AND length(content) > 41`,
          )
          .bind(id, now, content),
        trimHistory(db, id),
      ]
    : [];
  try {
    const insert = db
      .prepare(sql)
      .bind(
        id,
        folderId,
        // Nothing readable outside `content` and `sealed`.
        '',
        content,
        '',
        '{}',
        '[]',
        body.pinned ? 1 : 0,
        createdAt,
        updatedAt,
        deletedAt,
        1,
        JSON.stringify(sealed),
        gen,
      );
    const results = await db.batch([...keepCurrent, insert]);
    const row = results[results.length - 1].results[0] as NoteRow | undefined;
    assert(row, 500, 'insert_failed');
    return c.json(toMeta(row), 201);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (/UNIQUE/i.test(String(err))) {
      // Reply with the stored note: the app's earlier try, landed unheard, which it carries on from.
      const there = await db.prepare('SELECT * FROM notes WHERE id = ?').bind(id).first<NoteRow>();
      return c.json({ error: 'exists', message: 'A note with this id already exists.', note: there ? stored(there) : null }, 409);
    }
    throw err;
  }
});

api.patch('/notes/:id', async (c) => {
  const id = idParam(c);
  const body = await readJson<Record<string, unknown>>(c);
  const db = c.env.DB;
  const row = await db
    .prepare(
      `SELECT n.*, (SELECT MAX(created_at) FROM note_versions v WHERE v.note_id = n.id) AS last_snapshot
       FROM notes n WHERE n.id = ?`,
    )
    .bind(id)
    .first<NoteRow & { last_snapshot: number | null }>();
  assert(row, 404, 'not_found', 'Note not found.');

  const enc = body.enc === true || body.enc === 1;
  // An unencrypted note (one put on the server some other way) can still be moved, pinned or trashed, never edited.
  if ('title' in body || 'content' in body || 'tags' in body || 'sealed' in body) refusePlaintext(enc && row.enc);

  const sets: string[] = [];
  const params: unknown[] = [];
  let textChanged = false;
  const rowSealed = parseSealed(row.sealed);
  if (row.enc) {
    // Body arrives as ciphertext; title, tags and preview are separate sealed fields, each changeable alone.
    const patch = 'sealed' in body ? cleanSealed(body.sealed) : {};
    assert(patch, 400, 'bad_cipher', BAD_CIPHER);
    const nextContent = 'content' in body ? body.content : row.content;
    assert(isCipher(nextContent), 400, 'bad_cipher', BAD_CIPHER);
    assert(nextContent.length <= MAX_CONTENT_BYTES, 413, 'too_large', TOO_LARGE);
    const contentChanged = nextContent !== row.content;
    const titleChanged = patch.t !== undefined && patch.t !== rowSealed.t;
    const tagsChanged = patch.g !== undefined && patch.g !== rowSealed.g;
    const sealedChanged = titleChanged || tagsChanged || (patch.p !== undefined && patch.p !== rowSealed.p);
    textChanged = contentChanged || titleChanged;
    if (contentChanged) {
      sets.push('content = ?');
      params.push(nextContent);
    }
    if (sealedChanged) {
      // Patch the stored value, not the copy above: tag saves don't move the version, so another device's may have landed.
      sets.push(`sealed = json_patch(CASE WHEN json_valid(sealed) THEN sealed ELSE '{}' END, ?)`);
      params.push(JSON.stringify(patch));
    }
  }

  const force = body.force === true;
  const baseVersion = typeof body.baseVersion === 'number' ? body.baseVersion : null;
  // Text sent from an older version is a conflict even when it changes nothing (a retry of a save that landed, say):
  // answered with the newer version, the device would take it as its base, keep its older text, and its next save
  // would overwrite the other device's.
  const sendsText = textChanged || 'title' in body || 'content' in body;
  if (sendsText && baseVersion !== null && baseVersion !== row.version && !force) {
    return conflict(c, row);
  }
  if ('folder_id' in body) {
    const folderId = body.folder_id === null ? null : body.folder_id;
    assert(folderId === null || isId(folderId), 400, 'bad_folder', 'Invalid folder.');
    if (folderId !== null && folderId !== row.folder_id) {
      // Another device may have deleted the folder since this one last loaded the list.
      const folder = await db.prepare('SELECT 1 AS ok FROM folders WHERE id = ?').bind(folderId).first();
      assert(folder, 409, 'folder_missing', 'That folder no longer exists. It may have been deleted on another device.');
    }
    // Re-checked in the UPDATE: a folder deleted in between leaves the note at the top level, not in a folder that's gone.
    sets.push(folderId === null ? 'folder_id = ?' : 'folder_id = (SELECT id FROM folders WHERE id = ?)');
    params.push(folderId);
  }
  if ('pinned' in body) {
    sets.push('pinned = ?');
    params.push(body.pinned ? 1 : 0);
  }
  if (!sets.length) return c.json(toMeta(row));

  const now = Date.now();
  if (textChanged) {
    sets.push('version = version + 1', 'updated_at = ?');
    params.push(now);
  }
  // Edits into a note trashed elsewhere restart its 30 days, or a long-trashed note would be purged that night, edits and all.
  if (textChanged && row.deleted_at) {
    sets.push('deleted_at = ?');
    params.push(now);
  }

  const statements: D1PreparedStatement[] = [];
  const snapshotDue =
    textChanged &&
    // Not of an empty note (checked again below on the stored text, which a forced save may not have seen).
    (force || row.content.length > 41) &&
    // A forced save ("Keep mine" in a conflict) replaces text this device never saw: keep it in history.
    // A save that replaces most of the note asks for one too (snapshot), at most once a minute: a run
    // of them (pasting over the note again and again) mustn't push the older history out.
    ((body.snapshot === true && (!row.last_snapshot || now - row.last_snapshot > SNAPSHOT_ASKED_MS)) ||
      force ||
      !row.last_snapshot ||
      now - row.last_snapshot > SNAPSHOT_INTERVAL_MS);
  if (snapshotDue) {
    statements.push(
      // Taken from the stored row inside the batch, not the copy read above: a save that loses a race
      // (the version moved on) keeps no snapshot, and a forced save keeps whatever it really replaces,
      // even text saved by another device a moment ago. The snapshot stays encrypted: its ciphertext
      // body and sealed title. Not of an empty note (an encrypted empty body is exactly 41 characters:
      // "e1:" and the IV and tag).
      db
        .prepare(
          `INSERT INTO note_versions (note_id, title, content, created_at, enc, sealed, kgen)
           SELECT id, title, content, ?2, enc, json_object('t', json_extract(sealed, '$.t')), kgen
           FROM notes WHERE id = ?1 AND length(content) > 41
           ${force ? '' : 'AND version = ?3'}`,
        )
        .bind(...(force ? [row.id, now] : [row.id, now, row.version])),
      trimHistory(db, row.id),
    );
  }
  // The version guard makes concurrent saves from two devices fail loudly instead of silently overwriting.
  const guard = textChanged && !force ? ' AND version = ?' : '';
  const guardParams = textChanged && !force ? [row.version] : [];
  statements.push(
    db
      .prepare(`UPDATE notes SET ${sets.join(', ')} WHERE id = ?${guard} RETURNING ${META_COLUMNS}`)
      .bind(...params, id, ...guardParams),
  );
  const results = await db.batch(statements);
  const updated = results[results.length - 1].results[0] as NoteRow | undefined;
  if (!updated) {
    const current = await db.prepare('SELECT * FROM notes WHERE id = ?').bind(id).first<NoteRow>();
    return conflict(c, current);
  }
  return c.json(toMeta(updated));
});

/** Stale base version: the note now, and server time so the device can age it without comparing clocks. */
function conflict(c: Ctx, row: NoteRow | null) {
  return c.json({ error: 'conflict', note: row ? stored(row) : null, now: Date.now() }, 409);
}

/** Keeps a device's set-aside edits (after a conflict) in history without changing the note; `at` is clamped to the last year. */
api.post('/notes/:id/versions', async (c) => {
  const id = idParam(c);
  const body = await readJson<Record<string, unknown>>(c);
  const db = c.env.DB;
  const row = await db.prepare('SELECT id, enc FROM notes WHERE id = ?').bind(id).first<{ id: string; enc: number }>();
  assert(row, 404, 'not_found', 'Note not found.');
  refusePlaintext((body.enc === true || body.enc === 1) && row.enc);
  const gen = await currentGen(db);
  const sealed = cleanSealed(body.sealed, ['t']);
  assert(sealed?.t && isCipher(body.content), 400, 'bad_cipher', BAD_CIPHER);
  assert(body.content.length <= MAX_CONTENT_BYTES, 413, 'too_large', TOO_LARGE);
  const now = Date.now();
  const at = typeof body.at === 'number' && Number.isFinite(body.at) ? Math.min(now, Math.max(now - 365 * 86_400_000, Math.round(body.at))) : now;
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO note_versions (note_id, title, content, created_at, enc, sealed, kgen)
         SELECT id, '', ?2, ?3, 1, ?4, ?5 FROM notes WHERE id = ?1 RETURNING id`,
      )
      .bind(id, body.content, at, JSON.stringify(sealed), gen),
    trimHistory(db, id),
  ]);
  const vid = (inserted.results[0] as { id: number } | undefined)?.id;
  assert(vid, 404, 'not_found', 'Note not found.');
  return c.json({ ok: true, id: vid }, 201);
});

api.post('/notes/:id/trash', async (c) => {
  const id = idParam(c);
  const row = await c.env.DB.prepare(`UPDATE notes SET deleted_at = ? WHERE id = ? RETURNING ${META_COLUMNS}`)
    .bind(Date.now(), id)
    .first<NoteRow>();
  assert(row, 404, 'not_found', 'Note not found.');
  return c.json(toMeta(row));
});

api.post('/notes/:id/restore', async (c) => {
  const id = idParam(c);
  const row = await c.env.DB.prepare(
    `UPDATE notes SET deleted_at = NULL,
       folder_id = CASE WHEN folder_id IS NULL OR EXISTS (SELECT 1 FROM folders f WHERE f.id = notes.folder_id)
                   THEN folder_id ELSE NULL END
     WHERE id = ? RETURNING ${META_COLUMNS}`,
  )
    .bind(id)
    .first<NoteRow>();
  assert(row, 404, 'not_found', 'Note not found.');
  return c.json(toMeta(row));
});

/**
 * Only a note in the trash: the device asking may not know yet that another one restored it. `?ifVersion=` deletes
 * only at that version instead: older app versions' empty-note clean-up can't delete text another device saved since.
 */
api.delete('/notes/:id', async (c) => {
  const id = idParam(c);
  const db = c.env.DB;
  const ifVersion = c.req.query('ifVersion');
  const expected = ifVersion === undefined ? null : Number(ifVersion);
  assert(expected === null || Number.isInteger(expected), 400, 'bad_version', 'Invalid version.');
  const [deleted] = await db.batch([
    db
      .prepare(`DELETE FROM notes WHERE id = ?1 AND CASE WHEN ?2 IS NULL THEN deleted_at IS NOT NULL ELSE version = ?2 END RETURNING id`)
      .bind(id, expected),
    db.prepare('DELETE FROM note_versions WHERE note_id = ?1 AND NOT EXISTS (SELECT 1 FROM notes WHERE id = ?1)').bind(id),
  ]);
  if (!deleted.results.length && expected === null) {
    const kept = await db.prepare('SELECT 1 FROM notes WHERE id = ?').bind(id).first();
    assert(!kept, 409, 'not_in_trash', 'That note isn’t in the trash any more, so it wasn’t deleted. It may have been restored on another device.');
  }
  return c.json({ ok: true, deleted: deleted.results.length > 0 });
});

api.post('/trash/empty', async (c) => {
  // Counted from RETURNING: D1's change count also includes what triggers change (the list token).
  const [, deleted] = await purgeTrash(c.env.DB);
  return c.json({ ok: true, deleted: deleted.results.length });
});

api.get('/notes/:id/versions', async (c) => {
  const id = idParam(c);
  const { results } = await c.env.DB.prepare(
    `SELECT id, title, enc, sealed, length(content) AS size, created_at FROM note_versions
     WHERE note_id = ? ORDER BY created_at DESC LIMIT 100`,
  )
    .bind(id)
    .all<{ id: number; title: string; enc: number; sealed: string; size: number; created_at: number }>();
  return c.json({ versions: results.map((v) => ({ ...v, enc: !!v.enc, sealed: parseSealed(v.sealed) })) });
});

/** Every version as stored, 25 at a time (they can be large), so /files/cleanup knows what old versions still link to. */
api.get('/versions/export', async (c) => {
  const after = Number(c.req.query('after') ?? 0) || 0;
  const page = await textPage<{ id: number; note_id: string; title: string; content: string; created_at: number; enc: number; sealed: string }>(
    c.env.DB,
    'id',
    'SELECT id, note_id, title, content, created_at, enc, sealed FROM note_versions WHERE id > ?',
    [after],
    25,
  );
  return c.json({ versions: page.rows.map((v) => ({ ...v, enc: !!v.enc, sealed: parseSealed(v.sealed) })), next: page.next });
});

api.get('/versions/:vid', async (c) => {
  const vid = Number(c.req.param('vid'));
  assert(Number.isInteger(vid) && vid > 0, 400, 'bad_id', 'Invalid version id.');
  const row = await c.env.DB.prepare('SELECT * FROM note_versions WHERE id = ?').bind(vid).first<{ enc: number; sealed: string }>();
  assert(row, 404, 'not_found', 'Version not found.');
  return c.json({ ...row, enc: !!row.enc, sealed: parseSealed(row.sealed) });
});

/** One-time upgrade of sealed previews (`p`) to ones that list links: only at the version read, and nothing else changes. */
api.post('/notes/previews', async (c) => {
  const db = c.env.DB;
  const body = await readJson<{ notes?: unknown }>(c);
  const items = Array.isArray(body.notes) ? body.notes : [];
  assert(items.length > 0 && items.length <= 100, 400, 'bad_request', 'Send between 1 and 100 notes.');
  const statements = items.map((raw) => {
    const item = objectItem(raw) as { id?: unknown; version?: unknown; p?: unknown };
    assert(isId(item.id) && Number.isInteger(item.version), 400, 'bad_request', 'Each note needs its id and version.');
    assert(isCipher(item.p, 200_000), 400, 'bad_cipher', BAD_CIPHER);
    return db
      .prepare(
        `UPDATE notes SET sealed = json_set(CASE WHEN json_valid(sealed) THEN sealed ELSE '{}' END, '$.p', ?)
         WHERE id = ? AND enc = 1 AND version = ? RETURNING id`,
      )
      .bind(item.p, item.id, item.version);
  });
  const results = await db.batch(statements);
  return c.json({ updated: results.flatMap((r) => (r.results as Array<{ id: string }>).map((row) => row.id)) });
});
