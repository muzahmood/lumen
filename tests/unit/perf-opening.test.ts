// @vitest-environment jsdom
/**
 * Opening without waiting on the network: the note list from the copy the service worker keeps, shown at
 * once and then brought up to date by the server's (or kept, offline); a note opened on the copy kept on
 * the device when it's the version the list shows, and read ahead of being opened; and the titles, tags
 * and previews decrypted in the last session remembered (sealed with the key), so the list opens without
 * decrypting each of them again.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newMasterKey } from '../../src/lib/crypto';
import { json, metaOf, plainRow, polyfillMatchMedia, sealedRow, settle, standInServer, type StandIn } from './cov-helpers';

polyfillMatchMedia();

let store: typeof import('../../src/lib/store');
let saver: typeof import('../../src/lib/saver');
let apiMod: typeof import('../../src/lib/api');
let library: typeof import('../../src/lib/library');
let local: typeof import('../../src/lib/localStore');
let e2ee: typeof import('../../src/lib/e2ee');
let server: StandIn;

/** What the service worker keeps, as the page reads it (caches.match), by path. */
const kept = new Map<string, Response>();
const keepCopy = (path: string, body: unknown, headers: Record<string, string> = {}) => kept.set(path, json(200, body, headers));

// Read while locked, so as sent.
const plainList = (notes: unknown[], extra: Record<string, unknown> = {}) => ({ me: {}, folders: [], notes, ...extra });

/** A server answer held back until released (a slow connection). */
function holdBootstrap() {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  server.on('GET', '/api/bootstrap', async () => {
    await held;
    return undefined;
  });
  return release;
}

const titles = () =>
  Object.values(store.useApp.getState().notes)
    .map((n) => n.title)
    .sort();

async function loadModules() {
  apiMod = await import('../../src/lib/api');
  store = await import('../../src/lib/store');
  saver = await import('../../src/lib/saver');
  local = await import('../../src/lib/localStore');
  library = await import('../../src/lib/library');
  e2ee = await import('../../src/lib/e2ee');
}

beforeEach(async () => {
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('caches', {
    match: async (url: string) => kept.get(new URL(url).pathname)?.clone(),
    keys: async () => [],
    delete: async () => true,
  });
  kept.clear();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
  server = standInServer();
  vi.resetModules();
  await loadModules();
  store.useApp.setState({ toasts: [], dialog: null });
});

