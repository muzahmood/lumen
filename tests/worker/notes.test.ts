/** Notes (encrypted, as the app sends them): creating, reading, saving with conflict detection, history snapshots, trash, limits, export. */
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { cipher, del, get, newFolder, newNote, patch, post, save, sealedFields, testId } from './helpers';

const BIG = 1_800_000;
/** Ciphertext of a given length, as the size limits count it. */
const sized = (length: number) => `e1:${'A'.repeat(length - 3)}`;
/** A new note's body, as the app sends it. */
const noteBody = (fields: Record<string, unknown> = {}) => ({ id: testId(), enc: true, content: cipher(), sealed: sealedFields(), ...fields });
/** The text of each of a note's saved versions, newest first. */
const versionTexts = async (id: string) =>
  Promise.all(((await get(`/notes/${id}/versions`)).body.versions as Array<{ id: number }>).map(async (v) => (await get(`/versions/${v.id}`)).body.content as string));

describe('creating and reading notes', () => {
  it('uses an id the app chose, and refuses a duplicate', async () => {
    const id = testId();
    const first = cipher();
    expect((await post('/notes', noteBody({ id, content: first }))).status).toBe(201);
    const again = await post('/notes', noteBody({ id }));
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('exists');
    expect((await get(`/notes/${id}`)).body.content).toBe(first);
  });

  it('files a note under no folder when its folder is gone', async () => {
    const note = await newNote({ folder_id: 'missingfolder' });
    expect(note.folder_id).toBeNull();
    const folder = await newFolder();
    expect((await newNote({ folder_id: folder.id })).folder_id).toBe(folder.id);
  });

  it('validates ids in paths', async () => {
    expect((await get('/notes/abc')).status).toBe(400);
    expect((await get('/notes/has%20space')).status).toBe(400);
    expect((await get('/notes/doesnotexist1')).status).toBe(404);
    expect((await post('/notes', noteBody({ id: '../../etc' }))).status).toBe(400);
  });

  it('refuses notes over the size limit', async () => {
    expect((await post('/notes', noteBody({ content: sized(BIG + 1) }))).status).toBe(413);
    expect((await post('/notes', noteBody({ content: sized(BIG) }))).status).toBe(201);
  });
});

