/**
 * Library-wide reads: the bootstrap every load starts with, the counts in Settings, the export a backup
 * is made from, the notes each device fetches for its own copy, and the backup reminder.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { call, cipher, del, get, newFolder, newNote, patch, post, resetLibrary, sealedFields, testId, turnOnEncryption } from './helpers';
import { bytes, put, replaceKey, saveDrawing, uploadSealed } from './api-helpers';

beforeEach(async () => {
  await resetLibrary();
  await turnOnEncryption();
});

const META_KEYS = ['created_at', 'deleted_at', 'enc', 'excerpt', 'folder_id', 'id', 'info', 'pinned', 'sealed', 'tags', 'title', 'updated_at', 'version'];

describe('the bootstrap', () => {
  it('says who is signed in and how files are stored, as /me does', async () => {
    const boot = (await get('/bootstrap')).body;
    expect(boot.me).toEqual({ email: null, verified: false, via: 'local', storage: 'kv', maxUploadBytes: 25 * 1024 * 1024 });
    expect((await get('/me')).body).toEqual(boot.me);
  });

  it('is tagged by what it holds, and asked only if changed, says when nothing has (304, no list)', async () => {
    await newNote();
    const first = await get('/bootstrap');
    const tag = first.headers.get('etag')!;
    expect(tag).toMatch(/^"[0-9a-f]{32}"$/);
    // Asked again with that tag, nothing changed: no list sent.
    const again = await get('/bootstrap', { headers: { 'if-none-match': tag } });
    expect(again.status).toBe(304);
    expect(again.body).toBe('');
    expect(again.headers.get('etag')).toBe(tag);
    expect(again.headers.get('cache-control')).toBe('private, no-store');
    // The same list asked for again without the tag: the same tag.
    expect((await get('/bootstrap')).headers.get('etag')).toBe(tag);
    // Sent back weak, as a browser does once Cloudflare's edge has compressed the reply: still a match.
    expect((await get('/bootstrap', { headers: { 'if-none-match': `W/${tag}` } })).status).toBe(304);
    expect((await get('/bootstrap', { headers: { 'if-none-match': `"other", ${tag}` } })).status).toBe(304);
    expect((await get('/bootstrap', { headers: { 'if-none-match': '"other"' } })).status).toBe(200);
  });

  it('sends the whole list again once anything in it changes: a note, a pin, a folder, the settings', async () => {
    const note = await newNote();
    let tag = (await get('/bootstrap')).headers.get('etag')!;
    let folderId = '';
    const changes: Array<() => Promise<unknown>> = [
      () => patch(`/notes/${note.id}`, { pinned: true }),
      () => patch(`/notes/${note.id}`, { enc: true, sealed: { t: cipher() }, baseVersion: 1 }),
      () => patch(`/notes/${note.id}`, { enc: true, content: cipher(), baseVersion: 2 }),
      () => patch(`/notes/${note.id}`, { enc: true, sealed: { g: cipher() } }),
      async () => (folderId = (await newFolder()).id),
      () => patch(`/folders/${folderId}`, { sealed: cipher() }),
      () => call('PUT', '/settings', { enc: true, data: cipher(40) }),
      () => post('/backups/made'),
      () => post(`/notes/${note.id}/trash`),
      () => del(`/notes/${note.id}`),
      () => del(`/folders/${folderId}`),
    ];
    for (const change of changes) {
      await change();
      const res = await get('/bootstrap', { headers: { 'if-none-match': tag } });
      expect(res.status).toBe(200);
      expect(res.headers.get('etag')).not.toBe(tag);
      tag = res.headers.get('etag')!;
    }
  });

  it('lists each folder with its encrypted name, and nothing readable', async () => {
    const parent = await newFolder({ sort: 3 });
    const child = await newFolder({ parent_id: parent.id });
    const folders = (await get('/bootstrap')).body.folders;
    expect(folders).toHaveLength(2);
    expect(folders.find((f: { id: string }) => f.id === parent.id)).toEqual({
      id: parent.id,
      parent_id: null,
      name: '',
      sort: 3,
      created_at: expect.any(Number),
      updated_at: expect.any(Number),
      enc: true,
      sealed: parent.sealed,
    });
    expect(folders.find((f: { id: string }) => f.id === child.id)).toMatchObject({ parent_id: parent.id, enc: true });
  });

  it('lists every note’s details and sealed fields, but not its text, nothing readable', async () => {
    const folder = await newFolder();
    const note = await newNote({ folder_id: folder.id, pinned: true });
    const boot = (await get('/bootstrap')).body;
    const listed = boot.notes.find((n: { id: string }) => n.id === note.id);
    expect(Object.keys(listed).sort()).toEqual(META_KEYS);
    expect(listed).toMatchObject({ title: '', excerpt: '', tags: [], info: {}, enc: true, pinned: true, folder_id: folder.id });
    expect(Object.keys(listed.sealed).sort()).toEqual(['g', 'p', 't']);
    expect(boot.folders.find((f: { id: string }) => f.id === folder.id)).toMatchObject({ name: '', enc: true, sealed: folder.sealed });
  });

  it('treats a last-backup time it can’t read as no backup at all', async () => {
    await env.DB.prepare("INSERT INTO kb_meta (key, value) VALUES ('last_backup', 'garbage')").run();
    expect((await get('/bootstrap')).body.lastBackup).toBeNull();
  });

  it('treats stored settings it can’t read as none, rather than failing to load', async () => {
    for (const value of ['not json', '{"at":"soon","data":"{}"}', '{"at":5}', '[]']) {
      await env.DB.prepare("INSERT INTO kb_meta (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(value)
        .run();
      const res = await get('/bootstrap');
      expect(res.status, value).toBe(200);
      expect(res.body.settings, value).toBeNull();
    }
  });
});

describe('counts for Settings', () => {
  it('counts active and trashed notes, their stored text, files and drawings', async () => {
    const [kept, binned] = [cipher(), cipher(10)];
    await newNote({ content: kept });
    const gone = await newNote({ content: binned });
    await post(`/notes/${gone.id}/trash`);
    expect((await uploadSealed(testId('f'), {}, bytes('twelve bytes'))).status).toBe(201);
    expect((await saveDrawing(testId('d'), 'rev0001', { enc: true, sealed: cipher(32), size: 30 })).status).toBe(200);
    const res = await get('/stats');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      notes: { active: 1, trashed: 1, chars: kept.length + binned.length },
      files: { count: 1, bytes: 12 },
      drawings: { count: 1, bytes: 30 },
      storage: 'kv',
    });
  });
});

describe('export, a page at a time', () => {
  it('sends notes exactly as stored, ciphertext only, those in the trash too', async () => {
    const folder = await newFolder();
    const content = cipher(90);
    const sealed = sealedFields();
    const note = await newNote({ content, sealed, folder_id: folder.id });
    await post(`/notes/${note.id}/trash`);
    const [exported] = (await get('/export/notes')).body.notes;
    expect(exported).toMatchObject({ id: note.id, enc: true, content, sealed, title: '', tags: [], excerpt: '', info: {}, folder_id: folder.id, deleted_at: expect.any(Number) });
  });

  it('walks every note once, in the order they were made, and says when it is done', async () => {
    const made: string[] = [];
    for (let i = 0; i < 5; i++) made.push((await newNote()).id);
    const seen: string[] = [];
    let after = 0;
    for (let page = 0; page < 10; page++) {
      const res = (await get(`/export/notes?after=${after}&limit=2`)).body;
      seen.push(...res.notes.map((n: { id: string }) => n.id));
      if (res.next === null) break;
      after = res.next;
    }
    expect(seen).toEqual(made);
    expect((await get(`/export/notes?after=${after + 1000}`)).body).toEqual({ notes: [], next: null });
  });

  it('keeps pages between 1 and 200 notes', async () => {
    const now = Date.now();
    const statements = Array.from({ length: 205 }, (_, i) =>
      env.DB.prepare('INSERT INTO notes (id, title, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind(`bulk${String(i).padStart(4, '0')}`, `B${i}`, 'x', now, now),
    );
    await env.DB.batch(statements);
    const big = (await get('/export/notes?limit=1000')).body;
    expect(big.notes).toHaveLength(200);
    expect(big.next).toEqual(expect.any(Number));
    expect((await get('/export/notes?limit=-3')).body.notes).toHaveLength(1);
    expect((await get('/export/notes?limit=abc')).body.notes).toHaveLength(100);
    expect((await get('/export/notes?after=abc&limit=1')).body.notes[0].id).toBe('bulk0000');
  });
});

describe('the notes a device fetches for its own copy', () => {
  it('sends notes in the trash with their trash date, and leaves out notes deleted for good', async () => {
    const binned = cipher();
    const trashed = await newNote({ content: binned });
    await post(`/notes/${trashed.id}/trash`);
    const gone = await newNote();
    await post(`/notes/${gone.id}/trash`);
    await del(`/notes/${gone.id}`);
    const { notes } = (await post('/notes/batch', { ids: [trashed.id, gone.id] })).body;
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ id: trashed.id, content: binned, deleted_at: expect.any(Number) });
  });

  it('sends notes as stored, even one put there unencrypted some other way (the app refuses to open it)', async () => {
    const plain = { id: testId() };
    await env.DB.prepare(`INSERT INTO notes (id, content, created_at, updated_at) VALUES (?, 'before', 0, 0)`).bind(plain.id).run();
    const content = cipher(70);
    const enc = await newNote({ content });
    const { notes } = (await post('/notes/batch', { ids: [plain.id, enc.id] })).body;
    const byId = new Map(notes.map((n: { id: string }) => [n.id, n]));
    expect(byId.get(enc.id)).toMatchObject({ enc: true, content, title: '' });
    expect(byId.get(plain.id)).toMatchObject({ enc: false, content: 'before' });
  });

  it('takes up to 90 distinct ids, ignoring malformed ones and repeats', async () => {
    const note = await newNote();
    const ninety = Array.from({ length: 89 }, (_, i) => `miss${String(i).padStart(6, '0')}`).concat(note.id);
    const ok = await post('/notes/batch', { ids: [...ninety, ...ninety, 'bad id', 42, null] });
    expect(ok.status).toBe(200);
    expect(ok.body.notes.map((n: { id: string }) => n.id)).toEqual([note.id]);
  });

  it('refuses a request without a list of ids', async () => {
    for (const body of [{}, { ids: 'abcdefgh' }, { ids: { 0: 'abcdefgh' } }, { ids: ['bad id', 7] }]) {
      const res = await post('/notes/batch', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error).toBe('bad_request');
    }
  });
});

describe('synced settings', () => {
  it('give every save a later time than the one before, even within the same millisecond', async () => {
    let last = 0;
    for (let i = 0; i < 5; i++) {
      const res = await put('/settings', { enc: true, data: cipher(40) });
      expect(res.body.ok).toBe(true);
      expect(res.body.at).toBeGreaterThan(last);
      last = res.body.at;
    }
  });

  it('take settings right up to the size limit, encrypted', async () => {
    expect((await put('/settings', { enc: true, data: `e1:${'A'.repeat(127_997)}`, kgen: 0 })).body.ok).toBe(true);
    expect((await put('/settings', { enc: true, data: `e1:${'A'.repeat(127_998)}` })).status).toBe(400);
  });

  it('are refused unencrypted, and saved encrypted with the key generation', async () => {
    const plain = await put('/settings', { enc: false, data: '{"theme":"dark"}' });
    expect([plain.status, plain.body.error]).toEqual([409, 'encryption_required']);
    await replaceKey();
    const data = cipher(40);
    const res = await put('/settings', { enc: true, data, kgen: 1 });
    expect(res.body.ok).toBe(true);
    expect((await get('/bootstrap')).body.settings).toEqual({ at: res.body.at, enc: true, data, kgen: 1 });
  });
});

describe('the backup reminder', () => {
  it('keeps the latest backup time', async () => {
    const first = (await post('/backups/made')).body.at;
    await new Promise((r) => setTimeout(r, 5));
    const second = await post('/backups/made');
    expect(second.body).toEqual({ ok: true, at: expect.any(Number) });
    expect(second.body.at).toBeGreaterThan(first);
    expect((await get('/bootstrap')).body.lastBackup).toBe(second.body.at);
  });
});
