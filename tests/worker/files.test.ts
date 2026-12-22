/** Uploads and drawings (encrypted, as the app sends them): storage, safe serving, idempotent retries, clean-up of unused files. */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { call, cipher, del, fetchPath, get, post, resetLibrary, testId, turnOnEncryption } from './helpers';
import { saveDrawing, uploadSealed } from './api-helpers';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const kvKeys = async (prefix: string) => (await env.FILES_KV.list({ prefix })).keys.map((k) => k.name);

beforeEach(async () => {
  await resetLibrary();
  await turnOnEncryption();
});

describe('uploads', () => {
  it('stores a file with no name or type, and serves it back as ciphertext with its wrapped key, sandboxed and immutable', async () => {
    const id = testId('f');
    const sealed = cipher(48);
    // Whatever name or type a request claims, none is kept.
    const res = await uploadSealed(id, { 'x-kb-sealed': sealed, 'x-file-name': encodeURIComponent('secret plans.html'), 'x-note-id': testId() }, PNG);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id, note_id: null, name: '', mime: 'application/octet-stream', size: PNG.length, storage: 'kv', enc: true, sealed, url: `/api/files/${id}` });
    expect(res.body).not.toHaveProperty('blob');
    const file = await fetchPath(`/api/files/${id}`);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PNG);
    expect(file.headers.get('content-type')).toBe('application/octet-stream');
    expect(file.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(file.headers.get('content-security-policy')).toContain('sandbox');
    expect(file.headers.get('x-content-type-options')).toBe('nosniff');
    expect(file.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    expect(file.headers.get('x-kb-key')).toBe(sealed);
    expect(file.headers.get('etag')).toBe(`"${id}.e"`);
    expect((await fetchPath(`/api/files/${id}`, { headers: { 'if-none-match': `"${id}.e"` } })).status).toBe(304);
    // The address with a name, as notes link to files, serves the same.
    expect(new Uint8Array(await (await fetchPath(`/api/files/${id}/plans.pdf`)).arrayBuffer())).toEqual(PNG);
    // Its bytes are under a key of their own.
    const keys = await kvKeys(`files/${id}`);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(new RegExp(`^files/${id}\\.e`));
    const listed = (await get('/files')).body.files.find((f: { id: string }) => f.id === id);
    expect(listed).toMatchObject({ enc: true, name: '', url: `/api/files/${id}` });
  });

  it('sends a file whole, whatever part is asked for (the app decrypts it whole)', async () => {
    const id = testId();
    const body = new Uint8Array(64).fill(7);
    expect((await uploadSealed(id, {}, body)).status).toBe(201);
    const res = await fetchPath(`/api/files/${id}`, { headers: { range: 'bytes=0-9' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('accept-ranges')).toBeNull();
    expect((await res.arrayBuffer()).byteLength).toBe(64);
  });

  it('serves a file put there unencrypted some other way only as bytes with no key, which the app refuses to show', async () => {
    const id = testId('f');
    await env.FILES_KV.put(`files/${id}`, '<script>alert(1)</script>');
    await env.DB.prepare(`INSERT INTO files (id, name, mime, size, storage, created_at) VALUES (?, 'page.html', 'text/html', 25, 'kv', 0)`).bind(id).run();
    const file = await fetchPath(`/api/files/${id}/page.html`);
    expect(file.headers.get('content-type')).toBe('application/octet-stream');
    expect(file.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(file.headers.get('content-security-policy')).toContain('sandbox');
    expect(file.headers.get('x-kb-key')).toBe('');
    await file.body?.cancel();
  });

  it('treats a retried upload with the same id as the same file', async () => {
    const id = testId('f');
    const first = await uploadSealed(id, {}, PNG);
    const second = await uploadSealed(id, {}, PNG);
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(id);
    const rows = await env.DB.prepare('SELECT COUNT(*) AS n FROM files WHERE id = ?').bind(id).first<{ n: number }>();
    expect(rows?.n).toBe(1);
    expect((await uploadSealed('bad id', {}, PNG)).status).toBe(400);
  });

  it('refuses empty and oversized uploads', async () => {
    expect((await uploadSealed(testId('f'), {}, new Uint8Array(0))).status).toBe(400);
    expect((await uploadSealed(testId('f'), {}, new Uint8Array(25 * 1024 * 1024 + 1))).status).toBe(413);
  });

  it('needs the app’s id and a wrapped key', async () => {
    expect((await call('POST', '/files', PNG, { headers: { 'x-kb-enc': '1', 'x-kb-sealed': cipher(48) } })).status).toBe(400);
    expect((await uploadSealed(testId('f'), { 'x-kb-sealed': 'plaintext' }, PNG)).status).toBe(400);
  });

  it('deletes a file and its stored bytes', async () => {
    const id = testId('f');
    await uploadSealed(id, {}, PNG);
    expect(await kvKeys(`files/${id}`)).toHaveLength(1);
    expect((await del(`/files/${id}`)).status).toBe(200);
    expect((await fetchPath(`/api/files/${id}`)).status).toBe(404);
    expect(await kvKeys(`files/${id}`)).toEqual([]);
    expect((await del(`/files/${id}`)).status).toBe(404);
  });
});

/** The revision a drawing is at, as the app's list of drawings says. */
const revOf = async (id: string) => (await get('/drawings')).body.drawings.find((d: { id: string }) => d.id === id)?.rev;

describe('drawings', () => {
  it('serves its picture and scene for this browser only, checked again each time (never a shared cache)', async () => {
    const id = testId('d');
    await saveDrawing(id, 'rev0001');
    for (const path of [`/api/drawings/${id}.svg`, `/api/drawings/${id}/scene`]) {
      expect((await fetchPath(path)).headers.get('cache-control'), path).toBe('private, no-cache');
    }
  });

  it('saves a drawing in revisions, keeping none of the text older apps send, and serves its parts with the wrapped key', async () => {
    const id = testId('d');
    const sealed = cipher(32);
    const first = await saveDrawing(id, 'rev0001', { sealed, text: 'label words' }, 'ciphertext-svg', 'ciphertext-scene');
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ id, rev: 'rev0001', enc: 1, sealed, text: '' });
    const svg = await fetchPath(`/api/drawings/${id}.svg`);
    expect(await svg.text()).toBe('ciphertext-svg');
    expect(svg.headers.get('content-type')).toBe('application/octet-stream');
    expect(svg.headers.get('content-security-policy')).toContain('sandbox');
    expect(svg.headers.get('x-kb-key')).toBe(sealed);
    expect(svg.headers.get('etag')).toBe('"rev0001"');
    expect((await fetchPath(`/api/drawings/${id}.svg`, { headers: { 'if-none-match': '"rev0001"' } })).status).toBe(304);
    const scene = await fetchPath(`/api/drawings/${id}/scene`);
    expect(await scene.text()).toBe('ciphertext-scene');
    expect(scene.headers.get('x-kb-key')).toBe(sealed);
    expect((await get('/drawings')).body.drawings.find((d: { id: string }) => d.id === id)).toMatchObject({ enc: true, note_id: null });
    expect((await saveDrawing(id, 'rev0002', { sealed: 'nope', base_rev: 'rev0001' })).status).toBe(400);
  });

  it('drops the previous revision once a new one is in place', async () => {
    const id = testId('d');
    await saveDrawing(id, 'rev0001');
    await saveDrawing(id, 'rev0002');
    // The old revision is removed after the reply (waitUntil); give it a moment.
    await new Promise((r) => setTimeout(r, 50));
    expect(await env.FILES_KV!.get(`drawings/${id}/rev0001.svg`)).toBeNull();
    expect(await env.FILES_KV!.get(`drawings/${id}/rev0002.svg`)).not.toBeNull();
    expect(await revOf(id)).toBe('rev0002');
  });

  it('refuses to save over a revision saved elsewhere since the editor opened', async () => {
    const id = testId('d');
    expect((await saveDrawing(id, 'rev0001', { base_rev: null })).status).toBe(200);
    // Device B saves on top of rev0001.
    expect((await saveDrawing(id, 'rev0002', { base_rev: 'rev0001' })).status).toBe(200);
    // Device A, still on rev0001, is refused, and its uploaded files are dropped.
    const stale = await saveDrawing(id, 'rev0003', { base_rev: 'rev0001' });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('drawing_conflict');
    expect(stale.body.drawing.rev).toBe('rev0002');
    await new Promise((r) => setTimeout(r, 50));
    expect(await env.FILES_KV!.get(`drawings/${id}/rev0003.svg`)).toBeNull();
    expect(await revOf(id)).toBe('rev0002');
    expect(await env.FILES_KV!.get(`drawings/${id}/rev0002.svg`)).not.toBeNull();
    // "Replace theirs": on top of the revision just reported.
    expect((await saveDrawing(id, 'rev0004', { base_rev: 'rev0002' })).status).toBe(200);
    // A new drawing's id that already exists is a conflict too.
    expect((await saveDrawing(id, 'rev0005', { base_rev: null })).status).toBe(409);
    // Older app versions send no base revision and save as before.
    expect((await saveDrawing(id, 'rev0006')).status).toBe(200);
    expect((await call('PUT', `/drawings/${id}`, { rev: 'rev0007', base_rev: '../x' })).status).toBe(400);
  });

  it('validates revisions and parts', async () => {
    const id = testId('d');
    expect((await call('PUT', `/drawings/${id}/blob/scene?rev=BAD!`, 'x')).status).toBe(400);
    expect((await call('PUT', `/drawings/${id}/blob/html?rev=rev0001`, 'x')).status).toBe(400);
    expect((await call('PUT', `/drawings/${id}`, { rev: '../x' })).status).toBe(400);
  });

  it('refuses unencrypted drawings, part by part, so nothing readable reaches storage even if step 3 never comes', async () => {
    const id = testId('d');
    for (const [part, type] of [['scene', 'application/json'], ['svg', 'image/svg+xml']]) {
      const res = await call('PUT', `/drawings/${id}/blob/${part}?rev=rev0009`, new TextEncoder().encode('x'), { headers: { 'content-type': type } });
      expect([res.status, res.body.error]).toEqual([409, 'encryption_required']);
    }
    expect(await kvKeys(`drawings/${id}/`)).toEqual([]);
    // And step 3 for a readable drawing.
    expect((await call('PUT', `/drawings/${id}`, { rev: 'rev0009', size: 1 })).status).toBe(409);
  });

  it('deletes a drawing with its stored data', async () => {
    const id = testId('d');
    await saveDrawing(id, 'rev0001');
    expect((await del(`/drawings/${id}`)).status).toBe(200);
    expect(await env.FILES_KV!.get(`drawings/${id}/rev0001.excalidraw`)).toBeNull();
    expect(await revOf(id)).toBeUndefined();
  });
});

