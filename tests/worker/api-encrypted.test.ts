/**
 * An encrypted library, server side: nothing readable is stored by any write, and every write of
 * ciphertext is stored under the keyring's key generation.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  call,
  cipher,
  get,
  keyringData,
  newFolder,
  newNote,
  patch,
  post,
  resetLibrary,
  sealedFields,
  testId,
  turnOnEncryption,
} from './helpers';
import { bytes, count, put, replaceKey, row, saveDrawing, uploadPlain, uploadSealed, whereStored } from './api-helpers';

beforeEach(resetLibrary);

/** Everything D1 holds for the library, to compare before and after a refused request. */
async function dump() {
  const parts: string[] = [];
  for (const table of ['notes', 'note_versions', 'folders', 'files', 'drawings']) {
    parts.push(JSON.stringify((await env.DB.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()).results));
  }
  parts.push(JSON.stringify(await row("SELECT value FROM kb_meta WHERE key = 'settings'")));
  return parts.join('\n');
}

const versionOf = async (id: string) => (await row<{ version: number }>('SELECT version FROM notes WHERE id = ?', id))!.version;

describe('nothing readable is stored', () => {
  const WORD = 'qzxcanary';

  it('ignores readable text sent alongside ciphertext, and stores none from refused writes', async () => {
    await turnOnEncryption();
    const readable = { title: `Title ${WORD}`, tags: [WORD], excerpt: WORD, info: { w: WORD }, name: WORD, text: WORD };
    const note = await newNote({ ...readable });
    const accepted = [
      await post('/notes', { id: testId(), enc: true, restore: true, content: cipher(), sealed: sealedFields(), created_at: 1, updated_at: 2, ...readable }),
      await post('/notes', { id: note.id, enc: true, restore: true, content: cipher(), sealed: sealedFields(), created_at: 1, updated_at: 2, ...readable }),
      await patch(`/notes/${note.id}`, { enc: true, content: cipher(), sealed: { t: cipher() }, snapshot: true, ...readable }),
      await post('/folders', { id: testId('f'), enc: true, sealed: cipher(), ...readable }),
      await saveDrawing(testId('d'), 'rev0001', { enc: true, sealed: cipher(32), ...readable }),
      await uploadSealed(testId('f'), { 'x-file-name': encodeURIComponent(`${WORD}.pdf`), 'content-type': `text/${WORD}` }),
      await post('/notes/previews', { notes: [{ id: note.id, version: await versionOf(note.id), p: cipher(), title: WORD }] }),
    ];
    for (const r of accepted) expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const folder = (accepted[3].body as { id: string }).id;

    const refused = [
      await post('/notes', { title: WORD, content: WORD, tags: [WORD] }),
      await post(`/notes/${note.id}/versions`, { title: WORD, content: WORD }),
      await post('/notes', { id: testId(), enc: false, restore: true, title: WORD, content: WORD }),
      await post('/notes', { id: testId(), enc: 'true', title: WORD, content: WORD }),
      await patch(`/notes/${note.id}`, { title: WORD, content: WORD }),
      await patch(`/notes/${note.id}`, { enc: false, tags: [WORD] }),
      await post('/folders', { name: WORD }),
      await patch(`/folders/${folder}`, { name: WORD }),
      await patch(`/folders/${folder}`, { sealed: cipher(), name: WORD }),
      await put('/settings', { enc: false, data: JSON.stringify({ theme: WORD }) }),
      await uploadPlain(bytes(WORD), `${WORD}.txt`),
      // A readable drawing is refused at its first part, before anything reaches storage.
      await call('PUT', `/drawings/${testId('d')}/blob/scene?rev=rev0002`, bytes(`{"text":"${WORD}"}`), { headers: { 'content-type': 'application/json' } }),
    ];
    for (const r of refused) expect([r.status, r.body.error]).toEqual([409, 'encryption_required']);

    expect(await whereStored(WORD)).toEqual([]);
  });

});