describe('saving', () => {
  it('bumps the version and updated time when the text changes', async () => {
    const note = await newNote();
    const res = await save(note.id, cipher(), { baseVersion: 1 });
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(2);
    expect(res.body.updated_at).toBeGreaterThanOrEqual(note.updated_at);
  });

  it('treats tag, pin and folder changes as not changing the text', async () => {
    const note = await newNote();
    const folder = await newFolder();
    const g = cipher();
    const tags = await patch(`/notes/${note.id}`, { enc: true, sealed: { g } });
    expect(tags.body.version).toBe(1);
    expect(tags.body.sealed.g).toBe(g);
    const pinned = await patch(`/notes/${note.id}`, { pinned: true, folder_id: folder.id });
    expect(pinned.body).toMatchObject({ version: 1, pinned: true, folder_id: folder.id, updated_at: tags.body.updated_at });
    // With a stale base version, a change that isn't to the text still applies.
    expect((await patch(`/notes/${note.id}`, { pinned: false, baseVersion: 0 })).status).toBe(200);
  });

  it('answers a save based on an old version with a conflict and the current note', async () => {
    const note = await newNote();
    const [a, b] = [cipher(), cipher()];
    await save(note.id, a, { baseVersion: 1 });
    const stale = await save(note.id, b, { baseVersion: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('conflict');
    expect(stale.body.note).toMatchObject({ content: a, version: 2 });
    const forced = await save(note.id, b, { baseVersion: 1, force: true });
    expect(forced.status).toBe(200);
    expect(forced.body.version).toBe(3);
  });

  it('keeps the text a forced save ("Keep mine") replaces in history, however recent the last snapshot', async () => {
    const note = await newNote();
    const again = cipher();
    await save(note.id, cipher(), { baseVersion: 1 });
    await save(note.id, again, { baseVersion: 2 });
    await save(note.id, cipher(), { baseVersion: 1, force: true });
    expect(await versionTexts(note.id)).toContain(again);
  });

  it('answers a conflict with the note as it is now, and its own clock', async () => {
    const note = await newNote();
    const computer = cipher();
    await save(note.id, computer, { baseVersion: 1 });
    const before = Date.now();
    const stale = await save(note.id, cipher(), { baseVersion: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.now).toBeGreaterThanOrEqual(before);
    expect(stale.body.note).toMatchObject({ content: computer, version: 2 });
  });

  it('leaves “Last edited” where the text left it when only the tags change, so a later text edit elsewhere still counts as later', async () => {
    const note = await newNote();
    const edited = (await save(note.id, cipher(), { baseVersion: 1 })).body.updated_at;
    await new Promise((r) => setTimeout(r, 5));
    const g = cipher();
    const tagged = await patch(`/notes/${note.id}`, { enc: true, sealed: { g } });
    expect(tagged.body).toMatchObject({ version: 2, updated_at: edited });
    expect(tagged.body.sealed.g).toBe(g);
    // A conflict says when the text was last changed, not the tags.
    expect((await save(note.id, cipher(), { baseVersion: 1 })).body.note.updated_at).toBe(edited);
  });

  it('lets exactly one of two simultaneous saves through', async () => {
    const note = await newNote();
    const results = await Promise.all([cipher(), cipher(), cipher()].map((content) => save(note.id, content, { baseVersion: 1 })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect((await get(`/notes/${note.id}`)).body.version).toBe(2);
  });

  it('returns the note unchanged when nothing changed', async () => {
    const content = cipher();
    const sealed = sealedFields();
    const note = await newNote({ content, sealed });
    const res = await save(note.id, content, { sealed: { t: sealed.t } });
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(1);
  });

  it('refuses moving a note into a folder deleted elsewhere', async () => {
    const note = await newNote();
    const res = await patch(`/notes/${note.id}`, { folder_id: 'gonefolder1' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('folder_missing');
    expect((await patch(`/notes/${note.id}`, { folder_id: 'bad id!' })).status).toBe(400);
    expect((await patch(`/notes/${note.id}`, { folder_id: null })).status).toBe(200);
  });

  it('refuses an oversized save', async () => {
    const note = await newNote();
    expect((await save(note.id, sized(BIG + 1))).status).toBe(413);
  });

  it('404s for a note deleted elsewhere', async () => {
    expect((await save('neverexisted', cipher())).status).toBe(404);
  });
});

/** A note's snapshots, two minutes older: as if the saves that made them were that long ago. */
const ageHistory = (noteId: string) => env.DB.prepare('UPDATE note_versions SET created_at = created_at - 120000 WHERE note_id = ?').bind(noteId).run();

describe('version history', () => {
  it('snapshots the previous text at most every 10 minutes, or when asked (at most once a minute)', async () => {
    const v = Array.from({ length: 6 }, () => cipher());
    const note = await newNote({ content: v[1] });
    await save(note.id, v[2]);
    await save(note.id, v[3]);
    expect((await get(`/notes/${note.id}/versions`)).body.versions).toHaveLength(1);
    // Asked for within a minute of the last one: not yet (a run of such saves mustn't push out older history).
    await save(note.id, v[4], { snapshot: true });
    expect((await get(`/notes/${note.id}/versions`)).body.versions).toHaveLength(1);
    await ageHistory(note.id);
    await save(note.id, v[5], { snapshot: true });
    expect(await versionTexts(note.id)).toEqual([v[4], v[1]]);
  });

  it('never snapshots an empty note (its ciphertext is 41 characters)', async () => {
    const note = await newNote({ content: cipher(0) });
    await save(note.id, cipher());
    expect((await get(`/notes/${note.id}/versions`)).body.versions).toHaveLength(0);
  });

  it('keeps the newest 50 snapshots per note', async () => {
    const v = Array.from({ length: 56 }, () => cipher());
    const note = await newNote({ content: v[0] });
    for (let i = 1; i <= 55; i++) {
      await ageHistory(note.id);
      await save(note.id, v[i], { snapshot: true });
    }
    const versions = (await get(`/notes/${note.id}/versions`)).body.versions;
    expect(versions).toHaveLength(50);
    const oldest = await get(`/versions/${versions[versions.length - 1].id}`);
    expect(oldest.body.content).toBe(v[5]);
  });

  it('validates version ids', async () => {
    expect((await get('/versions/abc')).status).toBe(400);
    expect((await get('/versions/0')).status).toBe(400);
    expect((await get('/versions/999999')).status).toBe(404);
  });
});

describe('keeping a device’s older edits in history', () => {
  it('adds them as a version, at the time they were made, without changing the note', async () => {
    const [current, older, t] = [cipher(), cipher(), cipher()];
    const note = await newNote({ content: current });
    const made = Date.now() - 3_600_000;
    const res = await post(`/notes/${note.id}/versions`, { enc: true, content: older, sealed: { t }, at: made });
    expect(res.status).toBe(201);
    const versions = (await get(`/notes/${note.id}/versions`)).body.versions;
    expect(versions).toEqual([expect.objectContaining({ id: res.body.id, title: '', sealed: { t }, created_at: made })]);
    expect((await get(`/versions/${res.body.id}`)).body).toMatchObject({ note_id: note.id, content: older });
    expect((await get(`/notes/${note.id}`)).body).toMatchObject({ content: current, version: 1 });
  });

  it('dates them no later than now, and no earlier than a year ago', async () => {
    const note = await newNote();
    const future = await post(`/notes/${note.id}/versions`, { enc: true, content: cipher(), sealed: { t: cipher() }, at: Date.now() + 86_400_000 });
    const ancient = await post(`/notes/${note.id}/versions`, { enc: true, content: cipher(), sealed: { t: cipher() }, at: 0 });
    const byId = new Map(((await get(`/notes/${note.id}/versions`)).body.versions as Array<{ id: number; created_at: number }>).map((v) => [v.id, v.created_at]));
    expect(byId.get(future.body.id)).toBeLessThanOrEqual(Date.now());
    expect(byId.get(ancient.body.id)).toBeGreaterThan(Date.now() - 366 * 86_400_000);
  });

  it('keeps the newest 50 versions, refuses one too large, and 404s for a note that’s gone', async () => {
    const note = await newNote();
    const kept = (content: string) => ({ enc: true, content, sealed: { t: cipher() } });
    for (let i = 0; i < 52; i++) await post(`/notes/${note.id}/versions`, kept(cipher()));
    const versions = (await get(`/notes/${note.id}/versions`)).body.versions;
    expect(versions).toHaveLength(50);
    expect((await post(`/notes/${note.id}/versions`, kept(sized(BIG + 1)))).status).toBe(413);
    expect((await post(`/notes/${testId()}/versions`, kept(cipher()))).status).toBe(404);
  });
});

describe('trash', () => {
  it('trashes and restores, and a restored note whose folder is gone goes to no folder', async () => {
    const folder = await newFolder();
    const note = await newNote({ folder_id: folder.id });
    const trashed = await post(`/notes/${note.id}/trash`);
    expect(trashed.body.deleted_at).toEqual(expect.any(Number));
    await del(`/folders/${folder.id}`);
    const restored = await post(`/notes/${note.id}/restore`);
    expect(restored.body).toMatchObject({ deleted_at: null, folder_id: null });
  });

  it('deletes forever, with history', async () => {
    const note = await newNote();
    await save(note.id, cipher());
    await post(`/notes/${note.id}/trash`);
    expect((await del(`/notes/${note.id}`)).status).toBe(200);
    expect((await get(`/notes/${note.id}`)).status).toBe(404);
    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM note_versions WHERE note_id = ?').bind(note.id).first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it('won’t delete forever a note another device has restored', async () => {
    const note = await newNote();
    await save(note.id, cipher());
    await post(`/notes/${note.id}/trash`);
    await post(`/notes/${note.id}/restore`);
    expect(await del(`/notes/${note.id}`)).toMatchObject({ status: 409, body: { error: 'not_in_trash' } });
    expect((await get(`/notes/${note.id}`)).body.deleted_at).toBeNull();
    expect((await get(`/notes/${note.id}/versions`)).body.versions).toHaveLength(1);
  });

  it('deletes an empty note only if no other device has saved into it since', async () => {
    const note = await newNote({ content: cipher(0) });
    const typed = cipher();
    await save(note.id, typed);
    const stale = await del(`/notes/${note.id}?ifVersion=1`);
    expect(stale.body).toEqual({ ok: true, deleted: false });
    expect((await get(`/notes/${note.id}`)).body.content).toBe(typed);
    const fresh = await newNote({ content: cipher(0) });
    expect((await del(`/notes/${fresh.id}?ifVersion=1`)).body).toEqual({ ok: true, deleted: true });
    expect((await get(`/notes/${fresh.id}`)).status).toBe(404);
    expect((await del(`/notes/${fresh.id}?ifVersion=abc`)).status).toBe(400);
  });

  it('keeps a note’s history when a conditional delete is refused', async () => {
    const note = await newNote();
    await save(note.id, cipher());
    await del(`/notes/${note.id}?ifVersion=1`);
    expect((await get(`/notes/${note.id}/versions`)).body.versions).toHaveLength(1);
  });

  it('empties only the trash', async () => {
    const keep = await newNote();
    const gone = await newNote();
    await post(`/notes/${gone.id}/trash`);
    const res = await post('/trash/empty');
    expect(res.body.deleted).toBe(1);
    expect((await get(`/notes/${keep.id}`)).status).toBe(200);
    expect((await get(`/notes/${gone.id}`)).status).toBe(404);
  });
});

describe('restoring from a backup', () => {
  it('keeps the original dates and replaces a note with the same id', async () => {
    const id = testId();
    const first = await post('/notes', noteBody({ id, restore: true, created_at: 1000, updated_at: 2000 }));
    expect(first.body).toMatchObject({ created_at: 1000, updated_at: 2000 });
    const sealed = sealedFields();
    const again = await post('/notes', noteBody({ id, sealed, restore: true, created_at: 1000, updated_at: 3000 }));
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ sealed, updated_at: 3000, deleted_at: null, version: 2 });
  });

  it('never moves a note that’s out of the trash now into it (with the old date, tonight’s clean-up would delete it)', async () => {
    const note = await newNote();
    const restored = await post('/notes', noteBody({ id: note.id, restore: true, created_at: 1, updated_at: 2, deleted_at: 3 }));
    expect(restored.body.deleted_at).toBeNull();
    // A note already in the trash stays there, with its own date.
    await post(`/notes/${note.id}/trash`);
    const trashedAt = (await get(`/notes/${note.id}`)).body.deleted_at;
    await post('/notes', noteBody({ id: note.id, restore: true, created_at: 1, updated_at: 2, deleted_at: 3 }));
    expect((await get(`/notes/${note.id}`)).body.deleted_at).toBe(trashedAt);
    // And one the backup has out of the trash comes out of it.
    await post('/notes', noteBody({ id: note.id, restore: true, created_at: 1, updated_at: 2 }));
    expect((await get(`/notes/${note.id}`)).body.deleted_at).toBeNull();
  });

  it('puts a note that’s gone back into the trash from today, not from when it was first trashed', async () => {
    const before = Date.now();
    const restored = await post('/notes', noteBody({ restore: true, created_at: 1, updated_at: 2, deleted_at: 3 }));
    expect(restored.body.deleted_at).toBeGreaterThanOrEqual(before);
  });

  it('keeps the newer text in history when an older backup is restored over it', async () => {
    const [after, backup] = [cipher(), cipher()];
    const { id } = await newNote({ content: after });
    await post('/notes', noteBody({ id, content: backup, restore: true, created_at: 1, updated_at: 2 }));
    expect(await versionTexts(id)).toEqual([after]);
    // Restoring the same text again adds nothing.
    await post('/notes', noteBody({ id, content: backup, restore: true, created_at: 1, updated_at: 2 }));
    expect((await get(`/notes/${id}/versions`)).body.versions).toHaveLength(1);
  });

  it('keeps the date a note was made on a device offline (within the last month), and no other', async () => {
    const hourAgo = Date.now() - 3_600_000;
    expect((await post('/notes', noteBody({ created_at: hourAgo }))).body.created_at).toBe(hourAgo);
    const future = Date.now() + 86_400_000;
    expect((await post('/notes', noteBody({ created_at: future }))).body.created_at).toBeLessThan(future);
  });

  it('a note made under an id that’s taken: refused, with the note there', async () => {
    const { id } = await newNote();
    const edited = cipher();
    await save(id, edited, { baseVersion: 1 });
    const again = await post('/notes', noteBody({ id }));
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: 'exists' });
    expect(again.body.note).toMatchObject({ id, content: edited, version: 2 });
    // The second try changed nothing.
    expect((await get(`/notes/${id}`)).body).toMatchObject({ content: edited, version: 2 });
  });

  it('starts a note’s 30 days in the trash again when edits are saved into it, so they aren’t deleted that night', async () => {
    const note = await newNote();
    await post(`/notes/${note.id}/trash`);
    await env.DB.prepare('UPDATE notes SET deleted_at = ? WHERE id = ?').bind(Date.now() - 29 * 86_400_000, note.id).run();
    const before = Date.now();
    const saved = await save(note.id, cipher(), { baseVersion: 1 });
    expect(saved.body.deleted_at).toBeGreaterThanOrEqual(before);
    // A pin or move changes nothing of its date.
    const pinned = await patch(`/notes/${note.id}`, { pinned: true });
    expect(pinned.body.deleted_at).toBe(saved.body.deleted_at);
  });

  it('ignores backup dates outside a restore', async () => {
    const note = await newNote({ created_at: 5, updated_at: 5, deleted_at: 5 });
    expect(note.created_at).toBeGreaterThan(5);
    expect(note.deleted_at).toBeNull();
  });
});

describe('library-wide reads', () => {
  it('bootstraps folders in their order and every note (trashed too), without their text', async () => {
    await newFolder({ sort: 2 });
    await newFolder({ sort: 1 });
    const trashed = await newNote();
    await post(`/notes/${trashed.id}/trash`);
    const res = await get('/bootstrap');
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('encryption');
    expect(res.body.notes.some((n: { id: string; deleted_at: number | null }) => n.id === trashed.id && n.deleted_at)).toBe(true);
    expect(res.body.notes[0]).not.toHaveProperty('content');
    const sorts = res.body.folders.map((f: { sort: number }) => f.sort);
    expect(sorts).toEqual([...sorts].sort((x, y) => x - y));
  });

  it('remembers when a backup was last made, for every device', async () => {
    expect((await get('/bootstrap')).body.lastBackup).toBeNull();
    const before = Date.now();
    const made = await post('/backups/made');
    expect(made.status).toBe(200);
    expect(made.body.at).toBeGreaterThanOrEqual(before);
    expect((await get('/bootstrap')).body.lastBackup).toBe(made.body.at);
    expect((await post('/backups/made', {}, { noClientHeader: true })).status).toBe(403);
  });

  it('reads the note list from its index, never from the note bodies', async () => {
    await get('/bootstrap');
    const { META_COLUMNS } = await import('../../worker/util');
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN SELECT ${META_COLUMNS} FROM notes`).all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join(' | ')).toMatch(/COVERING INDEX notes_list_idx/);
  });

  it('counts notes, files and drawings', async () => {
    await newNote();
    const res = await get('/stats');
    expect(res.body.notes.active).toBeGreaterThanOrEqual(1);
    expect(res.body.storage).toBe('kv');
  });

  it('exports every note a page at a time', async () => {
    for (let i = 0; i < 5; i++) await newNote();
    const seen = new Set<string>();
    let after = 0;
    for (let page = 0; page < 50; page++) {
      const res = await get(`/export/notes?after=${after}&limit=2`);
      for (const n of res.body.notes) {
        expect(n).toHaveProperty('content');
        seen.add(n.id);
      }
      if (res.body.next === null) break;
      after = res.body.next;
    }
    const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM notes').first<{ n: number }>();
    expect(seen.size).toBe(total?.n);
  });

  it('sends the notes asked for, with their text, for the copy each device keeps', async () => {
    const [alpha, beta] = [cipher(), cipher()];
    const a = await newNote({ content: alpha });
    const b = await newNote({ content: beta });
    const res = await post('/notes/batch', { ids: [a.id, b.id, a.id, 'nope!', 'missing123'] });
    expect(res.status).toBe(200);
    const byId = new Map(res.body.notes.map((n: { id: string }) => [n.id, n]));
    expect(byId.size).toBe(2);
    expect(byId.get(a.id)).toMatchObject({ content: alpha, version: 1, enc: true });
    expect(byId.get(b.id)).toMatchObject({ content: beta });
  });

  it('stops a batch of large notes at about 8 MB of text (always one note), and the rest come with the next', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const id = testId();
      ids.push(id);
      await env.DB.prepare('INSERT INTO notes (id, title, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .bind(id, `Big ${i}`, `${i}`.padEnd(1_700_000, 'x'), Date.now(), Date.now())
        .run();
    }
    const first = (await post('/notes/batch', { ids })).body.notes as Array<{ id: string; content: string }>;
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThan(6);
    expect(first.reduce((n, x) => n + x.content.length, 0)).toBeLessThan(10_000_000);
    const rest = ids.filter((id) => !first.some((n) => n.id === id));
    expect((await post('/notes/batch', { ids: rest })).body.notes.map((n: { id: string }) => n.id).sort()).toEqual([...rest].sort());
    // One note larger than the cap on its own still comes.
    expect((await post('/notes/batch', { ids: [ids[0]] })).body.notes).toHaveLength(1);
  });

  it('asks for between 1 and 90 ids', async () => {
    expect((await post('/notes/batch', { ids: [] })).status).toBe(400);
    const many = Array.from({ length: 91 }, (_, i) => `id${String(i).padStart(6, '0')}`);
    expect((await post('/notes/batch', { ids: many })).status).toBe(400);
    expect((await post('/notes/batch', { ids: [] }, { noClientHeader: true })).status).toBe(403);
  });
});
