/**
 * End-to-end encryption, server side: the keyring, and refusing plaintext, always. The Worker never
 * decrypts; it checks shapes.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { cipher, del, get, keyringData, newFolder, patch, post, resetLibrary, sealedFields, testId, turnOnEncryption } from './helpers';
import { replaceKey } from './api-helpers';

beforeEach(resetLibrary);

describe('keyring', () => {
  it('starts empty, then stores one keyring, replaced only on top of the one read', async () => {
    expect((await get('/keyring')).body.keyring).toBeNull();
    expect((await post('/keyring', { data: { v: 1 } })).status).toBe(400);
    expect((await post('/keyring', { data: { ...keyringData(), pad: 'x'.repeat(20_000) } })).status).toBe(400);
    const first = await turnOnEncryption();
    const stale = await post('/keyring', { data: keyringData(), replaces: null });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('keyring_changed');
    const next = await post('/keyring', { data: keyringData(), replaces: first.id });
    expect(next.status).toBe(201);
    const rows = await env.DB.prepare('SELECT COUNT(*) AS n FROM keyring').first<{ n: number }>();
    expect(rows?.n).toBe(1);
    expect((await get('/keyring')).body.keyring.id).toBe(next.body.keyring.id);
  });
});

describe('the server stores only ciphertext', () => {
  it('refuses plaintext notes and folder names in every way they could arrive, with a keyring or none', async () => {
    const folder = await newFolder();
    // Put there some other way: it can be moved, pinned, trashed and deleted, never edited.
    await env.DB.prepare(`INSERT INTO notes (id, title, content, created_at, updated_at) VALUES ('plainnote1', 'Old', 'old', 0, 0)`).run();
    const attempts = () => [
      post('/notes', { title: 'x', content: 'plain' }),
      post('/notes', { id: testId(), title: 'x', content: 'plain', restore: true }),
      post('/notes', { id: testId(), enc: 'true', content: cipher(), sealed: sealedFields() }),
      patch('/notes/plainnote1', { content: 'still plain' }),
      patch('/notes/plainnote1', { enc: true, content: cipher(), sealed: sealedFields() }),
      post('/folders', { name: 'Plain' }),
      patch(`/folders/${folder.id}`, { name: 'Plain' }),
    ];
    for (const r of await Promise.all(attempts())) expect([r.status, r.body.error]).toEqual([409, 'encryption_required']);
    await turnOnEncryption();
    for (const r of await Promise.all(attempts())) expect([r.status, r.body.error]).toEqual([409, 'encryption_required']);
    expect(await env.DB.prepare(`SELECT content, version FROM notes WHERE id = 'plainnote1'`).first()).toEqual({ content: 'old', version: 1 });
    expect((await patch('/notes/plainnote1', { pinned: true, folder_id: folder.id })).body).toMatchObject({ pinned: true, folder_id: folder.id });
    expect((await post('/notes/plainnote1/trash')).body.deleted_at).toEqual(expect.any(Number));
    expect((await del('/notes/plainnote1')).body).toEqual({ ok: true, deleted: true });
  });

  it('accepts only well-formed ciphertext, under an id the app chose', async () => {
    await turnOnEncryption();
    const bad = [
      { enc: true, content: cipher(), sealed: sealedFields() },
      { id: testId(), enc: true, content: 'plain words', sealed: sealedFields() },
      { id: testId(), enc: true, content: cipher(), sealed: { ...sealedFields(), t: 'plain title' } },
      { id: testId(), enc: true, content: cipher(), sealed: { t: cipher() } },
      { id: testId(), enc: true, content: cipher(), sealed: { ...sealedFields(), extra: cipher() } },
    ];
    for (const body of bad) expect((await post('/notes', body)).status).toBe(400);
    const id = testId();
    const ok = await post('/notes', { id, enc: true, title: 'leak?', tags: ['leak'], content: cipher(), sealed: sealedFields() });
    expect(ok.status).toBe(201);
    const row = await env.DB.prepare('SELECT title, tags, excerpt, info FROM notes WHERE id = ?').bind(id).first();
    expect(row).toEqual({ title: '', tags: '[]', excerpt: '', info: '{}' });
  });

  it('saves encrypted notes with conflict detection and keeps their history encrypted', async () => {
    await turnOnEncryption();
    const id = testId();
    const sealed = sealedFields();
    await post('/notes', { id, enc: true, content: cipher(), sealed });
    const saved = await patch(`/notes/${id}`, { enc: true, content: cipher(), baseVersion: 1, snapshot: true });
    expect(saved.status).toBe(200);
    expect(saved.body.version).toBe(2);
    const stale = await patch(`/notes/${id}`, { enc: true, content: cipher(), baseVersion: 1 });
    expect(stale.status).toBe(409);
    expect((await patch(`/notes/${id}`, { content: 'plain', baseVersion: 2 })).status).toBe(409);
    expect((await patch(`/notes/${id}`, { enc: true, content: 'plain', baseVersion: 2 })).status).toBe(400);
    // A tags-only change (sealed g) doesn't conflict or bump the version.
    const tags = await patch(`/notes/${id}`, { enc: true, sealed: { g: cipher() }, baseVersion: 0 });
    expect(tags.body.version).toBe(2);
    const v = await env.DB.prepare('SELECT enc, title, sealed FROM note_versions WHERE note_id = ?').bind(id).first<{ enc: number; title: string; sealed: string }>();
    expect(v).toMatchObject({ enc: 1, title: '' });
    expect(JSON.parse(v!.sealed)).toEqual({ t: sealed.t });
  });

  it('replaces an encrypted note’s preview alone, only at the version the app read', async () => {
    await turnOnEncryption();
    const id = testId();
    const sealed = sealedFields();
    const made = (await post('/notes', { id, enc: true, content: cipher(), sealed })).body;
    const newP = cipher(40);
    const res = await post('/notes/previews', { notes: [{ id, version: made.version, p: newP }, { id: testId(), version: 1, p: cipher() }] });
    expect(res.body.updated).toEqual([id]);
    const row = await env.DB.prepare('SELECT sealed, version, updated_at FROM notes WHERE id = ?').bind(id).first<{ sealed: string; version: number; updated_at: number }>();
    expect(JSON.parse(row!.sealed)).toEqual({ ...sealed, p: newP });
    expect([row!.version, row!.updated_at]).toEqual([made.version, made.updated_at]);
    // Edited since: left alone.
    await patch(`/notes/${id}`, { enc: true, content: cipher(), baseVersion: made.version });
    expect((await post('/notes/previews', { notes: [{ id, version: made.version, p: cipher() }] })).body.updated).toEqual([]);
    // Plaintext and malformed input are refused.
    expect((await post('/notes/previews', { notes: [{ id, version: 2, p: 'plain preview' }] })).status).toBe(400);
    expect((await post('/notes/previews', { notes: [] })).status).toBe(400);
  });

  it('keeps a device’s older edits of an encrypted note in its history only encrypted', async () => {
    await turnOnEncryption();
    const id = testId();
    await post('/notes', { id, enc: true, content: cipher(), sealed: sealedFields() });
    const t = cipher(16);
    const content = cipher();
    const refusals = [
      await post(`/notes/${id}/versions`, { title: 'plain title', content: 'plain text' }),
      await post(`/notes/${id}/versions`, { enc: true, content: 'plain text', sealed: { t } }),
      await post(`/notes/${id}/versions`, { enc: true, content, sealed: { t: 'plain title' } }),
      await post(`/notes/${id}/versions`, { enc: true, content, sealed: { t, g: cipher() } }),
    ];
    expect(refusals.map((r) => [r.status, r.body.error])).toEqual([
      [409, 'encryption_required'],
      [400, 'bad_cipher'],
      [400, 'bad_cipher'],
      [400, 'bad_cipher'],
    ]);
    const ok = await post(`/notes/${id}/versions`, { enc: true, content, sealed: { t } });
    expect(ok.status).toBe(201);
    const v = await env.DB.prepare('SELECT enc, title, content, sealed FROM note_versions WHERE id = ?').bind(ok.body.id).first<{ enc: number; title: string; content: string; sealed: string }>();
    expect(v).toMatchObject({ enc: 1, title: '', content });
    expect(JSON.parse(v!.sealed)).toEqual({ t });
    // A plaintext note (put there some other way) takes no version, readable or not.
    await env.DB.prepare(`INSERT INTO notes (id, title, content, version, created_at, updated_at) VALUES ('plainleft1', 'Old', 'old', 1, 0, 0)`).run();
    expect((await post('/notes/plainleft1/versions', { title: 'x', content: 'plain' })).body.error).toBe('encryption_required');
    expect((await post('/notes/plainleft1/versions', { enc: true, content, sealed: { t } })).body.error).toBe('encryption_required');
  });
});

describe('a key replaced long ago', () => {
  it('leaves a snapshot under the key generation its text was written with', async () => {
    await turnOnEncryption();
    const id = testId();
    await post('/notes', { id, enc: true, content: cipher(), sealed: sealedFields() });
    await replaceKey();
    await patch(`/notes/${id}`, { enc: true, content: cipher(), snapshot: true });
    const v = await env.DB.prepare('SELECT kgen FROM note_versions WHERE note_id = ?').bind(id).first<{ kgen: number }>();
    expect(v?.kgen).toBe(0);
  });
});
