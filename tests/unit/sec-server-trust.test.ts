// @vitest-environment jsdom
/**
 * Nothing readable leaves this device, whatever the server says (a database put back to before
 * encryption, a server changed by someone else): not a note, folder, file, drawing or setting. Without
 * the key, nothing is sent at all.
 */
import 'fake-indexeddb/auto';
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json, polyfillMatchMedia } from './cov-helpers';

polyfillMatchMedia();

const SECRET = 'diagnosis and passport number';
const sent: Array<{ method: string; path: string; body: string; headers: Record<string, string> }> = [];

async function textOf(body: unknown): Promise<string> {
  if (typeof body === 'string') return body;
  if (body instanceof Blob) return new Response(body).text();
  return '';
}

let api: typeof import('../../src/lib/api');
let e2ee: typeof import('../../src/lib/e2ee');
let c: typeof import('../../src/lib/crypto');

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  sent.length = 0;
  vi.stubGlobal('BroadcastChannel', undefined);
  // Node's own: jsdom's can't be read back by Response.
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    sent.push({ method: init.method ?? 'GET', path: String(path), body: await textOf(init.body), headers: (init.headers ?? {}) as Record<string, string> });
    const url = String(path).split('?')[0];
    return json(201, { ok: true, name: 'x', at: 1, id: 'abcdefgh', version: 1 });
  });
  vi.resetModules();
  api = await import('../../src/lib/api');
  c = await import('../../src/lib/crypto');
  e2ee = await import('../../src/lib/e2ee');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Unlocked here: the key is in use, whatever the server says. */
async function unlocked() {
  const key = await c.newMasterKey();
  api.setCodec(e2ee.createCodec(key));
  return key;
}


describe('without the key', () => {
  it('sends nothing, so nothing readable', async () => {
    const { api: a } = api;
    const refused = { code: 'encryption_required' };
    await expect(a.createNote({ title: SECRET, content: SECRET })).rejects.toMatchObject(refused);
    await expect(a.updateNote('abcdefgh', { content: SECRET })).rejects.toMatchObject(refused);
    await expect(a.updateNote('abcdefgh', { title: SECRET })).rejects.toMatchObject(refused);
    await expect(a.updateNote('abcdefgh', { tags: [SECRET] })).rejects.toMatchObject(refused);
    await expect(a.keepVersion('abcdefgh', { title: SECRET, content: SECRET }, 1)).rejects.toMatchObject(refused);
    await expect(a.createFolder({ name: SECRET })).rejects.toMatchObject(refused);
    await expect(a.updateFolder('abcdefgh', { name: SECRET })).rejects.toMatchObject(refused);
    await expect(a.uploadFile(new Blob([SECRET]), `${SECRET}.txt`)).rejects.toMatchObject(refused);
    await expect(a.saveDrawing('abcdefgh', { scene: SECRET, svg: SECRET })).rejects.toMatchObject(refused);
    await expect(a.saveSettings(JSON.stringify({ workspaceName: SECRET }))).rejects.toMatchObject(refused);
    expect(sent).toEqual([]);
  });
});

describe('settings stored unencrypted', () => {
  it('are never taken: only someone else could have put them there', async () => {
    await unlocked();
    expect(await api.api.openSettings({ at: 5, enc: false, data: '{"theme":"dark"}', kgen: 0 })).toBeNull();
  });
});