describe('clean-up of unused files', () => {
  /** Made over a week ago: anything newer is never offered for deletion. */
  const WEEK_AGO = () => Date.now() - 8 * 86_400_000;
  const agedFile = (id: string) => env.DB.prepare('UPDATE files SET created_at = ? WHERE id = ?').bind(WEEK_AGO(), id).run();
  const agedDrawing = (id: string) => env.DB.prepare('UPDATE drawings SET created_at = ?, updated_at = ? WHERE id = ?').bind(WEEK_AGO(), WEEK_AGO(), id).run();

  it('keeps what the app says is linked to, and deletes only what was agreed to', async () => {
    const [used, unused, notAgreed] = [testId('f'), testId('f'), testId('f')];
    for (const id of [used, unused, notAgreed]) {
      await uploadSealed(id, {}, PNG);
      await agedFile(id);
    }
    const drawingId = testId('d');
    await saveDrawing(drawingId, 'rev0001');
    await agedDrawing(drawingId);

    // Without the app's list (it alone can read what notes link to), nothing is guessed.
    const blind = await post('/files/cleanup', { dryRun: true });
    expect([blind.status, blind.body.error]).toEqual([409, 'needs_client']);

    const dry = await post('/files/cleanup', { dryRun: true, referenced: [used] });
    const ids = dry.body.files.map((f: { id: string }) => f.id);
    expect(ids).toEqual(expect.arrayContaining([unused, notAgreed]));
    expect(ids).not.toContain(used);
    // Each with its wrapped name, for the app to show.
    expect(dry.body.files.find((f: { id: string }) => f.id === unused)).toEqual({ id: unused, size: PNG.length, sealed: expect.stringMatching(/^e1:/) });
    expect(dry.body.drawings.map((d: { id: string }) => d.id)).toContain(drawingId);
    expect((await fetchPath(`/api/files/${unused}`)).status).toBe(200);

    // Only what was agreed to goes: the file and drawing left out of the answer stay.
    const res = await post('/files/cleanup', { dryRun: false, referenced: [used], confirm: { files: [unused], drawings: [] } });
    expect(res.body.files.map((f: { id: string }) => f.id)).toEqual([unused]);
    expect((await fetchPath(`/api/files/${unused}`)).status).toBe(404);
    expect((await fetchPath(`/api/files/${used}`)).status).toBe(200);
    expect((await fetchPath(`/api/files/${notAgreed}`)).status).toBe(200);
    expect(await revOf(drawingId)).toBe('rev0001');
    // Deleted from storage too.
    expect(await kvKeys(`files/${unused}`)).toEqual([]);
    // Deleting needs the list of what was agreed to.
    expect((await post('/files/cleanup', { dryRun: false, referenced: [] })).status).toBe(400);
  });

  it('never offers what was added or changed in the last week (a note linking to it may not have arrived yet)', async () => {
    const fresh = testId('f');
    await uploadSealed(fresh, {}, PNG);
    const drawingId = testId('d');
    await saveDrawing(drawingId, 'rev0002');
    const dry = await post('/files/cleanup', { dryRun: true, referenced: [] });
    expect(dry.body.files.map((f: { id: string }) => f.id)).not.toContain(fresh);
    expect(dry.body.drawings.map((d: { id: string }) => d.id)).not.toContain(drawingId);
  });
});

describe('unencrypted uploads', () => {
  it('are refused, and nothing is stored', async () => {
    const id = testId('f');
    const plain = await call('POST', '/files', PNG, { headers: { 'content-type': 'image/png', 'x-file-name': 'plain.png', 'x-file-id': id } });
    expect([plain.status, plain.body.error]).toEqual([409, 'encryption_required']);
    expect(await kvKeys(`files/${id}`)).toEqual([]);
    expect((await get('/files')).body.files).toEqual([]);
  });
});
