// @vitest-environment jsdom
/**
 * The vault (src/lib/vault.ts): setting up a new library, unlocking a device with the passphrase or the
 * recovery key, changing either, locking (by hand, automatically, or because encryption was set up again
 * with a new key) and signing out of a device. Each "device" here has its own browser storage and
 * IndexedDB, and loading the modules afresh plays a page load; the server is a small stand-in that
 * keeps the keyring the way the Worker does.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Keyring } from '../../src/lib/types';
import { json, NOW, replacedKeyring } from './cov-helpers';

// Few PBKDF2 rounds, so each passphrase costs a millisecond rather than half a second.
vi.mock('../../src/lib/crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/crypto')>()),
  PBKDF2_ITERATIONS: 2000,
}));

/** `hang`: saves on their way never get an answer (a connection that hangs). */
const saver = vi.hoisted(() => ({ flushAll: 0, freezeDrafts: 0, discardAll: 0, hang: false }));
vi.mock('../../src/lib/saver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/saver')>()),
  flushAll: async () => {
    saver.flushAll++;
    if (saver.hang) await new Promise(() => undefined);
  },
  freezeDrafts: () => void saver.freezeDrafts++,
  discardAll: () => void saver.discardAll++,
}));
// Signing out asks first; here the person always says yes.
vi.mock('../../src/lib/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/store')>()),
  confirmDialog: async () => true,
}));

// jsdom has no matchMedia; settings.ts reads the system theme at load.
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;

const PASS = 'correct horse battery staple';

type Vault = typeof import('../../src/lib/vault');
type Api = typeof import('../../src/lib/api');

/** Text this device sealed in browser storage, as it's written while unlocked and as the device locks (localText.ts). */
const SEALED_HERE = /^\u0001sealed:2:/;
type Crypto = typeof import('../../src/lib/crypto');
let local: typeof import('../../src/lib/localText');
let vault: Vault;
let apiMod: Api;
let c: Crypto;

/* ------------------------------------------------------------ the server --- */

const server = {
  keyring: null as Keyring | null,
  nextId: 1,
  offline: false,
  /** Notes the note list has (only whether there are any matters here). */
  notes: [] as Array<{ id: string; enc?: boolean }>,
  /** Set: asking for the keyring waits on it (a server slow to answer). */
  keyringWait: null as Promise<void> | null,
  /** Set: a hostile server answers with this keyring (null: none) whatever it has, even to one put back. */
  lies: undefined as Keyring | null | undefined,
};


async function respond(path: string, init: RequestInit = {}): Promise<Response> {
  if (server.offline) throw new TypeError('Failed to fetch');
  const method = init.method ?? 'GET';
  const url = path.split('?')[0];
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
  if (url === '/api/keyring' && method === 'GET') {
    if (server.keyringWait) await server.keyringWait;
    return json(200, { keyring: server.lies !== undefined ? server.lies : server.keyring });
  }
  if (url === '/api/keyring' && method === 'POST') {
    if (server.lies !== undefined) return json(201, { keyring: server.lies });
    // Only on top of the keyring the app read; the generation never changes.
    if (body.replaces !== (server.keyring?.id ?? null)) return json(409, { error: 'keyring_changed', message: 'Changed on another device.' });
    if ((body.data.gen ?? 0) !== (server.keyring?.data.gen ?? 0)) return json(400, { error: 'bad_keyring', message: 'Out of step.' });
    server.keyring = { id: server.nextId++, created_at: NOW, data: body.data };
    return json(201, { keyring: server.keyring });
  }
  if (url === '/api/bootstrap') return json(200, { me: {}, notes: server.notes, folders: [], serverTime: NOW });
  if (url === '/api/signout') return json(200, { ok: true });
  return json(404, { error: 'not_found', message: 'Not found.' });
}

/* ----------------------------------------------- tabs, page loads, devices --- */

/** BroadcastChannel between Lumen tabs: records what this tab says, and lets a test speak as another tab. */
class FakeChannel {
  static last: FakeChannel | null = null;
  posted: unknown[] = [];
  private listeners: Array<(e: { data: unknown }) => void> = [];
  constructor(public name: string) {
    FakeChannel.last = this;
  }
  postMessage(data: unknown) {
    this.posted.push(data);
  }
  addEventListener(_type: string, fn: (e: { data: unknown }) => void) {
    this.listeners.push(fn);
  }
  removeEventListener(_type: string, fn: (e: { data: unknown }) => void) {
    this.listeners = this.listeners.filter((l) => l !== fn);
  }
  close() {}
  /** A message from another tab. */
  deliver(data: unknown) {
    for (const fn of this.listeners) fn({ data });
  }
}

const nav = { reloads: 0, href: '', replaced: '' };

interface Device {
  storage: Record<string, string>;
  session: Record<string, string>;
  idb: IDBFactory;
}
const devices = new Map<string, Device>();
let here: string | null = null;

function dump(store: Storage): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i)!;
    out[k] = store.getItem(k)!;
  }
  return out;
}

function fill(store: Storage, values: Record<string, string>) {
  store.clear();
  for (const [k, v] of Object.entries(values)) store.setItem(k, v);
}

/** A page load: every module fresh, browser storage as it was. */
async function pageLoad() {
  vi.resetModules();
  apiMod = await import('../../src/lib/api');
  vault = await import('../../src/lib/vault');
  c = await import('../../src/lib/crypto');
  local = await import('../../src/lib/localText');
}

/** Puts this device's storage away and opens Lumen on another (a new one the first time). */
async function openOn(name: string) {
  if (here) {
    const d = devices.get(here)!;
    d.storage = dump(localStorage);
    d.session = dump(sessionStorage);
  }
  let d = devices.get(name);
  if (!d) {
    d = { storage: {}, session: {}, idb: new IDBFactory() };
    devices.set(name, d);
  }
  fill(localStorage, d.storage);
  fill(sessionStorage, d.session);
  vi.stubGlobal('indexedDB', d.idb);
  here = name;
  await pageLoad();
}

/** What this browser's IndexedDB holds for the vault ("master", "older"), or null without the database. */
async function idbVault(): Promise<{ master?: CryptoKey; older?: { older: CryptoKey[] } } | null> {
  const names = (await indexedDB.databases()).map((d) => d.name);
  if (!names.includes('lumen-vault')) return null;
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('lumen-vault', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('keys');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const store = db.transaction('keys', 'readonly').objectStore('keys');
      const m = store.get('master');
      const o = store.get('older');
      o.onsuccess = () => {
        db.close();
        resolve({ master: m.result, older: o.result });
      };
      o.onerror = () => reject(o.error);
    };
  });
}

/** Turns encryption on from the current device; returns the recovery key. */
async function setUp(passphrase = PASS): Promise<string> {
  await vault.initVault();
  const prepared = await vault.prepareSetup(passphrase);
  await prepared.commit();
  return prepared.recoveryKey;
}

/** Text encrypted with the key this device holds now. */
async function sealHere(text: string, context = 'lumen/1/note/n1/content') {
  return c.encryptText(vault.vaultKey()!, text, context);
}

