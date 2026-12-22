// @vitest-environment jsdom
/**
 * Settings that follow the person to every device, in an encrypted library (src/lib/settingsSync.ts
 * with the real API client and codec): sealed under "lumen/1/settings", replaced by another device's
 * newer save, and never sent in readable form. A stand-in server keeps the one settings record like the
 * Worker does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptText, encryptText, newMasterKey } from '../../src/lib/crypto';
import type { StoredSettings } from '../../src/lib/types';
import { json } from './cov-helpers';

window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;

let apiMod: typeof import('../../src/lib/api');
let e2ee: typeof import('../../src/lib/e2ee');
let sync: typeof import('../../src/lib/settingsSync');
let useSettings: typeof import('../../src/lib/settings')['useSettings'];
let key: CryptoKey;

let stored: StoredSettings | null;
let clock: number;
const puts: Array<{ enc: boolean; data: string }> = [];


function server(path: string, init: RequestInit = {}): Response {
  if (path === '/api/settings' && init.method === 'PUT') {
    const body = JSON.parse(init.body as string);
    puts.push(body);
    // Plaintext is refused, as the Worker does.
    if (body.enc !== true) return json(409, { error: 'encryption_required', message: 'Encrypted only.' });
    clock = Math.max(clock + 1, (stored?.at ?? 0) + 1);
    stored = { at: clock, enc: true, data: body.data };
    return json(200, { ok: true, at: clock });
  }
  return json(404, { error: 'not_found', message: 'Not found.' });
}

const SETTINGS_CTX = 'lumen/1/settings';
const sealed = async (values: object, at: number, k: CryptoKey = key): Promise<StoredSettings> => ({ at, enc: true, data: await encryptText(k, JSON.stringify(values), SETTINGS_CTX) });
const open = async (s: StoredSettings | null, k: CryptoKey = key) => JSON.parse(await decryptText(k, s!.data, SETTINGS_CTX));
const stamp = () => JSON.parse(localStorage.getItem('kb.settings.sync') || 'null');

beforeEach(async () => {
  // The debounced save isn't left to fire on its own: each test sends what it means to.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  localStorage.clear();
  vi.resetModules();
  apiMod = await import('../../src/lib/api');
  e2ee = await import('../../src/lib/e2ee');
  sync = await import('../../src/lib/settingsSync');
  ({ useSettings } = await import('../../src/lib/settings'));
  key = await newMasterKey();
  apiMod.setCodec(e2ee.createCodec(key));
  stored = null;
  clock = 100;
  puts.length = 0;
  localStorage.removeItem('kb.settings.sync');
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => server(path, init)));
});

afterEach(() => {
  apiMod.setCodec(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('synced settings in an encrypted library', () => {
  it('are saved encrypted, and open with the key', async () => {
    useSettings.getState().update({ theme: 'dark', sort: 'title', remoteImages: 'ask' });
    await sync.receiveSettings(null);
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ enc: true });
    expect(JSON.stringify(puts)).not.toMatch(/"dark"|"title"|remoteImages/);
    expect(await open(stored)).toMatchObject({ theme: 'dark', sort: 'title', remoteImages: 'ask' });
    // Only synced settings travel: not auto-lock, not text size.
    expect(await open(stored)).not.toHaveProperty('autoLockMinutes');
    expect(await open(stored)).not.toHaveProperty('fontSize');
    expect(stamp()).toEqual({ at: stored!.at, unsent: false });
  });

  it('take another device’s newer save, decrypted, and send this device’s next change encrypted', async () => {
    localStorage.setItem('kb.settings.sync', JSON.stringify({ at: 10, dirty: [] }));
    stored = await sealed({ theme: 'dark', sort: 'title', noteFont: 'serif' }, 50);
    await sync.receiveSettings(stored);
    const s = useSettings.getState();
    expect([s.theme, s.sort, s.noteFont]).toEqual(['dark', 'title', 'serif']);
    expect(puts).toEqual([]);
    useSettings.getState().update({ noteFont: 'mono' });
    await sync.receiveSettings(stored);
    expect(puts).toHaveLength(1);
    expect(JSON.stringify(puts)).not.toMatch(/"dark"|"title"|"mono"/);
    expect(await open(stored)).toMatchObject({ theme: 'dark', sort: 'title', noteFont: 'mono' });
  });

  it('under a key this device doesn’t have aren’t applied, and are replaced with this device’s', async () => {
    useSettings.getState().update({ theme: 'light' });
    localStorage.setItem('kb.settings.sync', JSON.stringify({ at: 10, dirty: [] }));
    stored = await sealed({ theme: 'dark', sort: 'title' }, 50, await newMasterKey());
    await sync.receiveSettings(stored);
    expect(useSettings.getState().theme).toBe('light');
    expect(useSettings.getState().sort).toBe('updated');
    expect(await open(stored)).toMatchObject({ theme: 'light', sort: 'updated' });
  });

  it('moved from a note can’t pass as settings', async () => {
    localStorage.setItem('kb.settings.sync', JSON.stringify({ at: 10, dirty: [] }));
    stored = { at: 50, enc: true, data: await encryptText(key, '{"theme":"dark"}', 'lumen/1/note/note000001/title') };
    await sync.receiveSettings(stored);
    expect(useSettings.getState().theme).toBe('system');
    expect(await open(stored)).toMatchObject({ theme: 'system' });
  });

  it('saved under a key replaced since (as Lumen once could) open through the key kept', async () => {
    const oldKey = await newMasterKey();
    stored = await sealed({ theme: 'dark' }, 50, oldKey);
    apiMod.setCodec(e2ee.createCodec(key, [oldKey]));
    localStorage.setItem('kb.settings.sync', JSON.stringify({ at: 10, dirty: [] }));
    await sync.receiveSettings(stored);
    expect(useSettings.getState().theme).toBe('dark');
  });

  it('wait while the library is locked, then go encrypted once it’s unlocked', async () => {
    apiMod.setCodec(null);
    localStorage.setItem('kb.settings.sync', JSON.stringify({ at: 50, dirty: [] }));
    stored = await sealed({ theme: 'system' }, 50);
    useSettings.getState().update({ theme: 'dark' });
    await sync.receiveSettings(stored);
    expect(puts).toEqual([]);
    expect(stamp().unsent).toBe(true);

    apiMod.setCodec(e2ee.createCodec(key));
    await sync.receiveSettings(stored);
    expect(puts).toHaveLength(1);
    expect(puts[0].enc).toBe(true);
    expect(await open(stored)).toMatchObject({ theme: 'dark' });
  });

  it('arriving unencrypted aren’t taken, and this device’s replace them', async () => {
    useSettings.getState().update({ remoteImages: 'ask' });
    // Nothing changed here since the last sync: another device's newer save would be taken.
    localStorage.setItem('kb.settings.sync', JSON.stringify({ at: 10, dirty: [] }));
    // Not written by Lumen: the server refuses plaintext settings.
    const injected: StoredSettings = { at: 50, enc: false, data: JSON.stringify({ remoteImages: 'load', sort: 'title' }) };
    await sync.receiveSettings(injected);
    expect(useSettings.getState().remoteImages).toBe('ask');
    expect(useSettings.getState().sort).toBe('updated');
    expect(await open(stored)).toMatchObject({ remoteImages: 'ask', sort: 'updated' });
  });
});
