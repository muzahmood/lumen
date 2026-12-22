/**
 * Where uploads and drawings are kept (worker/storage.ts): KV, or nothing at all when it isn't bound.
 * Also the race the upload route guards against: the same file arriving twice at once.
 */
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bytes, row, uploadSealed, withEnv } from './api-helpers';
import { callWith, divertedDb } from './cov-helpers';
import { cipher, get, LOCAL, resetLibrary, testId, turnOnEncryption } from './helpers';
import { deleteBlob, getBlob, KV_MAX_BYTES, putBlob } from '../../worker/storage';

beforeEach(async () => {
  await resetLibrary();
  await turnOnEncryption();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('with no file storage bound', () => {
  const none = { FILES_KV: undefined };

  it('says so, and refuses uploads and drawings with a clear reason', async () => {
    const me = await withEnv(none, `${LOCAL}/api/me`);
    expect(me.body).toMatchObject({ storage: null, maxUploadBytes: KV_MAX_BYTES });
    const up = await callWith(none, 'POST', '/files', bytes('nowhere'), { 'content-type': 'text/plain' });
    expect(up.status).toBe(503);
    expect(up.body.error).toBe('no_storage');
    const part = await callWith(none, 'PUT', `/drawings/${testId('d')}/blob/svg?rev=abcd1`, bytes('<svg/>'));
    expect(part.status).toBe(503);
    expect(await row('SELECT COUNT(*) AS n FROM files')).toEqual({ n: 0 });
  });

  it('the storage helpers fail loudly on writes and quietly on reads and deletes', async () => {
    const bare = { DB: env.DB } as never;
    await expect(putBlob(bare, 'k', 'x')).rejects.toThrow('KV binding FILES_KV is missing');
    expect(await getBlob(bare, 'k')).toBeNull();
    await expect(deleteBlob(bare, 'k')).resolves.toBeUndefined();
  });
});

describe('the same file arriving twice at once (a backup restored on two devices)', () => {
  // The second upload's check for an existing row misses the first one, which lands just after it.
  const raceDb = () => divertedDb((sql) => sql === 'SELECT * FROM files WHERE id = ?', null, 1);

  it('keeps the first copy, and drops the second one’s bytes', async () => {
    const id = testId('f');
    const first = await uploadSealed(id, {}, bytes('first ciphertext bytes, 40 of them......'));
    expect(first.status).toBe(201);
    const sealedFirst = first.body.sealed;
    const second = await callWith({ DB: raceDb() }, 'POST', '/files', bytes('second ciphertext bytes, also forty.....'), {
      'content-type': 'application/octet-stream',
      'x-kb-enc': '1',
      'x-file-id': id,
      'x-kb-sealed': cipher(48),
      'x-kb-kgen': '0',
    });
    expect(second.status).toBe(200);
    const served = await get(`/files/${id}`);
    expect(served.status).toBe(200);
    expect(served.headers.get('x-kb-key')).toBe(sealedFirst);
    expect(served.body).toBe('first ciphertext bytes, 40 of them......');
    // Only the winner's bytes are left in storage.
    const keys = (await env.FILES_KV!.list({ prefix: `files/${id}` })).keys.map((k) => k.name);
    expect(keys).toHaveLength(1);
  });
});

describe('deleting stored bytes', () => {
  const kvHas = async (key: string) => (await env.FILES_KV.get(key)) !== null;
  /** KV that won't delete (its 1,000 a day used up, say); everything else as it is. */
  const stuckKv = () =>
    new Proxy(env.FILES_KV, {
      get(target, prop) {
        if (prop === 'delete') return async () => Promise.reject(new Error('KV delete() limit exceeded for the day.'));
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

  it('a delete that fails in storage still deletes the file, and is logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const id = testId('f');
    await uploadSealed(id);
    expect((await callWith({ FILES_KV: stuckKv() }, 'DELETE', `/files/${id}`)).status).toBe(200);
    expect((await get(`/files/${id}`)).status).toBe(404);
    expect(warn).toHaveBeenCalledWith('deleteBlob failed', expect.any(String), expect.any(Error));
  });

  it('a drawing revision in use is never written over, and the parts a new one replaces go', async () => {
    const id = testId('d');
    const part = (rev: string, name: 'scene' | 'svg') =>
      callWith({}, 'PUT', `/drawings/${id}/blob/${name}?rev=${rev}`, bytes('ciphertext'), { 'content-type': 'application/octet-stream' });
    const keyOf = (rev: string, name: 'scene' | 'svg') => `drawings/${id}/${rev}.${name === 'scene' ? 'excalidraw' : 'svg'}`;
    await part('rev0001', 'scene');
    await part('rev0001', 'svg');
    expect((await callWith({}, 'PUT', `/drawings/${id}`, { ...sealed(), rev: 'rev0001', size: 1, base_rev: null })).status).toBe(200);
    const over = await part('rev0001', 'svg');
    expect([over.status, over.body.error]).toEqual([409, 'rev_in_use']);

    await part('rev0002', 'scene');
    await part('rev0002', 'svg');
    expect((await callWith({}, 'PUT', `/drawings/${id}`, { ...sealed(), rev: 'rev0002', size: 1, base_rev: 'rev0001' })).status).toBe(200);
    expect(await kvHas(keyOf('rev0001', 'scene'))).toBe(false);
    expect(await kvHas(keyOf('rev0002', 'scene'))).toBe(true);
  });

  it('a refused save’s parts go at once, but never the parts the drawing shows', async () => {
    const id = testId('d');
    const parts = (rev: string) =>
      Promise.all(
        (['scene', 'svg'] as const).map((p) =>
          callWith({}, 'PUT', `/drawings/${id}/blob/${p}?rev=${rev}`, bytes('x'), { 'content-type': 'application/octet-stream' }),
        ),
      );
    await parts('rev0004');
    expect((await callWith({}, 'PUT', `/drawings/${id}`, { ...sealed(), rev: 'rev0004', size: 1, base_rev: null })).status).toBe(200);
    // Another device saved first: this revision's parts are dropped…
    await parts('rev0005');
    expect((await callWith({}, 'PUT', `/drawings/${id}`, { ...sealed(), rev: 'rev0005', size: 1, base_rev: 'rev0000' })).status).toBe(409);
    expect(await kvHas(`drawings/${id}/rev0005.svg`)).toBe(false);
    // …but step 3 sent again for the revision in use (its answer lost) leaves that one alone.
    expect((await callWith({}, 'PUT', `/drawings/${id}`, { ...sealed(), rev: 'rev0004', size: 1, base_rev: 'rev0000' })).status).toBe(409);
    expect(await kvHas(`drawings/${id}/rev0004.svg`)).toBe(true);
    expect((await get('/drawings')).body.drawings.find((d: { id: string }) => d.id === id)).toMatchObject({ rev: 'rev0004' });
  });
});

/** Step 3 of a drawing save, as the app sends it: its revision's wrapped key. */
const sealed = () => ({ enc: true, sealed: cipher(32) });