beforeEach(async () => {
  server.keyring = null;
  server.nextId = 1;
  server.offline = false;
  server.notes = [];
  server.keyringWait = null;
  server.lies = undefined;
  saver.flushAll = saver.freezeDrafts = saver.discardAll = 0;
  saver.hang = false;
  nav.reloads = 0;
  nav.href = nav.replaced = '';
  devices.clear();
  here = null;
  vi.stubGlobal('fetch', vi.fn(respond));
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  vi.stubGlobal('location', {
    origin: 'http://localhost',
    protocol: 'http:',
    host: 'localhost',
    pathname: '/',
    search: '',
    hash: '',
    get href() {
      return 'http://localhost/';
    },
    set href(v: string) {
      nav.href = v;
    },
    reload: () => void nav.reloads++,
    replace: (v: string) => void (nav.replaced = v),
  });
  await openOn('laptop');
});

afterEach(() => {
  apiMod.setCodec(null);
  vi.unstubAllGlobals();
});

/* ---------------------------------------------------------------- tests --- */

describe('opening a library', () => {
  /** Holds the server's answer about the keyring until `release` is called. */
  function holdKeyring() {
    let release!: () => void;
    server.keyringWait = new Promise((r) => (release = r));
    return () => {
      server.keyringWait = null;
      release();
    };
  }

  it('waits for the server’s word on the keyring: none asks for the set-up, one for the passphrase', async () => {
    const release = holdKeyring();
    let answered = false;
    const opening = vault.initVault().then((state) => {
      answered = true;
      return state;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(answered).toBe(false);
    release();
    expect(await opening).toBe('off');
    // Encrypted since (here), then locked: the keyring seen here means asking before opening again.
    await setUp();
    await vault.lock();
    await pageLoad();
    const again = holdKeyring();
    let locked = false;
    const reopening = vault.initVault().then((state) => {
      locked = state === 'locked';
      return state;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(locked).toBe(false);
    again();
    expect(await reopening).toBe('locked');
  });
});

describe('setting up a new library', () => {
  it('stores nothing until it’s committed, then saves the keyring and unlocks this device', async () => {
    expect(await vault.initVault()).toBe('off');
    const prepared = await vault.prepareSetup(PASS);
    expect(server.keyring).toBeNull();
    expect(prepared.recoveryKey).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){12}[0-9A-HJKMNP-TV-Z]{4}$/);

    await prepared.commit();
    const data = server.keyring!.data;
    expect(data).toMatchObject({ v: 1, kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 2000 } });
    expect(data.check).toMatch(/^e1:/);
    // Neither secret is in what the server keeps.
    const stored = JSON.stringify(server.keyring);
    expect(stored).not.toContain(PASS);
    expect(stored).not.toContain(prepared.recoveryKey.replace(/-/g, ''));

    expect(vault.useVault.getState().state).toBe('unlocked');
    expect(vault.vaultKey()).not.toBeNull();
    expect(vault.vaultKey()!.extractable).toBe(false);
    expect(apiMod.currentCodec()).not.toBeNull();
    expect(JSON.parse(localStorage.getItem('kb.keyring')!).id).toBe(server.keyring!.id);
    const idb = await idbVault();
    expect(idb?.master).toBeDefined();
    expect(idb?.master?.extractable).toBe(false);
    expect(FakeChannel.last!.posted).toContain('unlock');
  });

  it('opens with both the passphrase and the recovery key it was set up with', async () => {
    const recoveryKey = await setUp();
    const note = await sealHere('my secret');
    const byPass = await vault.keysFromSecret(server.keyring!.data, PASS);
    const byRecovery = await vault.keysFromSecret(server.keyring!.data, recoveryKey);
    expect(await c.decryptText(byPass![0], note, 'lumen/1/note/n1/content')).toBe('my secret');
    expect(await c.decryptText(byRecovery![0], note, 'lumen/1/note/n1/content')).toBe('my secret');
  });

  it('won’t set up a second key when the library was set up from another device', async () => {
    await vault.initVault();
    const late = await vault.prepareSetup('a passphrase of my own');
    await openOn('phone');
    await setUp();
    const first = server.keyring;
    await openOn('laptop');
    await expect(late.commit()).rejects.toThrow(/set up from another device/);
    expect(server.keyring).toBe(first);
    expect(vault.vaultKey()).toBeNull();
  });

  it('won’t set up a key while there are notes, encrypted under one whose keyring has gone missing', async () => {
    await vault.initVault();
    const prepared = await vault.prepareSetup(PASS);
    server.notes = [{ id: 'note00001', enc: true }];
    await expect(prepared.commit()).rejects.toThrow(/can’t find your encryption keyring/);
    expect(server.keyring).toBeNull();
    expect(vault.vaultKey()).toBeNull();
  });

  it('says how to get back to notes that version 1.1.0 saved without encryption', async () => {
    await vault.initVault();
    const prepared = await vault.prepareSetup(PASS);
    server.notes = [{ id: 'note00001', enc: false }];
    await expect(prepared.commit()).rejects.toThrow(/deploy version 1\.1\.0 again, download a backup/);
    expect(server.keyring).toBeNull();
  });

});

describe('unlocking a device', () => {
  it('with the passphrase: text encrypted on another device opens here', async () => {
    await setUp();
    const note = await sealHere('written on the laptop');
    await openOn('phone');
    expect(await vault.initVault()).toBe('locked');
    expect(vault.vaultKey()).toBeNull();
    await vault.unlockWithPassphrase(PASS);
    expect(vault.useVault.getState().state).toBe('unlocked');
    expect(await c.decryptText(vault.vaultKey()!, note, 'lumen/1/note/n1/content')).toBe('written on the laptop');
  });

  it('asks the browser to keep what this device stores, once it’s unlocked (not before, and not again once kept)', async () => {
    let kept = false;
    const persist = vi.fn(async () => (kept = true));
    vi.stubGlobal('navigator', { ...navigator, storage: { persisted: async () => kept, persist } });
    await vault.initVault();
    expect(persist).not.toHaveBeenCalled();
    await setUp();
    await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(1));
    await vault.lock();
    await pageLoad();
    await vault.initVault();
    await vault.unlockWithPassphrase(PASS);
    await new Promise((r) => setTimeout(r, 0));
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('stays unlocked across page loads without asking again, holding the key only in non-extractable form', async () => {
    await setUp();
    const note = await sealHere('still here');
    await pageLoad();
    expect(await vault.initVault()).toBe('unlocked');
    const key = vault.vaultKey()!;
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
    expect(await c.decryptText(key, note, 'lumen/1/note/n1/content')).toBe('still here');
  });

  it('accepts the passphrase however its accented letters were typed', async () => {
    await setUp('café crème brûlée');
    await openOn('phone');
    await vault.initVault();
    await vault.unlockWithPassphrase('café crème brûlée'.normalize('NFD'));
    expect(vault.vaultKey()).not.toBeNull();
  });

  it('refuses a wrong passphrase and stays locked, keeping nothing', async () => {
    await setUp();
    await openOn('phone');
    await vault.initVault();
    await expect(vault.unlockWithPassphrase('correct horse battery stapler')).rejects.toThrow(/didn’t unlock/);
    // The passphrase is used exactly as it was set.
    await expect(vault.unlockWithPassphrase(` ${PASS}`)).rejects.toThrow(/didn’t unlock/);
    expect(vault.vaultKey()).toBeNull();
    expect(apiMod.currentCodec()).toBeNull();
    expect(vault.useVault.getState().state).toBe('locked');
    expect((await idbVault())?.master).toBeUndefined();
  });

  it('with the recovery key, written any which way, setting a new passphrase in place of the old one', async () => {
    const recoveryKey = await setUp();
    const note = await sealHere('recovered');
    await openOn('phone');
    await vault.initVault();
    await vault.recoverWithKey(` ${recoveryKey.toLowerCase().replace(/-/g, ' ')} `, 'a brand new passphrase');
    expect(await c.decryptText(vault.vaultKey()!, note, 'lumen/1/note/n1/content')).toBe('recovered');

    await openOn('tablet');
    await vault.initVault();
    await expect(vault.unlockWithPassphrase(PASS)).rejects.toThrow(/didn’t unlock/);
    await vault.unlockWithPassphrase('a brand new passphrase');
    expect(await c.decryptText(vault.vaultKey()!, note, 'lumen/1/note/n1/content')).toBe('recovered');
  });

  it('refuses a wrong or malformed recovery key without changing the passphrase', async () => {
    await setUp();
    const before = server.keyring;
    await openOn('phone');
    await vault.initVault();
    await expect(vault.recoverWithKey(c.formatRecoveryKey(c.randomBytes(32)), 'new one')).rejects.toThrow(/didn’t unlock/);
    await expect(vault.recoverWithKey('not a recovery key', 'new one')).rejects.toThrow(/isn’t a recovery key/);
    expect(server.keyring).toBe(before);
    expect(vault.vaultKey()).toBeNull();
    await vault.unlockWithPassphrase(PASS);
  });

  it('asks to connect when this device has never seen the keyring', async () => {
    await setUp();
    await openOn('phone');
    server.offline = true;
    expect(await vault.initVault()).toBe('off');
    await expect(vault.unlockWithPassphrase(PASS)).rejects.toThrow(/Connect to the internet/);
  });

  it('unlocks offline from this device’s copy of the keyring once it has seen it', async () => {
    await setUp();
    await openOn('phone');
    await vault.initVault();
    await vault.unlockWithPassphrase(PASS);
    await vault.lock();
    await pageLoad();
    server.offline = true;
    expect(await vault.initVault()).toBe('locked');
    await vault.unlockWithPassphrase(PASS);
    expect(vault.vaultKey()).not.toBeNull();
  });

  // Known limitation (README, "Forgot the passphrase?"): a copy of the keyring from before a change still opens.
  it('opens with the old passphrase on a device that has been offline since the passphrase was changed', async () => {
    await setUp();
    await openOn('phone');
    await vault.initVault();
    await vault.unlockWithPassphrase(PASS);
    await vault.lock();
    await openOn('laptop');
    await pageLoad();
    await vault.initVault();
    await vault.changePassphrase(PASS, 'the new passphrase');
    await openOn('phone');
    server.offline = true;
    await vault.initVault();
    await vault.unlockWithPassphrase(PASS);
    expect(vault.vaultKey()).not.toBeNull();
    // Back online, the old passphrase opens nothing.
    await vault.lock();
    await pageLoad();
    server.offline = false;
    await vault.initVault();
    await expect(vault.unlockWithPassphrase(PASS)).rejects.toThrow(/didn’t unlock/);
  });
});

describe('changing the passphrase', () => {
  it('needs the current one, keeps the same key, and the old passphrase stops working', async () => {
    const recoveryKey = await setUp();
    const note = await sealHere('unchanged');
    const before = server.keyring!.data;
    await expect(vault.changePassphrase('not it', 'next passphrase')).rejects.toThrow(/current passphrase isn’t right/);
    expect(server.keyring!.data).toBe(before);

    await vault.changePassphrase(PASS, 'next passphrase');
    const after = server.keyring!.data;
    expect(after.kdf.salt).not.toBe(before.kdf.salt);
    expect(after.pass).not.toEqual(before.pass);
    expect([after.recovery, after.check, after.gen, after.prev]).toEqual([before.recovery, before.check, before.gen, before.prev]);
    // This device carries on, with its copy of the keyring up to date.
    expect(vault.vaultKey()).not.toBeNull();
    expect(JSON.parse(localStorage.getItem('kb.keyring')!).data.pass).toEqual(after.pass);

    expect(await vault.keysFromSecret(after, PASS)).toBeNull();
    const keys = await vault.keysFromSecret(after, 'next passphrase');
    expect(await c.decryptText(keys![0], note, 'lumen/1/note/n1/content')).toBe('unchanged');
    // The recovery key still works.
    expect(await vault.keysFromSecret(after, recoveryKey)).not.toBeNull();
  });

  it('is refused offline', async () => {
    await setUp();
    server.offline = true;
    await expect(vault.changePassphrase(PASS, 'next')).rejects.toThrow(/Connect to the internet/);
  });
});

describe('a new recovery key', () => {
  it('needs the passphrase and replaces the old one, which then opens nothing', async () => {
    const oldRecovery = await setUp();
    const note = await sealHere('safe');
    await expect(vault.prepareRecoveryKey('wrong')).rejects.toThrow(/isn’t right/);
    const prepared = await vault.prepareRecoveryKey(PASS);
    const newRecovery = prepared.recoveryKey;
    expect(newRecovery).not.toBe(oldRecovery);
    expect(c.parseRecoveryKey(newRecovery)).not.toBeNull();
    await prepared.commit();

    await openOn('phone');
    await vault.initVault();
    await expect(vault.recoverWithKey(oldRecovery, 'another')).rejects.toThrow(/didn’t unlock/);
    await vault.recoverWithKey(newRecovery, 'another');
    expect(await c.decryptText(vault.vaultKey()!, note, 'lumen/1/note/n1/content')).toBe('safe');
  });

  // Shown before it's saved: Settings closed (or the tab gone) before the person says it's kept leaves the old one working.
  it('changes nothing until it’s committed, so the current one keeps working meanwhile', async () => {
    const oldRecovery = await setUp();
    const before = server.keyring;
    const prepared = await vault.prepareRecoveryKey(PASS);
    expect(server.keyring).toBe(before);
    expect(await vault.keysFromSecret(server.keyring!.data, oldRecovery)).not.toBeNull();
    expect(await vault.keysFromSecret(server.keyring!.data, prepared.recoveryKey)).toBeNull();
    await prepared.commit();
    expect(await vault.keysFromSecret(server.keyring!.data, oldRecovery)).toBeNull();
    expect(await vault.keysFromSecret(server.keyring!.data, prepared.recoveryKey)).not.toBeNull();
    // The passphrase and everything else are as they were.
    expect({ ...server.keyring!.data, recovery: null }).toEqual({ ...before!.data, recovery: null });
  });

  it('isn’t saved over encryption settings changed meanwhile on another device, and says so', async () => {
    const oldRecovery = await setUp();
    const prepared = await vault.prepareRecoveryKey(PASS);
    await vault.changePassphrase(PASS, 'changed elsewhere meanwhile');
    const changed = server.keyring;
    await expect(prepared.commit()).rejects.toThrow(/changed on another device meanwhile, so this recovery key wasn’t saved/);
    expect(server.keyring).toBe(changed);
    expect(await vault.keysFromSecret(server.keyring!.data, oldRecovery)).not.toBeNull();
    expect(await vault.keysFromSecret(server.keyring!.data, 'changed elsewhere meanwhile')).not.toBeNull();
  });
});

describe('locking', () => {
  it('removes the key from memory and this browser, and encrypts text kept here', async () => {
    await setUp();
    localStorage.setItem('kb.draft.n1', JSON.stringify({ content: 'unsent secret words', baseVersion: 1 }));
    localStorage.setItem('kb.capture', 'buy a ring');
    localStorage.setItem('kb.settings', JSON.stringify({ theme: 'dark' }));
    sessionStorage.setItem('kb.filter', JSON.stringify({ kind: 'tag', tag: 'divorce' }));
    await vault.lock();

    expect(vault.vaultKey()).toBeNull();
    expect(vault.deviceKeys()).toEqual([]);
    expect(await idbVault()).toEqual({ master: undefined, older: undefined });
    expect(saver.flushAll).toBe(1);
    expect(saver.freezeDrafts).toBe(1);
    for (const k of ['kb.draft.n1', 'kb.capture']) {
      expect(localStorage.getItem(k)).toMatch(SEALED_HERE);
    }
    expect(JSON.stringify(dump(localStorage))).not.toMatch(/unsent secret|buy a ring/);
    // Nor through what reads it: its key went with the lock.
    expect(local.readLocalText('kb.draft.n1')).toBeNull();
    expect(localStorage.getItem('kb.settings')).toBe(JSON.stringify({ theme: 'dark' }));
    expect(sessionStorage.getItem('kb.filter')).toBeNull();
    expect(FakeChannel.last!.posted).toContain('lock');
    expect(nav.reloads).toBe(1);

    // After the reload: locked, and unlocking gives the text back.
    await pageLoad();
    expect(await vault.initVault()).toBe('locked');
    await vault.unlockWithPassphrase(PASS);
    expect(JSON.parse(local.readLocalText('kb.draft.n1')!).content).toBe('unsent secret words');
    expect((await import('../../src/lib/capture')).readCapture()).toBe('buy a ring');
  });

  it('first lets what’s only in memory be kept (a drawing’s latest strokes), then lets nothing be written in the clear', async () => {
    await setUp();
    let asked = 0;
    vault.onBeforeLocalSeal(() => {
      asked++;
      localStorage.setItem('kb.drawing-backup', JSON.stringify({ scene: 'map to the treasure' }));
    });
    expect(vault.localTextSealed()).toBe(false);
    await vault.lock();
    expect(asked).toBe(1);
    expect(localStorage.getItem('kb.drawing-backup')).toMatch(SEALED_HERE);
    expect(JSON.stringify(dump(localStorage))).not.toContain('treasure');
    // The page is reloading to the unlock screen: its pagehide must find writing closed.
    expect(vault.localTextSealed()).toBe(true);
  });

  it('binds each piece of text kept here to where it was kept', async () => {
    await setUp();
    localStorage.setItem('kb.draft.n1', '{"content":"one"}');
    localStorage.setItem('kb.draft.n2', '{"content":"two"}');
    await vault.lock();
    const [one, two] = [localStorage.getItem('kb.draft.n1')!, localStorage.getItem('kb.draft.n2')!];
    localStorage.setItem('kb.draft.n1', two);
    localStorage.setItem('kb.draft.n2', one);
    await pageLoad();
    await vault.initVault();
    await vault.unlockWithPassphrase(PASS);
    // Swapped while locked: neither opens as the other note's.
    expect(localStorage.getItem('kb.draft.n1')).toBe(two);
    expect(localStorage.getItem('kb.draft.n2')).toBe(one);
  });

  it('encrypts text in the capture box that happens to start like ciphertext', async () => {
    await setUp();
    localStorage.setItem('kb.capture', 'e1: castle kingside, then push the h-pawn');
    await vault.lock();
    expect(localStorage.getItem('kb.capture')).not.toContain('castle kingside');
    await pageLoad();
    await vault.initVault();
    await vault.unlockWithPassphrase(PASS);
    expect((await import('../../src/lib/capture')).readCapture()).toBe('e1: castle kingside, then push the h-pawn');
  });

  it('opens what an earlier version sealed as it locked, marked or from before the marker', async () => {
    await setUp();
    const marked = `\u0001sealed:${await sealHere(JSON.stringify({ content: 'locked by an older Lumen' }), 'lumen/1/local/kb.draft.n1')}`;
    const bare = await sealHere(JSON.stringify({ content: 'from before the marker' }), 'lumen/1/local/kb.draft.n2');
    await vault.lock();
    // As an earlier version left this browser's storage as it locked.
    localStorage.setItem('kb.draft.n1', marked);
    localStorage.setItem('kb.draft.n2', bare);
    await pageLoad();
    expect(await vault.initVault()).toBe('locked');
    expect([localStorage.getItem('kb.draft.n1'), localStorage.getItem('kb.draft.n2')]).toEqual([marked, bare]);
    await vault.unlockWithPassphrase(PASS);
    expect(JSON.parse(local.readLocalText('kb.draft.n1')!).content).toBe('locked by an older Lumen');
    expect(JSON.parse(local.readLocalText('kb.draft.n2')!).content).toBe('from before the marker');
    // Kept from now on as text is written here.
    expect(localStorage.getItem('kb.draft.n1')).toMatch(SEALED_HERE);
    expect(localStorage.getItem('kb.draft.n2')).toMatch(SEALED_HERE);
  });

  it('removes what it can’t encrypt at all rather than leave it readable, and locks all the same', async () => {
    await setUp();
    localStorage.setItem('kb.draft.n1', JSON.stringify({ content: 'unsent secret words' }));
    const fails = vi.spyOn(crypto.subtle, 'encrypt').mockRejectedValue(new Error('no encryption here'));
    try {
      await vault.lock();
    } finally {
      fails.mockRestore();
    }
    expect(localStorage.getItem('kb.draft.n1')).toBeNull();
    expect(vault.vaultKey()).toBeNull();
    expect(nav.reloads).toBe(1);
  });

  it('follows a lock in another tab, without announcing it again', async () => {
    await setUp();
    const channel = FakeChannel.last!;
    channel.posted.length = 0;
    channel.deliver('lock');
    await vi.waitFor(() => expect(vault.vaultKey()).toBeNull());
    await vi.waitFor(() => expect(nav.reloads).toBe(1));
    expect(channel.posted).not.toContain('lock');
  });

  it('picks up an unlock made in another tab', async () => {
    await setUp();
    await pageLoad();
    // This tab hasn't got the key in memory yet (it loaded while the other tab was locked).
    vi.stubGlobal('indexedDB', new IDBFactory());
    await vault.initVault();
    expect(vault.useVault.getState().state).toBe('locked');
    vi.stubGlobal('indexedDB', devices.get('laptop')!.idb);
    FakeChannel.last!.deliver('unlock');
    await vi.waitFor(() => expect(vault.vaultKey()).not.toBeNull());
  });

  // A hanging connection mustn't keep decrypted notes on screen, or other tabs unlocked, for a minute.
  it('hides the notes and tells other tabs at once, then waits only a moment for edits on their way', async () => {
    await setUp();
    localStorage.setItem('kb.draft.n1', JSON.stringify({ content: 'typed on a train', baseVersion: 1 }));
    saver.hang = true;
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const locked = vault.lock();
      expect(vault.useVault.getState().state).toBe('checking');
      expect(FakeChannel.last!.posted).toContain('lock');
      // Asked a second time meanwhile (the auto-lock check, another click): the same lock.
      await vault.lock();
      for (let i = 0; i < 200 && saver.flushAll === 0; i++) await new Promise((r) => setImmediate(r));
      expect(saver.flushAll).toBe(1);
      expect(nav.reloads).toBe(0);
      await vi.advanceTimersByTimeAsync(2000);
      await locked;
    } finally {
      vi.useRealTimers();
    }
    expect(saver.freezeDrafts).toBe(1);
    expect(localStorage.getItem('kb.draft.n1')).toMatch(SEALED_HERE);
    expect(vault.vaultKey()).toBeNull();
    expect((await idbVault())?.master).toBeUndefined();
    expect(nav.reloads).toBe(1);
  });

  it('a tab opened while another is locking finds no key to take', async () => {
    await setUp();
    expect((await idbVault())?.master).toBeDefined();
    saver.hang = true;
    const locking = vault.lock();
    // Still sending the last edits; a new tab never hears 'lock', so the key must already be gone.
    await vi.waitFor(async () => expect((await idbVault())?.master).toBeUndefined());
    const tab = vault;
    await pageLoad();
    expect(await vault.initVault()).toBe('locked');
    await tab.lock();
    await locking;
  });
});

describe('locking when this browser’s storage is nearly full', () => {
  /** From now on storage holds only `room` more characters (keys and values, as browsers count them). */
  function leaveRoom(room: number) {
    const used = () => {
      let n = 0;
      for (let i = 0; i < localStorage.length; i++) n += localStorage.key(i)!.length + localStorage.getItem(localStorage.key(i)!)!.length;
      return n;
    };
    const limit = used() + room;
    const setItem = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      const old = this.getItem(k);
      if (used() - (old === null ? 0 : k.length + old.length) + k.length + v.length > limit) {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      }
      setItem.call(this, k, v);
    });
  }

  it('makes room by dropping the drawing’s crash copy, keeps the unsent edits encrypted, says so, and locks', async () => {
    await setUp();
    // Chinese text: sealed, it takes about 1.6 times the room.
    const text = '会议记录'.repeat(1000);
    localStorage.setItem('kb.draft.n1', JSON.stringify({ content: text, baseVersion: 1 }));
    localStorage.setItem('kb.drawing-backup', JSON.stringify({ scene: 'x'.repeat(30_000) }));
    const full = leaveRoom(1000);
    try {
      await vault.lock();
    } finally {
      full.mockRestore();
    }
    expect(localStorage.getItem('kb.draft.n1')).toMatch(SEALED_HERE);
    expect(localStorage.getItem('kb.drawing-backup')).toBeNull();
    expect(vault.vaultKey()).toBeNull();
    expect((await idbVault())?.master).toBeUndefined();
    expect(nav.reloads).toBe(1);

    await pageLoad();
    expect(await vault.initVault()).toBe('locked');
    expect(vault.takeLockNotice()).toBe('This browser’s storage was full when Lumen locked, so some edits that hadn’t been saved yet couldn’t be kept.');
    expect(vault.takeLockNotice()).toBeNull();
    await vault.unlockWithPassphrase(PASS);
    expect(JSON.parse(local.readLocalText('kb.draft.n1')!).content).toBe(text);
  });

  it('removes what still can’t be kept encrypted rather than leave it readable, and locks all the same', async () => {
    await setUp();
    // Chinese, with nothing in it to leave out: sealed, it takes more room than it does now.
    localStorage.setItem('kb.draft.n1', JSON.stringify({ content: '秘密计划'.repeat(400), baseVersion: 1 }));
    localStorage.setItem('kb.capture', 'a short thought');
    const full = leaveRoom(500);
    try {
      await vault.lock();
    } finally {
      full.mockRestore();
    }
    expect(localStorage.getItem('kb.draft.n1')).toBeNull();
    // Removing that made room for the rest.
    expect(localStorage.getItem('kb.capture')).toMatch(SEALED_HERE);
    expect(JSON.stringify(dump(localStorage))).not.toMatch(/秘密计划|short thought/);
    expect(vault.vaultKey()).toBeNull();
    expect((await idbVault())?.master).toBeUndefined();
    expect(FakeChannel.last!.posted).toContain('lock');
    expect(nav.reloads).toBe(1);
    await pageLoad();
    await vault.initVault();
    expect(vault.takeLockNotice()).toMatch(/storage was full when Lumen locked/);
  });

  it('gives a note only this device has the room first, made by dropping copies other drafts keep only to merge with', async () => {
    await setUp();
    // Chinese: sealed, it takes more room than it does now.
    const made = { title: 'Made offline', content: '只在这里'.repeat(300), baseVersion: 0, at: 1, create: { folder_id: null, tags: [], pinned: false, created_at: 1 } };
    const edited = { title: 'T', content: 'my edit', baseVersion: 3, at: 1, base: { title: 'T', content: 'the old text '.repeat(400) } };
    // Listed first, so it would be encrypted first if it weren't for the order.
    localStorage.setItem('kb.draft.n2~tabB', JSON.stringify(edited));
    localStorage.setItem('kb.draft.n1~tabA', JSON.stringify(made));
    const full = leaveRoom(200);
    try {
      await vault.lock();
    } finally {
      full.mockRestore();
    }
    expect(localStorage.getItem('kb.draft.n1~tabA')).toMatch(SEALED_HERE);
    expect(localStorage.getItem('kb.draft.n2~tabB')).toMatch(SEALED_HERE);
    await pageLoad();
    await vault.initVault();
    // Every edit was kept.
    expect(vault.takeLockNotice()).toBeNull();
    await vault.unlockWithPassphrase(PASS);
    expect(JSON.parse(local.readLocalText('kb.draft.n1~tabA')!)).toEqual(made);
    const kept = JSON.parse(local.readLocalText('kb.draft.n2~tabB')!);
    expect(kept).toEqual({ title: 'T', content: 'my edit', baseVersion: 3, at: 1 });
  });

  it('when only one draft can be kept, keeps the note only this device has', async () => {
    await setUp();
    // Both Chinese: sealed, each takes more room than it does now, and there's room for one.
    const made = { title: 'Made offline', content: '只在这里'.repeat(300), baseVersion: 0, at: 1, create: { folder_id: null, tags: [], pinned: false, created_at: 1 } };
    // Nothing in it to leave out, and listed first.
    localStorage.setItem('kb.draft.n2', JSON.stringify({ title: 'T', content: '一处编辑'.repeat(300), baseVersion: 3, at: 1 }));
    localStorage.setItem('kb.draft.n1~tabA', JSON.stringify(made));
    const full = leaveRoom(1000);
    try {
      await vault.lock();
    } finally {
      full.mockRestore();
    }
    expect(localStorage.getItem('kb.draft.n1~tabA')).toMatch(SEALED_HERE);
    expect(localStorage.getItem('kb.draft.n2')).toBeNull();
    await pageLoad();
    await vault.initVault();
    expect(vault.takeLockNotice()).toMatch(/storage was full/);
    await vault.unlockWithPassphrase(PASS);
    expect(JSON.parse(local.readLocalText('kb.draft.n1~tabA')!)).toEqual(made);
  });

  it('keeps a draft too large to encrypt whole without the copy it keeps only to merge with, rather than not at all', async () => {
    await setUp();
    const draft = { title: 'T', content: '会议'.repeat(200), baseVersion: 3, at: 1, base: { title: 'T', content: '旧文本'.repeat(1000) } };
    localStorage.setItem('kb.draft.n1', JSON.stringify(draft));
    const full = leaveRoom(100);
    try {
      await vault.lock();
    } finally {
      full.mockRestore();
    }
    expect(localStorage.getItem('kb.draft.n1')).toMatch(SEALED_HERE);
    await pageLoad();
    await vault.initVault();
    expect(vault.takeLockNotice()).toBeNull();
    await vault.unlockWithPassphrase(PASS);
    expect(JSON.parse(local.readLocalText('kb.draft.n1')!)).toEqual({ title: 'T', content: '会议'.repeat(200), baseVersion: 3, at: 1 });
  });

  it('locking automatically at the start, the same', async () => {
    localStorage.setItem('kb.settings', JSON.stringify({ autoLockMinutes: 5 }));
    await pageLoad();
    await setUp();
    localStorage.setItem('kb.draft.n1', JSON.stringify({ content: '留在这里'.repeat(300) }));
    localStorage.setItem('kb.vault.active', String(Date.now() - 6 * 60_000));
    await pageLoad();
    const full = leaveRoom(200);
    try {
      expect(await vault.initVault()).toBe('locked');
    } finally {
      full.mockRestore();
    }
    expect(localStorage.getItem('kb.draft.n1')).toBeNull();
    expect(JSON.stringify(dump(localStorage))).not.toContain('留在这里');
    expect((await idbVault())?.master).toBeUndefined();
    expect(vault.takeLockNotice()).toMatch(/storage was full/);
  });
});