afterEach(() => {
  saver.discardAll();
  apiMod.setCodec(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // A test that failed partway leaves no spy behind for its retry.
  vi.restoreAllMocks();
});

describe('the note list as the app opens', () => {
  it('shows the list the service worker kept at once, then the server’s', async () => {
    keepCopy('/api/bootstrap', plainList([metaOf(plainRow('a', { title: 'Kept A' }))]));
    server.rows.set('a', plainRow('a', { title: 'Server A', version: 2 }));
    server.rows.set('b', plainRow('b', { title: 'Server B' }));
    const release = holdBootstrap();
    const loading = store.loadAll();
    await settle();
    // Shown before the server has answered, as a copy: nothing is taken as deleted for not being in it.
    expect(store.useApp.getState()).toMatchObject({ status: 'ready', offlineList: true, lastSync: 0 });
    expect(titles()).toEqual(['Kept A']);
    release();
    await loading;
    expect(store.useApp.getState()).toMatchObject({ status: 'ready', offlineList: false });
    expect(titles()).toEqual(['Server A', 'Server B']);
  });

  it('asks only if the list changed, with the tag of a copy kept as the server sent it, and waits for the answer', async () => {
    keepCopy('/api/bootstrap', plainList([metaOf(plainRow('a', { title: 'Kept A' }))]), { etag: '"t1"' });
    server.on('GET', '/api/bootstrap', () => new Response(null, { status: 304, headers: { etag: '"t1"' } }));
    await store.loadAll();
    const asked = server.requests('GET', '/api/bootstrap');
    expect(asked).toHaveLength(1);
    expect(asked[0].headers).toMatchObject({ 'if-none-match': '"t1"' });
    // The server said nothing changed: the copy is the list now, as heard from it.
    expect(store.useApp.getState().offlineList).toBe(false);
    expect(store.useApp.getState().lastSync).toBeGreaterThan(0);
    expect(titles()).toEqual(['Kept A']);
    await store.loadAll(true);
    expect(server.requests('GET', '/api/bootstrap')[1].headers['if-none-match']).toBe('"t1"');
  });

  it('asks for the whole list when the copy has no tag (saves were written into it), and when there’s no copy', async () => {
    keepCopy('/api/bootstrap', plainList([metaOf(plainRow('a'))]));
    await store.loadAll();
    expect(server.requests('GET', '/api/bootstrap')[0].headers['if-none-match']).toBeUndefined();

    vi.resetModules();
    await loadModules();
    kept.clear();
    await store.loadAll();
    expect(server.requests('GET', '/api/bootstrap').at(-1)!.headers['if-none-match']).toBeUndefined();
  });

  it('stays on the copy when the server can’t be reached, rather than saying the notes didn’t load', async () => {
    keepCopy('/api/bootstrap', plainList([metaOf(plainRow('a', { title: 'Kept A' }))]));
    server.on('GET', '/api/bootstrap', () => {
      throw new TypeError('Failed to fetch');
    });
    await store.loadAll();
    expect(store.useApp.getState()).toMatchObject({ status: 'ready', offlineList: true, loadError: null });
    expect(titles()).toEqual(['Kept A']);
  });

  it('leaves the settings to the server’s word', async () => {
    keepCopy('/api/bootstrap', plainList([metaOf(plainRow('a'))], { settings: null }));
    const release = holdBootstrap();
    const loading = store.loadAll();
    await settle();
    // No settings in the copy isn't "none saved yet": this device's aren't sent to replace them.
    expect(server.requests('PUT', '/api/settings')).toEqual([]);
    release();
    await loading;
  });
});

describe('a note opened on the copy kept here', () => {
  let key: CryptoKey;
  const listed = (id: string, fields: Parameters<typeof plainRow>[1] = {}) => {
    store.upsertMeta(metaOf(plainRow(id, fields)) as never);
    store.useApp.setState({ status: 'ready' });
  };
  const sealed = (id: string, fields: Parameters<typeof sealedRow>[2]) => sealedRow(key, id, fields);

  beforeEach(async () => {
    key = await newMasterKey();
    apiMod.setCodec(e2ee.createCodec(key));
  });

  it('is the service worker’s copy when it’s the version the list shows, with what the list says around it', async () => {
    listed('n1', { version: 3, pinned: true });
    keepCopy('/api/notes/n1', await sealed('n1', { version: 3, content: 'kept text' }));
    expect(await library.deviceCopy('n1')).toMatchObject({ id: 'n1', version: 3, content: 'kept text', pinned: true });
    // An older copy isn't taken for the note's text, nor one of a note the list doesn't have.
    keepCopy('/api/notes/n1', await sealed('n1', { version: 2, content: 'older' }));
    expect(await library.deviceCopy('n1')).toBeNull();
    expect(await library.deviceCopy('elsewhere')).toBeNull();
    expect(server.requests('GET', /^\/api\/notes\//)).toEqual([]);
  });

  it('waits for the list when the app is still opening, to know which version is current', async () => {
    store.useApp.setState({ status: 'loading' });
    keepCopy('/api/notes/n1', await sealed('n1', { version: 1, content: 'kept text' }));
    const reading = library.deviceCopy('n1');
    await settle();
    listed('n1');
    expect((await reading)?.content).toBe('kept text');
  });

  it('is the copy of every note on disk, decrypted', async () => {
    const row = await sealed('n2', { title: 'Secret', content: 'secret text', version: 4 });
    await local.putMany([row as never]);
    store.upsertMeta({ ...metaOf(row), title: 'Secret' } as never);
    store.useApp.setState({ status: 'ready' });
    expect(await library.deviceCopy('n2')).toMatchObject({ id: 'n2', version: 4, content: 'secret text', title: 'Secret' });
  });

  it('is read ahead when its row is pointed at, or fetched into the cache when there’s no copy', async () => {
    listed('n3');
    server.rows.set('n3', await sealed('n3', { content: 'from the server' }));
    library.warmNote('n3', store.prefetchNote);
    await settle();
    expect(store.noteCache.get('n3')?.content).toBe('from the server');
    expect(server.requests('GET', '/api/notes/n3')).toHaveLength(1);
    // Pointed at again: already here.
    library.warmNote('n3', store.prefetchNote);
    await settle();
    expect(server.requests('GET', '/api/notes/n3')).toHaveLength(1);

    listed('n4', { version: 2 });
    keepCopy('/api/notes/n4', await sealed('n4', { version: 2, content: 'kept' }));
    library.warmNote('n4', store.prefetchNote);
    await settle();
    expect(server.requests('GET', '/api/notes/n4')).toEqual([]);
    expect((await library.deviceCopy('n4'))?.content).toBe('kept');
  });

  it('takes a copy read ahead only if the list still shows its version when it’s opened', async () => {
    listed('n5', { version: 1 });
    keepCopy('/api/notes/n5', await sealed('n5', { version: 1, content: 'version one' }));
    library.warmNote('n5');
    await settle();
    // Saved on another device meanwhile: the list moved on, and the copy read ahead is older.
    listed('n5', { version: 2 });
    expect(await library.deviceCopy('n5')).toBeNull();
  });

  it('never goes into the cache older than the list or the cache have it', () => {
    listed('n6', { version: 5 });
    expect(store.keepNote({ ...plainRow('n6', { version: 4 }) } as never)).toBe(false);
    expect(store.noteCache.has('n6')).toBe(false);
    expect(store.keepNote({ ...plainRow('n6', { version: 5, content: 'now' }) } as never)).toBe(true);
    expect(store.noteCache.get('n6')?.content).toBe('now');
  });
});

describe('the list’s titles, tags and previews, remembered between sessions', () => {
  it('opens the list without decrypting what was remembered, and only with the same key', async () => {
    const key = await newMasterKey();
    const rows = await Promise.all(['m1', 'm2', 'm3'].map((id) => sealedRow(key, id, { title: `Title ${id}`, tags: ['t'] })));
    const first = e2ee.createCodec(key);
    for (const r of rows) await first.openMeta(metaOf(r) as never);
    const sealed = await first.sealMemo(
      rows.map((r) => r.id),
      [],
    );
    // Sealed: none of it readable as it's kept.
    expect(new TextDecoder().decode(sealed)).not.toMatch(/Title m1/);

    const next = e2ee.createCodec(key);
    expect(await next.openMemo(sealed)).toBe(9);
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
    const opened = await Promise.all(rows.map((r) => next.openMeta(metaOf(r) as never)));
    expect(opened.map((m) => m.title)).toEqual(['Title m1', 'Title m2', 'Title m3']);
    expect(decrypt).not.toHaveBeenCalled();
    decrypt.mockRestore();

    expect(await e2ee.createCodec(await newMasterKey()).openMemo(sealed)).toBe(0);
    const changed = sealed.slice();
    changed[changed.length - 1] ^= 1;
    expect(await e2ee.createCodec(key).openMemo(changed)).toBe(0);
  });

  it('keeps only the listed notes’ fields, the last two of each', async () => {
    const key = await newMasterKey();
    const codec = e2ee.createCodec(key);
    // Renamed twice: three versions of each field seen.
    const one = await sealedRow(key, 'p1', { title: 'One' });
    const two = await sealedRow(key, 'p1', { title: 'Two' });
    const three = await sealedRow(key, 'p1', { title: 'Three' });
    const gone = await sealedRow(key, 'p2', { title: 'Deleted since' });
    for (const r of [one, two, three, gone]) await codec.openMeta(metaOf(r) as never);
    const next = e2ee.createCodec(key);
    expect(await next.openMemo(await codec.sealMemo(['p1'], []))).toBe(6);
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
    expect((await next.openMeta(metaOf(three) as never)).title).toBe('Three');
    expect((await next.openMeta(metaOf(two) as never)).title).toBe('Two');
    expect(decrypt).not.toHaveBeenCalled();
    expect((await next.openMeta(metaOf(one) as never)).title).toBe('One');
    expect(decrypt).toHaveBeenCalled();
    decrypt.mockRestore();
  });

  it('is kept on the device as the app is hidden, and read back before the next session’s list is decrypted', async () => {
    const key = await newMasterKey();
    for (const id of ['s1', 's2']) server.rows.set(id, await sealedRow(key, id, { title: `Secret ${id}` }));
    apiMod.setCodec(e2ee.createCodec(key));
    await store.loadAll();
    expect(titles()).toEqual(['Secret s1', 'Secret s2']);
    // Hidden (a phone locking): what was decrypted is kept now.
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(async () => expect(await local.getMeta('list-memo')).toBeTruthy());
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });

    // The next session: the same key, nothing decrypted again for the list.
    saver.discardAll();
    apiMod.setCodec(null);
    vi.resetModules();
    await loadModules();
    apiMod.setCodec(e2ee.createCodec(key));
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
    try {
      await store.loadAll();
      expect(titles()).toEqual(['Secret s1', 'Secret s2']);
      // One decryption: what was kept, not each title, tag list and preview.
      expect(decrypt.mock.calls.map((c) => new TextDecoder().decode((c[0] as { additionalData: Uint8Array }).additionalData))).toEqual([
        'lumen/1/local/list-memo',
      ]);
    } finally {
      decrypt.mockRestore();
    }
  });
});