describe('the key generation each encrypted write is stored under', () => {
  it('is the keyring’s own, whatever a device sends', async () => {
    await turnOnEncryption();
    const gen = await replaceKey();
    const note = await newNote({ kgen: 0 });
    const folder = await newFolder({ kgen: 5 });
    const fileId = testId('f');
    await uploadSealed(fileId, { 'x-kb-kgen': '0' });
    const drawingId = testId('d');
    await saveDrawing(drawingId, 'rev0001', { enc: true, sealed: cipher(32), kgen: 0 });
    await put('/settings', { enc: true, data: cipher(40), kgen: 0 });
    for (const table of ['notes', 'folders', 'files', 'drawings']) {
      const id = { notes: note.id, folders: folder.id, files: fileId, drawings: drawingId }[table];
      expect(await row(`SELECT kgen FROM ${table} WHERE id = ?`, id), table).toEqual({ kgen: gen });
    }
    expect((await get('/bootstrap')).body.settings).toMatchObject({ enc: true, kgen: gen });
  });
});

describe('the keyring', () => {
  it('lets only one of two devices turn encryption on at the same moment', async () => {
    const results = await Promise.all([1, 2].map(() => post('/keyring', { data: keyringData(), replaces: null })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await count('SELECT COUNT(*) AS n FROM keyring')).toBe(1);
  });

  it('lets only one of two simultaneous changes through, and never one based on an older keyring', async () => {
    const first = await turnOnEncryption();
    const results = await Promise.all([1, 2].map(() => post('/keyring', { data: keyringData(), replaces: first.id })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const winner = results.find((r) => r.status === 201)!.body.keyring;
    expect((await get('/keyring')).body.keyring.id).toBe(winner.id);
    expect((await post('/keyring', { data: keyringData(), replaces: first.id })).body.error).toBe('keyring_changed');
    expect((await post('/keyring', { data: keyringData(), replaces: String(winner.id) })).status).toBe(409);
    expect(await count('SELECT COUNT(*) AS n FROM keyring')).toBe(1);
  });

  it('gives back what was stored, with the key generation and the earlier keys', async () => {
    await turnOnEncryption();
    await replaceKey();
    const { keyring } = (await get('/keyring')).body;
    expect(keyring).toMatchObject({ id: expect.any(Number), created_at: expect.any(Number), data: { v: 1, gen: 1 } });
    expect(keyring.data.prev).toHaveLength(1);
  });

  it('refuses keyrings that are malformed or out of step', async () => {
    const ring = await turnOnEncryption();
    const prevKey = { iv: cipher(4), key: cipher(32) };
    const bad: unknown[] = [
      null,
      [],
      'keyring',
      { ...keyringData(), v: 2 },
      { ...keyringData(), kdf: { salt: 5 } },
      { ...keyringData(), pass: null },
      { ...keyringData(), gen: '1' },
      { ...keyringData(), gen: 1.5 },
      { ...keyringData(), gen: -1 },
      // A new generation: replacing the key is no longer something Lumen does.
      { ...keyringData(), gen: 1 },
      { ...keyringData(), prev: Array.from({ length: 21 }, () => prevKey) },
      { ...keyringData(), prev: [{ iv: 'a' }] },
      { ...keyringData(), prev: [null] },
    ];
    for (const data of bad) {
      const res = await post('/keyring', { data, replaces: ring.id });
      expect([res.status, res.body.error], JSON.stringify(data)?.slice(0, 60)).toEqual([400, 'bad_keyring']);
    }
    expect((await get('/keyring')).body.keyring.id).toBe(ring.id);
    const ok = await post('/keyring', { data: { ...keyringData(), prev: Array.from({ length: 20 }, () => prevKey) }, replaces: ring.id });
    expect(ok.status).toBe(201);
  });

  it('takes up to ten passkeys, each complete, and gives them back', async () => {
    const ring = await turnOnEncryption();
    const passkey = { id: cipher(64), salt: cipher(4), iv: cipher(0), key: cipher(32), created: Date.now() };
    const bad: unknown[] = [
      Array.from({ length: 11 }, () => passkey),
      [{ ...passkey, salt: 5 }],
      [{ ...passkey, created: 'today' }],
      [null],
      passkey,
    ];
    for (const passkeys of bad) {
      const res = await post('/keyring', { data: { ...keyringData(), passkeys }, replaces: ring.id });
      expect([res.status, res.body.error], JSON.stringify(passkeys).slice(0, 60)).toEqual([400, 'bad_keyring']);
    }
    const ten = Array.from({ length: 10 }, () => passkey);
    expect((await post('/keyring', { data: { ...keyringData(), passkeys: ten }, replaces: ring.id })).status).toBe(201);
    expect((await get('/keyring')).body.keyring.data.passkeys).toEqual(ten);
  });

  it('keeps a generation from a key replaced long ago: a new passphrase keeps it, and nothing moves it on or back', async () => {
    await turnOnEncryption();
    const gen = await replaceKey();
    const ring = (await get('/keyring')).body.keyring;
    for (const g of [gen + 1, 0]) {
      expect((await post('/keyring', { data: { ...ring.data, gen: g }, replaces: ring.id })).body.error, `generation ${g}`).toBe('bad_keyring');
    }
    const changed = await post('/keyring', { data: { ...ring.data, pass: { iv: cipher(4), key: cipher(32) } }, replaces: ring.id });
    expect(changed.status).toBe(201);
    expect(changed.body.keyring.data).toMatchObject({ gen, prev: ring.data.prev });
  });
});

describe('note previews', () => {
  it('only replace an encrypted note’s preview, keeping its title and tags', async () => {
    // A plaintext note, put there some other way.
    const plain = { id: testId() };
    await env.DB.prepare(`INSERT INTO notes (id, content, excerpt, created_at, updated_at) VALUES (?, 'readable', 'readable', 0, 0)`).bind(plain.id).run();
    await turnOnEncryption();
    const sealed = sealedFields();
    const enc = await newNote({ sealed });
    const p = cipher(50);
    const res = await post('/notes/previews', {
      notes: [
        { id: plain.id, version: 1, p: cipher() },
        { id: enc.id, version: 1, p },
        { id: 'missingnote1', version: 1, p: cipher() },
      ],
    });
    expect(res.body.updated).toEqual([enc.id]);
    expect(JSON.parse((await row<{ sealed: string }>('SELECT sealed FROM notes WHERE id = ?', enc.id))!.sealed)).toEqual({ ...sealed, p });
    expect(await row('SELECT sealed, excerpt FROM notes WHERE id = ?', plain.id)).toEqual({ sealed: '{}', excerpt: 'readable' });
  });

  it('refuse previews that are too large or not encrypted, and malformed batches', async () => {
    await turnOnEncryption();
    const note = await newNote();
    for (const item of [
      { id: note.id, version: 1, p: `e1:${'A'.repeat(200_001)}` },
      { id: note.id, version: 1 },
      { id: note.id, version: 1.5, p: cipher() },
      { id: 'x', version: 1, p: cipher() },
    ]) {
      expect((await post('/notes/previews', { notes: [item] })).status, JSON.stringify(item).slice(0, 60)).toBe(400);
    }
    expect((await post('/notes/previews', { notes: Array.from({ length: 101 }, () => ({ id: note.id, version: 1, p: cipher() })) })).status).toBe(400);
  });
});

describe('an encrypted note’s tags changed on another device meanwhile', () => {
  it('are saved as sent: the last change wins, even from an app that names the tags it started from', async () => {
    await turnOnEncryption();
    const note = await newNote();
    const stored = (await get(`/notes/${note.id}`)).body.sealed.g as string;
    expect((await patch(`/notes/${note.id}`, { enc: true, kgen: 0, sealed: { g: sealedFields().g } })).status).toBe(200);
    const mine = sealedFields().g;
    expect((await patch(`/notes/${note.id}`, { enc: true, kgen: 0, sealed: { g: mine }, gBase: stored })).status).toBe(200);
    expect((await get(`/notes/${note.id}`)).body.sealed.g).toBe(mine);
  });

  it('leave “Last edited” where the text left it, as for a note that isn’t encrypted', async () => {
    await turnOnEncryption();
    const note = await newNote();
    await new Promise((r) => setTimeout(r, 5));
    const tagged = await patch(`/notes/${note.id}`, { enc: true, sealed: { g: sealedFields().g } });
    expect(tagged.body.updated_at).toBe(note.updated_at);
  });
});
