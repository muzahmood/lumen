/** Folders: create, rename (encrypted names only), nest, move without cycles, and delete with everything inside. */
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { cipher, del, get, newFolder, newNote, patch, post, testId } from './helpers';

/** A new folder's body, as the app sends it: its id and encrypted name. */
const folderBody = (fields: Record<string, unknown> = {}) => ({ id: testId('f'), enc: true, sealed: cipher(), ...fields });

/** Walks parent links from `id`; true if they loop. */
async function hasCycle(id: string) {
  const seen = new Set<string>();
  let cur: string | null = id;
  while (cur) {
    if (seen.has(cur)) return true;
    seen.add(cur);
    const row: { parent_id: string | null } | null = await env.DB.prepare('SELECT parent_id FROM folders WHERE id = ?').bind(cur).first();
    cur = row?.parent_id ?? null;
  }
  return false;
}

describe('folders', () => {
  it('creates, renames and nests', async () => {
    const parent = await newFolder();
    expect(parent).toMatchObject({ name: '', enc: true });
    const child = await newFolder({ parent_id: parent.id });
    expect(child.parent_id).toBe(parent.id);
    const sealed = cipher();
    const renamed = await patch(`/folders/${child.id}`, { sealed });
    expect(renamed.body).toMatchObject({ name: '', sealed, enc: true });
    expect((await patch(`/folders/${child.id}`, { parent_id: null })).body.parent_id).toBeNull();
  });

  it('requires an encrypted name and a valid id, and refuses a readable one', async () => {
    expect((await post('/folders', folderBody({ sealed: 'Projects' }))).status).toBe(400);
    expect((await post('/folders', folderBody({ id: 'bad id' }))).status).toBe(400);
    expect((await post('/folders', folderBody({ id: undefined }))).status).toBe(400);
    for (const body of [{ name: 'Projects' }, folderBody({ enc: false, name: 'Projects' })]) {
      expect((await post('/folders', body)).body.error).toBe('encryption_required');
    }
    const f = await newFolder();
    expect((await patch(`/folders/${f.id}`, { name: 'Renamed' })).body.error).toBe('encryption_required');
    expect((await patch(`/folders/${f.id}`, { sealed: 'Renamed' })).status).toBe(400);
    expect((await patch(`/folders/${f.id}`, {})).status).toBe(400);
    expect((await patch('/folders/missingfolder', { sealed: cipher() })).status).toBe(404);
  });

  it('refuses to put a folder inside itself or its own subfolder', async () => {
    const a = await newFolder();
    const b = await newFolder({ parent_id: a.id });
    const c = await newFolder({ parent_id: b.id });
    expect((await patch(`/folders/${a.id}`, { parent_id: a.id })).status).toBe(400);
    expect((await patch(`/folders/${a.id}`, { parent_id: c.id })).status).toBe(400);
    expect(await hasCycle(a.id)).toBe(false);
  });

  it('never forms a loop when two devices move folders into each other at once', async () => {
    const a = await newFolder();
    const b = await newFolder();
    const [one, two] = await Promise.all([
      patch(`/folders/${a.id}`, { parent_id: b.id }),
      patch(`/folders/${b.id}`, { parent_id: a.id }),
    ]);
    expect([one.status, two.status].sort()).toEqual([200, 400]);
    expect(await hasCycle(a.id)).toBe(false);
  });

  it('refuses a parent that doesn’t exist (deleted on another device), as for a note’s folder', async () => {
    const gone = await newFolder();
    await del(`/folders/${gone.id}`);
    const created = await post('/folders', folderBody({ parent_id: gone.id }));
    expect([created.status, created.body.error]).toEqual([409, 'folder_missing']);
    const moving = await newFolder();
    const moved = await patch(`/folders/${moving.id}`, { parent_id: gone.id });
    expect([moved.status, moved.body.error]).toEqual([409, 'folder_missing']);
    expect((await get('/bootstrap')).body.folders.find((f: { id: string }) => f.id === moving.id).parent_id).toBeNull();
    // Nothing was made or moved under it.
    const under = await env.DB.prepare('SELECT COUNT(*) AS n FROM folders WHERE parent_id = ?').bind(gone.id).first<{ n: number }>();
    expect(under?.n).toBe(0);
    // A folder made with its own id as parent is still a loop, not a missing parent.
    const self = testId('f');
    expect((await post('/folders', folderBody({ id: self, parent_id: self }))).body.error).toBe('cycle');
    // An existing parent, or none, is fine.
    const parent = await newFolder();
    expect((await post('/folders', folderBody({ parent_id: parent.id }))).status).toBe(201);
    expect((await patch(`/folders/${moving.id}`, { parent_id: parent.id })).status).toBe(200);
    expect((await patch(`/folders/${moving.id}`, { parent_id: null })).status).toBe(200);
    expect((await patch('/folders/missingfolder', { parent_id: parent.id })).status).toBe(404);
  });

  it('never forms a loop through a create that reuses an existing id', async () => {
    const a = await newFolder();
    const b = await newFolder({ parent_id: a.id });
    const res = await post('/folders', folderBody({ id: a.id, parent_id: b.id }));
    expect(res.status).toBe(400);
    expect(await hasCycle(a.id)).toBe(false);
  });

  it('deletes a folder with its subfolders, sending their notes to the trash', async () => {
    const a = await newFolder();
    const b = await newFolder({ parent_id: a.id });
    const other = await newFolder();
    const inA = await newNote({ folder_id: a.id });
    const inB = await newNote({ folder_id: b.id });
    const outside = await newNote({ folder_id: other.id });
    const res = await del(`/folders/${a.id}`);
    expect(res.body).toEqual({ ok: true, trashed: 2 });
    for (const n of [inA, inB]) {
      const back = await get(`/notes/${n.id}`);
      expect(back.body.folder_id).toBeNull();
      expect(back.body.deleted_at).toEqual(expect.any(Number));
    }
    expect((await get(`/notes/${outside.id}`)).body.deleted_at).toBeNull();
    const folders = (await get('/bootstrap')).body.folders.map((f: { id: string }) => f.id);
    expect(folders).not.toContain(a.id);
    expect(folders).not.toContain(b.id);
    expect(folders).toContain(other.id);
  });

  it('keeps the first trash date of a note already in the trash when its folder goes', async () => {
    const a = await newFolder();
    const n = await newNote({ folder_id: a.id });
    const first = (await post(`/notes/${n.id}/trash`)).body.deleted_at;
    await del(`/folders/${a.id}`);
    expect((await get(`/notes/${n.id}`)).body.deleted_at).toBe(first);
  });

  it('can still delete folders that already loop (data from before the guard)', async () => {
    const x = testId('f');
    const y = testId('f');
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO folders (id, parent_id, name, sort, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)').bind(x, y, 'X', now, now),
      env.DB.prepare('INSERT INTO folders (id, parent_id, name, sort, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)').bind(y, x, 'Y', now, now),
    ]);
    const res = await del(`/folders/${x}`);
    expect(res.status).toBe(200);
    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM folders WHERE id IN (?, ?)').bind(x, y).first<{ n: number }>();
    expect(left?.n).toBe(0);
  });
});
