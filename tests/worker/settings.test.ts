/** Settings that follow the person to every device: one encrypted record, and the last save wins. */
import { beforeEach, describe, expect, it } from 'vitest';
import { call, cipher, get, resetLibrary, turnOnEncryption } from './helpers';

beforeEach(async () => {
  await resetLibrary();
  await turnOnEncryption();
});

const put = (body: unknown) => call('PUT', '/settings', body);

describe('synced settings', () => {
  it('start empty, then come back with the bootstrap', async () => {
    expect((await get('/bootstrap')).body.settings).toBeNull();
    const data = cipher(40);
    const saved = await put({ enc: true, data });
    expect(saved.body).toMatchObject({ ok: true, at: expect.any(Number) });
    expect((await get('/bootstrap')).body.settings).toEqual({ at: saved.body.at, enc: true, data, kgen: 0 });
  });

  it('take each save over the one before, whatever version an older app says it started from', async () => {
    const first = await put({ enc: true, data: cipher(40) });
    const rose = cipher(40);
    const second = await put({ enc: true, data: rose, base: 0 });
    expect(second.body.ok).toBe(true);
    expect(second.body.at).toBeGreaterThan(first.body.at);
    expect((await get('/bootstrap')).body.settings).toMatchObject({ at: second.body.at, data: rose });
  });

  it('are only stored encrypted, under the keyring’s key generation', async () => {
    const plain = await put({ enc: false, data: '{"theme":"dark"}' });
    expect(plain.status).toBe(409);
    expect(plain.body.error).toBe('encryption_required');
    expect((await put({ enc: true, data: 'not a cipher', kgen: 0 })).status).toBe(400);
    const sealed = cipher(40);
    expect((await put({ enc: true, data: sealed, kgen: 0 })).body.ok).toBe(true);
    expect((await get('/bootstrap')).body.settings).toMatchObject({ enc: true, data: sealed, kgen: 0 });
  });
});