describe('locking automatically', () => {
  async function useAutoLock(minutes: number, idleMinutes: number) {
    localStorage.setItem('kb.settings', JSON.stringify({ autoLockMinutes: minutes }));
    await pageLoad();
    await setUp();
    localStorage.setItem('kb.draft.n1', JSON.stringify({ content: 'left behind' }));
    localStorage.setItem('kb.vault.active', String(Date.now() - idleMinutes * 60_000));
    await pageLoad();
  }

  it('locks when Lumen opens after the chosen time without use, encrypting what was left in this browser', async () => {
    await useAutoLock(5, 6);
    expect(await vault.initVault()).toBe('locked');
    expect(vault.vaultKey()).toBeNull();
    expect(apiMod.currentCodec()).toBeNull();
    expect((await idbVault())?.master).toBeUndefined();
    expect(localStorage.getItem('kb.draft.n1')).toMatch(SEALED_HERE);
    expect(vault.localTextSealed()).toBe(true);
    await vault.unlockWithPassphrase(PASS);
    expect(JSON.parse(local.readLocalText('kb.draft.n1')!).content).toBe('left behind');
    // Unlocked again without a reload: the crash copies may be written once more.
    expect(vault.localTextSealed()).toBe(false);
  });

  it('found due at the start, tells other Lumen tabs to lock too, as Lock now does', async () => {
    await useAutoLock(5, 6);
    expect(FakeChannel.last!.posted).not.toContain('lock');
    expect(await vault.initVault()).toBe('locked');
    expect(FakeChannel.last!.posted).toContain('lock');
  });

  it('at the start also drops the note list’s filter kept for the tab, as locking by hand does', async () => {
    await useAutoLock(5, 6);
    sessionStorage.setItem('kb.filter', JSON.stringify({ kind: 'tag', tag: 'divorce-lawyer' }));
    expect(await vault.initVault()).toBe('locked');
    expect(sessionStorage.getItem('kb.filter')).toBeNull();
  });

  it('stays unlocked within the time, and when it’s off', async () => {
    await useAutoLock(5, 4);
    expect(await vault.initVault()).toBe('unlocked');
    localStorage.setItem('kb.settings', JSON.stringify({ autoLockMinutes: 0 }));
    localStorage.setItem('kb.vault.active', String(Date.now() - 10 * 24 * 60 * 60_000));
    await pageLoad();
    expect(await vault.initVault()).toBe('unlocked');
  });

  it('locks a tab left open past the time', async () => {
    vi.useFakeTimers({ toFake: ['setInterval'] });
    try {
      localStorage.setItem('kb.settings', JSON.stringify({ autoLockMinutes: 1 }));
      await pageLoad();
      await setUp();
      localStorage.setItem('kb.vault.active', String(Date.now() - 2 * 60_000));
      vi.advanceTimersByTime(30_000);
      await vi.waitFor(() => expect(vault.vaultKey()).toBeNull());
      await vi.waitFor(async () => expect((await idbVault())?.master).toBeUndefined());
      expect(nav.reloads).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('locks on the first touch after the device slept past the time, before the timer has had a chance to', async () => {
    vi.useFakeTimers({ toFake: ['setInterval'] });
    const clock = vi.spyOn(Date, 'now');
    // Pages from earlier tests still listen on this window (and would record the touch first): only this page's is fired.
    const listening = vi.spyOn(window, 'addEventListener');
    try {
      localStorage.setItem('kb.settings', JSON.stringify({ autoLockMinutes: 1 }));
      await pageLoad();
      await setUp();
      const touched = listening.mock.calls.find(([type]) => type === 'pointerdown')![1] as EventListener;
      // Asleep for two minutes: the clock moved on, the timer never ran.
      clock.mockReturnValue(Date.now() + 2 * 60_000);
      touched(new Event('pointerdown'));
      await vi.waitFor(() => expect(vault.vaultKey()).toBeNull());
      expect(nav.reloads).toBe(1);
    } finally {
      listening.mockRestore();
      clock.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('when encryption was set up again with a new key on another device', () => {
  it('a device holding the old key locks at its next start without sending, keeping its unsent edits sealed', async () => {
    await setUp();
    await openOn('phone');
    await vault.initVault();
    await vault.unlockWithPassphrase(PASS);
    localStorage.setItem('kb.draft.n1', JSON.stringify({ content: 'phone edit' }));

    // The keyring gone from the server, and encryption set up afresh from a new device.
    server.keyring = null;
    await openOn('tablet');
    await setUp();

    await openOn('phone');
    // Unlocked straight away from this browser's key, then the check against the keyring locks it.
    expect(await vault.initVault()).toBe('unlocked');
    await vi.waitFor(() => expect(nav.reloads).toBe(1));
    expect(vault.vaultKey()).toBeNull();
    expect((await idbVault())?.master).toBeUndefined();
    expect(saver).toMatchObject({ flushAll: 0, freezeDrafts: 1 });
    expect(localStorage.getItem('kb.draft.n1')).toMatch(SEALED_HERE);
    await pageLoad();
    expect(await vault.initVault()).toBe('locked');
  });
});

describe('a keyring from when Lumen could replace the key', () => {
  /** The keyring on the server as "Replace key" left it; returns its recovery key. */
  async function replaced(): Promise<string> {
    const next = await replacedKeyring(server.keyring!.data, PASS);
    server.keyring = { id: server.nextId++, created_at: NOW, data: next.data };
    return next.recoveryKey;
  }

  /** This device locked, then unlocked again with the passphrase, onto the keyring's current key. */
  async function unlockAgain() {
    await vault.lock();
    await pageLoad();
    await vault.initVault();
    await vault.unlockWithPassphrase(PASS);
  }

  it('opens every earlier key, with the passphrase or the recovery key, on any device and across page loads', async () => {
    const firstRecovery = await setUp();
    const gen0 = await sealHere('generation 0');
    await replaced();
    await unlockAgain();
    const gen1 = await sealHere('generation 1');
    const recovery = await replaced();
    expect(server.keyring!.data.prev).toHaveLength(2);

    // The old recovery key opens nothing current; the new one, and the passphrase, open all three keys.
    expect(await vault.keysFromSecret(server.keyring!.data, firstRecovery)).toBeNull();
    for (const secret of [PASS, recovery]) {
      const keys = (await vault.keysFromSecret(server.keyring!.data, secret))!;
      expect(keys).toHaveLength(3);
      expect(await c.decryptText(keys[2], gen0, 'lumen/1/note/n1/content')).toBe('generation 0');
      expect(await c.decryptText(keys[1], gen1, 'lumen/1/note/n1/content')).toBe('generation 1');
    }

    // Another device unlocking now gets every key, in non-extractable form.
    await openOn('phone');
    await vault.initVault();
    await vault.unlockWithPassphrase(PASS);
    const keys = vault.deviceKeys();
    expect(keys).toHaveLength(3);
    expect(keys.every((k) => !k.extractable)).toBe(true);
    expect(await c.decryptText(keys[2], gen0, 'lumen/1/note/n1/content')).toBe('generation 0');
    // And keeps them across a page load.
    await pageLoad();
    await vault.initVault();
    expect(vault.deviceKeys()).toHaveLength(3);

    // A new passphrase and a new recovery key keep the generation and every earlier key.
    await vault.changePassphrase(PASS, 'another passphrase here');
    await (await vault.prepareRecoveryKey('another passphrase here')).commit();
    expect(server.keyring!.data.gen).toBe(2);
    expect(await vault.keysFromSecret(server.keyring!.data, 'another passphrase here')).toHaveLength(3);
  });

  it('never takes a server’s word that the keyring is gone, or older than the one this device has seen', async () => {
    await setUp();
    const before = server.keyring!;
    await replaced();
    await unlockAgain();
    const seen = localStorage.getItem('kb.keyring');
    expect(JSON.parse(seen!).data.gen).toBe(1);
    for (const answer of [null, before]) {
      server.lies = answer;
      await vault.lock();
      await pageLoad();
      // Still knows it encrypts, and still on the newer key: an older keyring's key isn't taken up again.
      expect(await vault.initVault()).toBe('locked');
      expect(localStorage.getItem('kb.keyring')).toBe(seen);
      await vault.unlockWithPassphrase(PASS);
      expect(vault.deviceKeys()).toHaveLength(2);
      await expect(vault.changePassphrase(PASS, 'another passphrase here')).rejects.toThrow(/Connect to the internet/);
    }
  });
});

describe('a keyring missing from the server', () => {
  it('is put back from this device’s copy, rather than encryption being turned off', async () => {
    await setUp();
    const copy = server.keyring!.data;
    await vault.lock();
    server.keyring = null;
    await pageLoad();
    expect(await vault.initVault()).toBe('locked');
    expect(server.keyring!.data).toEqual(copy);
    await vault.unlockWithPassphrase(PASS);
  });
});

describe('signing out of the device', () => {
  it('removes the key, the device markers and every copy kept here, except appearance settings', async () => {
    await setUp();
    localStorage.setItem('kb.draft.n1', '{"content":"x"}');
    localStorage.setItem('kb.settings', '{"theme":"dark"}');
    localStorage.setItem('other-site-thing', 'kept');
    sessionStorage.setItem('kb.filter', '{}');
    // The on-device copy of the notes.
    await new Promise<void>((resolve) => {
      const req = indexedDB.open('lumen-notes', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('notes', { keyPath: 'id' });
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
    });
    const { signOutOfDevice } = await import('../../src/lib/signout');
    await signOutOfDevice(true);

    expect(vault.vaultKey()).toBeNull();
    expect(apiMod.currentCodec()).toBeNull();
    expect((await indexedDB.databases()).map((d) => d.name)).toEqual([]);
    expect(dump(localStorage)).toEqual({ 'kb.settings': '{"theme":"dark"}', 'other-site-thing': 'kept' });
    expect(dump(sessionStorage)).toEqual({});
    // Other tabs leave too, before the storage they share is cleared.
    expect(FakeChannel.last!.posted).toContainEqual({ signout: '/' });
    expect(nav.href).toBe('/');

    // Signed back in: the passphrase is needed again.
    await pageLoad();
    expect(await vault.initVault()).toBe('locked');
  });

  it('in another tab: this one drops its key and leaves without sending anything', async () => {
    await setUp();
    FakeChannel.last!.deliver({ signout: '/cdn-cgi/access/logout' });
    await vi.waitFor(() => expect(nav.replaced).toBe('/cdn-cgi/access/logout'));
    expect(vault.vaultKey()).toBeNull();
    expect(apiMod.currentCodec()).toBeNull();
    expect(saver.discardAll).toBe(1);
    // Gone before it leaves: reloaded ahead of the signing-out tab's own clean-up, it must not open unlocked.
    expect(await idbVault()).toBeNull();
  });

  it('ignores a sign-out message naming somewhere else to go', async () => {
    await setUp();
    FakeChannel.last!.deliver({ signout: 'https://evil.example/' });
    await new Promise((r) => setTimeout(r, 10));
    expect(nav.replaced).toBe('');
    expect(vault.vaultKey()).not.toBeNull();
  });
});

describe('text kept in this browser while unlocked', () => {
  it('left readable by an earlier version of Lumen is sealed as it opens, and still read', async () => {
    await setUp();
    localStorage.setItem('kb.draft.n1~tab', JSON.stringify({ content: 'from before' }));
    localStorage.setItem('kb.drawing-backup.d1', JSON.stringify({ scene: 'treasure map' }));
    await pageLoad();
    expect(await vault.initVault()).toBe('unlocked');
    expect(JSON.stringify(dump(localStorage))).not.toMatch(/from before|treasure/);
    expect(JSON.parse(local.readLocalText('kb.draft.n1~tab')!).content).toBe('from before');
  });

  it('sealed under a key since replaced (as Lumen once could) still opens, and moves to the current key at unlock', async () => {
    await setUp();
    local.writeLocalText('kb.draft.n1~tab', 'under the old key');
    const before = localStorage.getItem('kb.draft.n1~tab');
    server.keyring = { id: server.nextId++, created_at: NOW, data: (await replacedKeyring(server.keyring!.data, PASS)).data };
    await vault.lock();
    await pageLoad();
    await vault.initVault();
    await vault.unlockWithPassphrase(PASS);
    expect(localStorage.getItem('kb.draft.n1~tab')).not.toBe(before);
    expect(local.readLocalText('kb.draft.n1~tab')).toBe('under the old key');
    local.setLocalKeys([await local.localKey(vault.vaultKey()!)]);
    expect(local.readLocalText('kb.draft.n1~tab')).toBe('under the old key');
  });

  it('is sealed as encryption is turned on', async () => {
    localStorage.setItem('kb.draft.n1~tab', JSON.stringify({ content: 'typed while it was off' }));
    await setUp();
    expect(JSON.stringify(dump(localStorage))).not.toContain('typed while');
    expect(JSON.parse(local.readLocalText('kb.draft.n1~tab')!).content).toBe('typed while it was off');
  });
});

describe('passkeys', () => {
  /**
   * navigator.credentials, with one synced passkey provider behind it on every device: each passkey's PRF is
   * HMAC-SHA256 under a secret of its own. `prf`: 'both' gives output as a passkey is made and when it's used,
   * 'use' only when used, 'claims' says it can but never does, 'none' can't (Windows Hello on Windows 10).
   */
  function passkeyProvider(prf: 'both' | 'use' | 'claims' | 'none' = 'both') {
    const secrets = new Map<string, CryptoKey>();
    const output = (id: string, salt: BufferSource) => crypto.subtle.sign('HMAC', secrets.get(id)!, salt);
    const credential = (id: string, ext: object) => ({ id, getClientExtensionResults: () => ({ prf: ext }) });
    const provider = {
      prf,
      created: 0,
      used: 0,
      cancel: false,
      async create({ publicKey }: CredentialCreationOptions) {
        provider.created++;
        const id = c.toBase64Url(c.randomBytes(16));
        secrets.set(id, await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));
        const salt = publicKey!.extensions!.prf!.eval!.first;
        if (provider.prf === 'both') return credential(id, { enabled: true, results: { first: await output(id, salt) } });
        return credential(id, { enabled: provider.prf !== 'none' });
      },
      async get({ publicKey }: CredentialRequestOptions) {
        provider.used++;
        if (provider.cancel) throw new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError');
        const id = publicKey!.allowCredentials!.map((d) => c.toBase64Url(new Uint8Array(d.id as ArrayBuffer))).find((i) => secrets.has(i));
        if (!id) throw new DOMException('No passkey here.', 'NotAllowedError');
        const salt = publicKey!.extensions!.prf!.evalByCredential![id].first;
        return credential(id, provider.prf === 'both' || provider.prf === 'use' ? { results: { first: await output(id, salt) } } : {});
      },
    };
    Object.defineProperty(navigator, 'credentials', { value: provider, configurable: true });
    return provider;
  }

  const addPasskey = async () => (await vault.preparePasskey(PASS))();

  afterEach(() => {
    delete (navigator as { credentials?: unknown }).credentials;
  });

  it('added with the passphrase, unlocks another device, storing only the wrapped key', async () => {
    await setUp();
    const provider = passkeyProvider();
    const note = await sealHere('opened with a passkey');
    await expect(vault.preparePasskey('not it')).rejects.toThrow(/passphrase isn’t right/);
    expect(provider.created).toBe(0);

    const [added] = await addPasskey();
    expect(server.keyring!.data.passkeys).toEqual([added]);
    expect(Object.keys(added).sort()).toEqual(['created', 'id', 'iv', 'key', 'salt']);
    // The master key wrapped (32 bytes and a 16-byte tag), never the PRF output or the key made from it.
    expect(c.fromBase64Url(added.key)).toHaveLength(48);

    await openOn('phone');
    expect(await vault.initVault()).toBe('locked');
    await vault.unlockWithPasskey(server.keyring!.data);
    expect(vault.useVault.getState().state).toBe('unlocked');
    expect(await c.decryptText(vault.vaultKey()!, note, 'lumen/1/note/n1/content')).toBe('opened with a passkey');
    // As after the passphrase: unlocked across page loads, the key non-extractable.
    await pageLoad();
    expect(await vault.initVault()).toBe('unlocked');
    expect(vault.vaultKey()!.extractable).toBe(false);
  });

  it('uses the passkey once when it gives PRF output only then, not as it’s made', async () => {
    await setUp();
    const provider = passkeyProvider('use');
    await addPasskey();
    expect(provider.used).toBe(1);
    await openOn('phone');
    await vault.initVault();
    await vault.unlockWithPasskey(server.keyring!.data);
    expect(vault.vaultKey()).not.toBeNull();
  });

  it('stores nothing when the passkey gives no PRF output, as it’s made or when first used, and says so', async () => {
    await setUp();
    const before = server.keyring;
    for (const prf of ['none', 'claims'] as const) {
      passkeyProvider(prf);
      await expect(addPasskey()).rejects.toThrow(/can’t unlock Lumen.*nothing was saved/);
      expect(server.keyring).toBe(before);
    }
  });

  it('refuses a passkey with no PRF output, or output that doesn’t open the key, staying locked', async () => {
    await setUp();
    const provider = passkeyProvider();
    await addPasskey();
    await openOn('phone');
    await vault.initVault();
    provider.prf = 'claims';
    await expect(vault.unlockWithPasskey(server.keyring!.data)).rejects.toThrow(/couldn’t get your key from that passkey/);
    provider.prf = 'both';
    const data = server.keyring!.data;
    const otherSalt = { ...data, passkeys: [{ ...data.passkeys![0], salt: c.toBase64Url(c.randomBytes(32)) }] };
    await expect(vault.unlockWithPasskey(otherSalt)).rejects.toThrow(/didn’t unlock your notes/);
    provider.cancel = true;
    await expect(vault.unlockWithPasskey(data)).rejects.toThrow(/cancelled/);
    expect(vault.vaultKey()).toBeNull();
    expect((await idbVault())?.master).toBeUndefined();
    expect(vault.useVault.getState().state).toBe('locked');
  });

  it('removes one, keeping the rest, and adds no more than ten', async () => {
    await setUp();
    passkeyProvider();
    const [first] = await addPasskey();
    const [, second] = await addPasskey();
    expect(await vault.removePasskey(first.id)).toEqual([second]);
    expect(server.keyring!.data.passkeys).toEqual([second]);

    server.keyring = { ...server.keyring!, data: { ...server.keyring!.data, passkeys: Array.from({ length: vault.MAX_PASSKEYS }, () => second) } };
    await expect(vault.preparePasskey(PASS)).rejects.toThrow(/up to 10 passkeys/);
  });

  it('are kept when the passphrase changes, a new recovery key is made, or the recovery key is used', async () => {
    await setUp();
    passkeyProvider();
    const passkeys = await addPasskey();
    await vault.changePassphrase(PASS, 'next passphrase here');
    expect(server.keyring!.data.passkeys).toEqual(passkeys);
    const prepared = await vault.prepareRecoveryKey('next passphrase here');
    await prepared.commit();
    expect(server.keyring!.data.passkeys).toEqual(passkeys);
    await openOn('phone');
    await vault.initVault();
    await vault.recoverWithKey(prepared.recoveryKey, 'third passphrase here');
    expect(server.keyring!.data.passkeys).toEqual(passkeys);

    await openOn('tablet');
    await vault.initVault();
    await vault.unlockWithPasskey(server.keyring!.data);
    expect(vault.vaultKey()).not.toBeNull();
  });
});
