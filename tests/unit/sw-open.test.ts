/**
 * The service worker (public/sw.js) opening the app: run as written, in a sandbox standing in for the
 * browser's worker scope, with in-memory caches and a network the tests answer (or don't) themselves.
 * Covers opening from the page kept here, how a new version replaces it, a slow connection, offline, server
 * errors, navigation preload, and that the notes it keeps for offline reading still work.
 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const SOURCE = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');
const ORIGIN = 'https://lumen.test';
const SHELL = 'kb-v2-shell';
const STATIC = 'kb-v2-static';

class FakeCache {
  readonly entries = new Map<string, Response>();
  private keyOf(req: string | { url: string }) {
    const url = new URL(typeof req === 'string' ? req : req.url, ORIGIN);
    return url.pathname + url.search;
  }
  async match(req: string | { url: string }) {
    return this.entries.get(this.keyOf(req))?.clone();
  }
  /** As a browser's: written again, it moves to the end of keys(). */
  async put(req: string | { url: string }, res: Response) {
    this.entries.delete(this.keyOf(req));
    this.entries.set(this.keyOf(req), res);
  }
  async delete(req: string | { url: string }) {
    return this.entries.delete(this.keyOf(req));
  }
  async keys() {
    return [...this.entries.keys()].map((k) => new Request(ORIGIN + k));
  }
}

class FakeCaches {
  readonly stores = new Map<string, FakeCache>();
  async open(name: string) {
    if (!this.stores.has(name)) this.stores.set(name, new FakeCache());
    return this.stores.get(name)!;
  }
  async keys() {
    return [...this.stores.keys()];
  }
  async delete(name: string) {
    return this.stores.delete(name);
  }
}

/** What a same-origin answer looks like to a service worker (type "basic"). */
function page(body: string, status = 200, type = 'text/html; charset=utf-8') {
  const res = new Response(body, { status, headers: { 'content-type': type } });
  Object.defineProperty(res, 'type', { value: 'basic' });
  return res;
}

/** A network answer the test gives (or never gives) when it likes. */
function pending() {
  let resolve!: (res: Response) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Listener = (event: Record<string, unknown>) => void;

function startWorker({ preloadSupported = true, buildAssets = null as string[] | null, coreAssets = null as string[] | null, storageQuota = null as number | null } = {}) {
  const listeners: Record<string, Listener> = {};
  const enable = vi.fn(async () => undefined);
  const update = vi.fn(async () => undefined);
  const caches = new FakeCaches();
  const fetch = vi.fn<(req: { url: string }) => Promise<Response>>(() => Promise.reject(new TypeError('Failed to fetch')));
  const self = {
    addEventListener: (type: string, fn: Listener) => void (listeners[type] = fn),
    skipWaiting: () => undefined,
    clients: { claim: async () => undefined },
    registration: { navigationPreload: preloadSupported ? { enable } : undefined, update },
    location: { origin: ORIGIN },
    // What the browser lets the site store, when a test says.
    ...(storageQuota === null ? {} : { navigator: { storage: { estimate: async () => ({ quota: storageQuota, usage: 0 }) } } }),
  };
  // The build writes this version's file list in (swAssetList in vite.config.ts); null in development.
  const source = buildAssets ? SOURCE.replace('const BUILD_ASSETS = null;', `const BUILD_ASSETS = ${JSON.stringify(buildAssets)};`) : SOURCE;
  if (buildAssets && source === SOURCE) throw new Error('BUILD_ASSETS placeholder not found in sw.js');
  if (coreAssets && !source.includes('const CORE_ASSETS = null;')) throw new Error('CORE_ASSETS placeholder not found in sw.js');
  vm.runInContext(
    coreAssets ? source.replace('const CORE_ASSETS = null;', `const CORE_ASSETS = ${JSON.stringify(coreAssets)};`) : source,
    vm.createContext({
      self,
      caches,
      fetch: (req: { url: string } | string) => fetch(typeof req === 'string' ? { url: new URL(req, ORIGIN).href } : req),
      Response,
      Headers,
      Request,
      URL,
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
      console,
    }),
  );

  /** A request from the browser; `preload` is the navigation preload answer, if the browser made one. */
  function request(path: string, opts: { mode?: string; cache?: string; preload?: Promise<Response | undefined>; headers?: Record<string, string> } = {}) {
    let response: Promise<Response> | null = null;
    const waits: Promise<unknown>[] = [];
    listeners.fetch({
      request: { url: ORIGIN + path, method: 'GET', mode: opts.mode ?? 'navigate', cache: opts.cache ?? 'default', headers: new Headers(opts.headers) },
      preloadResponse: opts.preload ?? Promise.resolve(undefined),
      respondWith: (p: Promise<Response>) => void (response = Promise.resolve(p)),
      waitUntil: (p: Promise<unknown>) => void waits.push(p),
    });
    let answered = false;
    response?.then(
      () => (answered = true),
      () => (answered = true),
    );
    /** Until the work it's kept alive for is done, including what that work adds. */
    const done = async () => {
      for (let seen = -1; seen !== waits.length; ) {
        seen = waits.length;
        await Promise.allSettled(waits);
      }
    };
    return { response, answered: () => answered, done };
  }

  const savedPage = async () => (await (await caches.open(SHELL)).match('/index.html'))?.text();
  const savePage = async (html: string) => (await caches.open(SHELL)).put('/index.html', page(html));
  return { listeners, enable, update, caches, fetch, request, savedPage, savePage };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('opening the app', () => {
  it('opens the network’s page when it answers, and saves it for offline use', async () => {
    const sw = startWorker();
    sw.fetch.mockResolvedValue(page('<html>v2</html>'));
    const open = sw.request('/note/abc');
    expect(await (await open.response!).text()).toBe('<html>v2</html>');
    await open.done();
    expect(await sw.savedPage()).toBe('<html>v2</html>');
  });

  it('uses the page the browser asked for while the worker started (navigation preload), without asking again', async () => {
    const sw = startWorker();
    const open = sw.request('/', { preload: Promise.resolve(page('<html>preloaded</html>')) });
    expect(await (await open.response!).text()).toBe('<html>preloaded</html>');
    expect(sw.fetch).not.toHaveBeenCalled();
    await open.done();
    expect(await sw.savedPage()).toBe('<html>preloaded</html>');
  });

  it('opens the saved page when a reload takes over 3 s, and saves the network’s when it comes', async () => {
    vi.useFakeTimers();
    const sw = startWorker();
    const app = (text: string) => `<html>${text}<script src="/assets/index-a.js"></script></html>`;
    await (await sw.caches.open(STATIC)).put('/assets/index-a.js', page('', 200, 'text/javascript'));
    await sw.savePage(app('saved'));
    const net = pending();
    sw.fetch.mockReturnValue(net.promise);
    const open = sw.request('/note/abc', { cache: 'no-cache' });

    await vi.advanceTimersByTimeAsync(2900);
    expect(open.answered()).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(await (await open.response!).text()).toBe(app('saved'));

    net.resolve(page(app('v3')));
    await open.done();
    expect(await sw.savedPage()).toBe(app('v3'));
  });

  it('waits for the network however long it takes when nothing is saved yet', async () => {
    vi.useFakeTimers();
    const sw = startWorker();
    const net = pending();
    sw.fetch.mockReturnValue(net.promise);
    const open = sw.request('/');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(open.answered()).toBe(false);
    net.resolve(page('<html>first</html>'));
    expect(await (await open.response!).text()).toBe('<html>first</html>');
  });

  it('opens the saved page at once offline (the preload fails too), and fails with nothing saved', async () => {
    const sw = startWorker();
    await sw.savePage('<html>saved</html>');
    const offline = Promise.reject(new TypeError('Failed to fetch'));
    offline.catch(() => undefined);
    const open = sw.request('/', { preload: offline });
    expect(await (await open.response!).text()).toBe('<html>saved</html>');
    expect(sw.fetch).toHaveBeenCalledTimes(1); // tried once more itself

    const empty = startWorker();
    await expect(empty.request('/').response).rejects.toThrow('Failed to fetch');
  });

  it('opens the saved page on a reload offline in Firefox, whose preload answers with a network error', async () => {
    const sw = startWorker();
    await sw.savePage('<html>saved</html>');
    const open = sw.request('/', { cache: 'no-cache', preload: Promise.resolve(Response.error()) });
    expect(await (await open.response!).text()).toBe('<html>saved</html>');
  });

  it('opens the saved page when the server fails, and keeps it', async () => {
    const sw = startWorker();
    await sw.savePage('<html>saved</html>');
    sw.fetch.mockResolvedValue(page('<html>Bad gateway</html>', 502));
    const open = sw.request('/');
    expect(await (await open.response!).text()).toBe('<html>saved</html>');
    await open.done();
    expect(await sw.savedPage()).toBe('<html>saved</html>');
  });

  it('passes a refusal through (Cloudflare Access asking to sign in), without saving it', async () => {
    const sw = startWorker();
    await sw.savePage('<html>saved</html>');
    sw.fetch.mockResolvedValue(page('<html>Sign in</html>', 403));
    const open = sw.request('/');
    const res = await open.response!;
    expect(res.status).toBe(403);
    await open.done();
    expect(await sw.savedPage()).toBe('<html>saved</html>');
  });

  it('doesn’t save an answer that isn’t a page as the app', async () => {
    const sw = startWorker();
    await sw.savePage('<html>saved</html>');
    sw.fetch.mockResolvedValue(page('{"error":"x"}', 200, 'application/json'));
    const open = sw.request('/');
    await open.response;
    await open.done();
    expect(await sw.savedPage()).toBe('<html>saved</html>');
  });
});

describe('opening from the page kept here', () => {
  const V1 = ['/assets/index-1.js', '/assets/index-1.css', '/assets/NoteView-1.js'];
  const V2 = ['/assets/index-2.js', '/assets/index-2.css', '/assets/NoteView-2.js'];
  const app = ([js, css]: string[]) => `<html><link rel="stylesheet" href="${css}"><script type="module" src="${js}"></script></html>`;
  const file = () => page('bytes', 200, 'text/javascript');
  /** A worker of version `files`, on a device that has `kept`'s page and files. */
  async function device(files: string[], kept: string[]) {
    const sw = startWorker({ buildAssets: files, coreAssets: files });
    const cache = await sw.caches.open(STATIC);
    for (const path of kept) await cache.put(path, file());
    await sw.savePage(app(kept));
    return sw;
  }
  /** The server has deployed `files`: their page, them, and nothing of any other version. */
  const deployed = (sw: ReturnType<typeof startWorker>, files: string[]) =>
    sw.fetch.mockImplementation(async ({ url }) => {
      const path = new URL(url).pathname;
      if (path.startsWith('/assets/')) return files.includes(path) ? file() : page('Not found', 404, 'text/plain');
      return path.startsWith('/api/') ? page('{"notes":[]}', 200, 'application/json') : page(app(files));
    });
  const opened = async (open: { response: Promise<Response> | null }) => (await open.response!).text();
  const assets = async (sw: ReturnType<typeof startWorker>) => [...(await sw.caches.open(STATIC)).entries.keys()].filter((k) => k.startsWith('/assets/')).sort();
  const keepApp = async (sw: ReturnType<typeof startWorker>) => {
    const waits: Promise<unknown>[] = [];
    sw.listeners.message({ data: { type: 'keep-app' }, waitUntil: (p: Promise<unknown>) => void waits.push(p) });
    await Promise.all(waits);
  };

  it('doesn’t wait for the server, whose page is saved for next time (its security headers may have changed)', async () => {
    const sw = await device(V1, V1);
    const net = pending();
    sw.fetch.mockReturnValue(net.promise);
    const open = sw.request('/note/abc');
    expect(await opened(open)).toBe(app(V1));
    const again = page(app(V1));
    again.headers.set('content-security-policy', 'new');
    net.resolve(again);
    await open.done();
    expect((await (await sw.caches.open(SHELL)).match('/index.html'))!.headers.get('content-security-policy')).toBe('new');
  });

  it('asks for the page again when the preload never settles (Safari, once the page is answered), so a new version’s worker can take over', async () => {
    vi.useFakeTimers();
    for (const cache of ['default', 'no-cache']) {
      const sw = await device(V1, V1);
      deployed(sw, V2);
      const open = sw.request('/', { cache, preload: new Promise(() => undefined) });
      await vi.advanceTimersByTimeAsync(3100);
      expect(await opened(open)).toBe(app(V1));
      await vi.advanceTimersByTimeAsync(3100);
      await open.done();
      expect(sw.update, cache).toHaveBeenCalledTimes(1);
    }
  });

  it('asks the server when a file the saved page starts with isn’t here', async () => {
    const sw = await device(V1, V1);
    await (await sw.caches.open(STATIC)).delete(V1[1]);
    deployed(sw, V2);
    expect(await opened(sw.request('/'))).toBe(app(V2));
  });

  it('asks the server on a reload, when the app says so (once), and for an address that does something', async () => {
    const sw = await device(V1, V1);
    sw.fetch.mockImplementation(async () => page('<html>Sign in</html>', 403));
    expect(await opened(sw.request('/', { cache: 'no-cache' }))).toContain('Sign in');
    expect(await opened(sw.request('/?do=new'))).toContain('Sign in');
    const port = { postMessage: vi.fn() };
    sw.listeners.message({ data: { type: 'from-server' }, ports: [port] });
    expect(port.postMessage).toHaveBeenCalledWith('done');
    expect(await opened(sw.request('/'))).toContain('Sign in');
    expect(await opened(sw.request('/'))).toBe(app(V1));
  });

  it('has the browser fetch a new version’s worker, leaving the saved page and its files as they are', async () => {
    const sw = await device(V1, V1);
    deployed(sw, V2);
    const open = sw.request('/');
    expect(await opened(open)).toBe(app(V1));
    await open.done();
    expect(sw.update).toHaveBeenCalledTimes(1);
    expect(await sw.savedPage()).toBe(app(V1));
    expect(await assets(sw)).toEqual([...V1].sort());
  });

  it('opens on the new version once all of it is here; the old one’s files go only then, as it may still be open', async () => {
    const sw = await device(V2, V1);
    deployed(sw, V2);
    await keepApp(sw);
    expect(await sw.savedPage()).toBe(app(V2));
    expect(await assets(sw)).toEqual([...V1, ...V2].sort());
    const open = sw.request('/');
    expect(await opened(open)).toBe(app(V2));
    await open.done();
    expect(await assets(sw)).toEqual([...V2].sort());
  });

  it('finishes keeping a new version that was cut short, without the app asking, and keeps the files of the one open', async () => {
    const sw = await device(V2, V1);
    deployed(sw, V2);
    const open = sw.request('/');
    expect(await opened(open)).toBe(app(V1));
    await open.done();
    expect(await sw.savedPage()).toBe(app(V2));
    expect(await assets(sw)).toEqual([...V1, ...V2].sort());
  });

  it('never saves a version it can’t have whole: offline part way, or the server already on the next one', async () => {
    const sw = await device(V2, V1);
    deployed(sw, V2);
    const online = sw.fetch.getMockImplementation()!;
    sw.fetch.mockImplementation((req) => (req.url.endsWith(V2[2]) ? Promise.reject(new TypeError('Failed to fetch')) : online(req)));
    await keepApp(sw);
    expect(await sw.savedPage()).toBe(app(V1));
    deployed(sw, ['/assets/index-3.js', '/assets/index-3.css']);
    await keepApp(sw);
    expect(await sw.savedPage()).toBe(app(V1));
    expect(await opened(sw.request('/'))).toBe(app(V1));
  });
});

describe('navigation preload', () => {
  it('is turned on when the worker takes over', async () => {
    const sw = startWorker();
    const waits: Promise<unknown>[] = [];
    sw.listeners.activate({ waitUntil: (p: Promise<unknown>) => void waits.push(p) });
    await Promise.all(waits);
    expect(sw.enable).toHaveBeenCalledTimes(1);
  });

  it('isn’t needed: without it the worker still takes over, and fetches the page itself', async () => {
    const sw = startWorker({ preloadSupported: false });
    const waits: Promise<unknown>[] = [];
    sw.listeners.activate({ waitUntil: (p: Promise<unknown>) => void waits.push(p) });
    await expect(Promise.all(waits)).resolves.toBeDefined();
    sw.fetch.mockResolvedValue(page('<html>v2</html>'));
    expect(await (await sw.request('/').response!).text()).toBe('<html>v2</html>');
  });

  it('serves a file or API address opened in a tab, without a second request or saving it as the app', async () => {
    const sw = startWorker();
    const open = sw.request('/api/files/abc123', { preload: Promise.resolve(page('file bytes', 200, 'image/png')) });
    expect(await (await open.response!).text()).toBe('file bytes');
    expect(sw.fetch).not.toHaveBeenCalled();
    expect(await sw.savedPage()).toBeUndefined();

    sw.fetch.mockResolvedValue(page('fresh read', 200, 'application/json'));
    expect(await (await sw.request('/note/x?fresh=1').response!).text()).toBe('fresh read');
  });
});

describe('files kept for offline use', () => {
  it('answers a video player’s request for part of a saved file with just that part (Safari plays nothing otherwise)', async () => {
    const sw = startWorker();
    const bytes = new Uint8Array(50).map((_, i) => i);
    const res = new Response(bytes, { status: 200, headers: { 'content-type': 'video/mp4', etag: '"f1"' } });
    Object.defineProperty(res, 'type', { value: 'basic' });
    sw.fetch.mockResolvedValue(res);
    const first = sw.request('/api/files/f1/clip.mp4', { mode: 'no-cors' });
    expect((await (await first.response!).arrayBuffer()).byteLength).toBe(50);
    await first.done();
    sw.fetch.mockRejectedValue(new TypeError('Failed to fetch'));

    const part = async (range: string) => sw.request('/api/files/f1/clip.mp4', { mode: 'no-cors', headers: { range } }).response!;
    for (const [range, start, end] of [
      ['bytes=10-19', 10, 19],
      ['bytes=45-', 45, 49],
      ['bytes=-5', 45, 49],
      ['bytes=40-999', 40, 49],
    ] as const) {
      const r = await part(range);
      expect(r.status, range).toBe(206);
      expect(r.headers.get('content-range'), range).toBe(`bytes ${start}-${end}/50`);
      expect(r.headers.get('content-length'), range).toBe(String(end - start + 1));
      expect(r.headers.get('content-type')).toBe('video/mp4');
      expect(r.headers.get('x-kb-size')).toBeNull();
      expect([...new Uint8Array(await r.arrayBuffer())], range).toEqual([...bytes.slice(start, end + 1)]);
    }
    for (const range of ['bytes=50-', 'bytes=-0']) {
      const r = await part(range);
      expect(r.status, range).toBe(416);
      expect(r.headers.get('content-range')).toBe('bytes */50');
    }
    for (const range of ['bytes=0-1,4-5', 'bytes=9-3', 'pages=1']) {
      const r = await part(range);
      expect(r.status, range).toBe(200);
      expect((await r.arrayBuffer()).byteLength, range).toBe(50);
    }
    // Only the first, whole fetch went to the network.
    expect(sw.fetch).toHaveBeenCalledTimes(1);
  });

  it('marks a file answered from the device, whole or in part, so the app doesn’t take it as the server answering', async () => {
    const sw = startWorker();
    const res = new Response(new Uint8Array(20), { status: 200, headers: { 'content-type': 'image/png' } });
    Object.defineProperty(res, 'type', { value: 'basic' });
    sw.fetch.mockResolvedValue(res);
    const first = sw.request('/api/files/f2', { mode: 'cors' });
    expect((await first.response!).headers.get('x-kb-cached')).toBeNull();
    await first.done();
    expect((await sw.request('/api/files/f2', { mode: 'cors' }).response!).headers.get('x-kb-cached')).toBe('1');
    const part = await sw.request('/api/files/f2', { mode: 'cors', headers: { range: 'bytes=0-9' } }).response!;
    expect(part.status).toBe(206);
    expect(part.headers.get('x-kb-cached')).toBe('1');
  });
});

describe('notes kept for offline reading (unchanged)', () => {
  it('reads a note opened before from the saved copy offline, marked as such', async () => {
    const sw = startWorker();
    sw.fetch.mockResolvedValue(page('{"id":"n1"}', 200, 'application/json'));
    const first = sw.request('/api/notes/n1', { mode: 'cors' });
    expect(await (await first.response!).text()).toBe('{"id":"n1"}');
    await new Promise((r) => setTimeout(r, 0));

    sw.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    const res = await sw.request('/api/notes/n1', { mode: 'cors' }).response!;
    expect(await res.text()).toBe('{"id":"n1"}');
    expect(res.headers.get('x-kb-offline')).toBe('1');
  });

  it('keeps no copy of an answer that arrives after signing out deleted the caches', async () => {
    const sw = startWorker();
    let answer!: (res: Response) => void;
    sw.fetch.mockReturnValue(new Promise<Response>((r) => (answer = r)));
    // Asked for on a slow connection; signing out happens meanwhile.
    const slow = sw.request('/api/notes/n1', { mode: 'cors' });
    const port = { postMessage: vi.fn() };
    sw.listeners.message({ data: { type: 'signed-out' }, ports: [port], waitUntil: () => undefined });
    await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith('done'));
    for (const name of await sw.caches.keys()) await sw.caches.delete(name);
    answer(page('{"id":"n1","content":"private text"}', 200, 'application/json'));
    await slow.response;
    await slow.done();
    expect(await sw.caches.keys()).toEqual([]);
  });
});

describe('a connection that barely works', () => {
  const DATA = 'kb-v2-data';
  const json = (body: unknown) => page(JSON.stringify(body), 200, 'application/json');

  it('waits for the network however long it takes, though copies of the list and the note are kept (an older note would be opened to edit), and keeps its answers', async () => {
    vi.useFakeTimers();
    const sw = startWorker();
    const cache = await sw.caches.open(DATA);
    await cache.put('/api/bootstrap', json({ notes: [{ id: 'n1', version: 1 }] }));
    await cache.put('/api/notes/n1', json({ id: 'n1', version: 1 }));
    const netList = pending();
    const netNote = pending();
    sw.fetch.mockReturnValueOnce(netList.promise).mockReturnValueOnce(netNote.promise);
    const list = sw.request('/api/bootstrap', { mode: 'cors' });
    const note = sw.request('/api/notes/n1', { mode: 'cors' });

    await vi.advanceTimersByTimeAsync(20_000);
    expect(list.answered()).toBe(false);
    expect(note.answered()).toBe(false);

    netList.resolve(json({ notes: [{ id: 'n1', version: 2 }] }));
    netNote.resolve(json({ id: 'n1', version: 2 }));
    const res = await list.response!;
    expect(await res.json()).toEqual({ notes: [{ id: 'n1', version: 2 }] });
    expect(res.headers.get('x-kb-offline')).toBeNull();
    expect(await (await note.response!).json()).toEqual({ id: 'n1', version: 2 });
    await list.done();
    await note.done();
    expect(await (await cache.match('/api/bootstrap'))!.json()).toEqual({ notes: [{ id: 'n1', version: 2 }] });
    expect(await (await cache.match('/api/notes/n1'))!.json()).toEqual({ id: 'n1', version: 2 });
  });

  it('waits for the network however long it takes when nothing is kept', async () => {
    vi.useFakeTimers();
    const sw = startWorker();
    const net = pending();
    sw.fetch.mockReturnValue(net.promise);
    const note = sw.request('/api/notes/n2', { mode: 'cors' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(note.answered()).toBe(false);
    net.resolve(json({ id: 'n2' }));
    expect(await (await note.response!).json()).toEqual({ id: 'n2' });
  });

  it('answers with the network when it’s quick, unmarked', async () => {
    const sw = startWorker();
    await (await sw.caches.open(DATA)).put('/api/notes/n3', json({ id: 'n3', v: 1 }));
    sw.fetch.mockResolvedValue(json({ id: 'n3', v: 2 }));
    const res = await sw.request('/api/notes/n3', { mode: 'cors' }).response!;
    expect(await res.json()).toEqual({ id: 'n3', v: 2 });
    expect(res.headers.get('x-kb-offline')).toBeNull();
  });
});

describe('the note list, asked for only if it changed', () => {
  const DATA = 'kb-v2-data';
  const json = (body: unknown) => page(JSON.stringify(body), 200, 'application/json');
  const notModified = () => new Response(null, { status: 304, headers: { etag: '"t1"' } });
  const kept = async (sw: ReturnType<typeof startWorker>) => (await (await sw.caches.open(DATA)).match('/api/bootstrap'))?.json();

  it('passes "not modified" through to the app, and leaves the copy kept here as it is', async () => {
    const sw = startWorker();
    await (await sw.caches.open(DATA)).put('/api/bootstrap', json({ notes: [{ id: 'kept' }] }));
    sw.fetch.mockResolvedValue(notModified());
    const list = sw.request('/api/bootstrap', { mode: 'cors', headers: { 'if-none-match': '"t1"' } });
    expect((await list.response!).status).toBe(304);
    await list.done();
    expect(await kept(sw)).toEqual({ notes: [{ id: 'kept' }] });
    expect(sw.fetch).toHaveBeenCalledTimes(1);
  });

  it('fetches the whole list for itself when nothing is kept here, so the app still opens offline', async () => {
    const sw = startWorker();
    sw.fetch.mockResolvedValueOnce(notModified()).mockResolvedValueOnce(json({ notes: [{ id: 'all' }] }));
    const list = sw.request('/api/bootstrap', { mode: 'cors', headers: { 'if-none-match': '"t1"' } });
    expect((await list.response!).status).toBe(304);
    await list.done();
    expect(sw.fetch).toHaveBeenCalledTimes(2);
    expect(await kept(sw)).toEqual({ notes: [{ id: 'all' }] });
  });
});

describe('opening without waiting on the network', () => {
  const DATA = 'kb-v2-data';
  const json = (body: unknown, headers: Record<string, string> = {}) => {
    const res = new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
    Object.defineProperty(res, 'type', { value: 'basic' });
    return res;
  };

  it('answers theme-init.js from the copy kept here at once, and keeps the network’s for next time', async () => {
    const sw = startWorker();
    await (await sw.caches.open(STATIC)).put('/theme-init.js', page('/* v1 */', 200, 'text/javascript'));
    const net = pending();
    sw.fetch.mockReturnValue(net.promise);
    const script = sw.request('/theme-init.js', { mode: 'no-cors' });
    // Answered before the network has said anything: the page's first paint doesn't wait on it.
    expect(await (await script.response!).text()).toBe('/* v1 */');
    net.resolve(page('/* v2 */', 200, 'text/javascript'));
    await script.done();
    expect(await (await (await sw.caches.open(STATIC)).match('/theme-init.js'))!.text()).toBe('/* v2 */');
  });

  it('fetches theme-init.js when nothing is kept yet, and never keeps an HTML page in its place', async () => {
    const sw = startWorker();
    sw.fetch.mockResolvedValueOnce(page('<html>sign in</html>'));
    const first = sw.request('/theme-init.js', { mode: 'no-cors' });
    expect(await (await first.response!).text()).toBe('<html>sign in</html>');
    await first.done();
    expect(await (await sw.caches.open(STATIC)).match('/theme-init.js')).toBeUndefined();
    sw.fetch.mockResolvedValueOnce(page('/* v1 */', 200, 'text/javascript'));
    const second = sw.request('/theme-init.js', { mode: 'no-cors' });
    expect(await (await second.response!).text()).toBe('/* v1 */');
  });

  it('answers the note list from the copy, marked offline, when the network fails outright', async () => {
    const sw = startWorker();
    await (await sw.caches.open(DATA)).put('/api/bootstrap', json({ notes: [{ id: 'old' }] }));
    const res = await sw.request('/api/bootstrap', { mode: 'cors' }).response!;
    expect(await res.json()).toEqual({ notes: [{ id: 'old' }] });
    expect(res.headers.get('x-kb-offline')).toBe('1');
  });

  it('drops the list’s tag once saves are written into it: no longer the server’s answer as it was tagged', async () => {
    vi.useFakeTimers();
    const sw = startWorker();
    await (await sw.caches.open(DATA)).put('/api/bootstrap', json({ notes: [{ id: 'n1', version: 1 }], folders: [] }, { etag: '"t1"' }));
    const waits: Promise<unknown>[] = [];
    sw.listeners.message({ data: { type: 'note-saved', meta: { id: 'n1', version: 2 }, hidden: true }, waitUntil: (p: Promise<unknown>) => void waits.push(p) });
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all(waits);
    const kept = (await (await sw.caches.open(DATA)).match('/api/bootstrap'))!;
    expect((await kept.json()).notes).toEqual([{ id: 'n1', version: 2 }]);
    expect(kept.headers.get('etag')).toBeNull();
    expect(kept.headers.get('content-type')).toBe('application/json');
  });
});

describe('notes just saved', () => {
  const DATA = 'kb-v2-data';
  const meta = (id: string, version: number, extra: Record<string, unknown> = {}) => ({ id, title: `T${version}`, version, ...extra });

  /** The app telling the worker about a save; resolves once the worker is done with it. */
  async function saved(sw: ReturnType<typeof startWorker>, msg: Record<string, unknown>) {
    const waits: Promise<unknown>[] = [];
    sw.listeners.message({ data: { type: 'note-saved', ...msg }, waitUntil: (p: Promise<unknown>) => void waits.push(p) });
    await Promise.all(waits);
  }
  const kept = async (sw: ReturnType<typeof startWorker>, path: string) => {
    const res = await (await sw.caches.open(DATA)).match(path);
    return res ? res.json() : undefined;
  };
  const keep = async (sw: ReturnType<typeof startWorker>, path: string, body: unknown) =>
    (await sw.caches.open(DATA)).put(path, page(JSON.stringify(body), 200, 'application/json'));

  it('brings the offline copy of the note and of the note list up to date at once, new notes included', async () => {
    vi.useFakeTimers();
    const sw = startWorker();
    await keep(sw, '/api/notes/n1', { ...meta('n1', 3), content: 'old text' });
    await keep(sw, '/api/bootstrap', { notes: [meta('n1', 3), meta('n2', 1)], folders: [] });
    const done = Promise.all([
      saved(sw, { meta: meta('n1', 4), content: 'new text', base: 3 }),
      saved(sw, { meta: meta('n9', 1), content: 'made offline-ready' }),
    ]);
    await vi.advanceTimersByTimeAsync(60_500);
    await done;
    expect(await kept(sw, '/api/notes/n1')).toEqual({ ...meta('n1', 4), content: 'new text' });
    expect(await kept(sw, '/api/notes/n9')).toEqual({ ...meta('n9', 1), content: 'made offline-ready' });
    expect((await kept(sw, '/api/bootstrap')).notes).toEqual([meta('n1', 4), meta('n2', 1), meta('n9', 1)]);
  });

  it('rewrites the kept list at most every minute while the app is in use, sooner once it’s hidden, and at once when told', async () => {
    vi.useFakeTimers();
    const sw = startWorker();
    await keep(sw, '/api/bootstrap', { notes: [meta('n1', 1)], folders: [] });
    const listed = async () => (await kept(sw, '/api/bootstrap')).notes[0].version;
    // In use: saves gather for a while, then one rewrite.
    void saved(sw, { meta: meta('n1', 2) });
    await vi.advanceTimersByTimeAsync(30_000);
    void saved(sw, { meta: meta('n1', 3) });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await listed()).toBe(1);
    await vi.advanceTimersByTimeAsync(10_500);
    expect(await listed()).toBe(3);
    // Hidden (a phone locking): within moments.
    void saved(sw, { meta: meta('n1', 4), hidden: true });
    await vi.advanceTimersByTimeAsync(1600);
    expect(await listed()).toBe(4);
    // Told the app was hidden: what's waiting is written at once.
    void saved(sw, { meta: meta('n1', 5) });
    await vi.advanceTimersByTimeAsync(100);
    const waits: Promise<unknown>[] = [];
    sw.listeners.message({ data: { type: 'flush-list' }, waitUntil: (p: Promise<unknown>) => void waits.push(p) });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(waits);
    expect(await listed()).toBe(5);
  });

  it('keeps the text for a save that didn’t change it, and never goes back to an older version', async () => {
    vi.useFakeTimers();
    const sw = startWorker();
    await keep(sw, '/api/notes/n1', { ...meta('n1', 5), content: 'the text' });
    await keep(sw, '/api/bootstrap', { notes: [meta('n1', 5)], folders: [] });
    // Tags or a pin: the same version; a title on top of the text kept here: the next one.
    let done = saved(sw, { meta: meta('n1', 5, { tags: ['work'] }) });
    await vi.advanceTimersByTimeAsync(60_500);
    await done;
    expect(await kept(sw, '/api/notes/n1')).toEqual({ ...meta('n1', 5, { tags: ['work'] }), content: 'the text' });
    done = saved(sw, { meta: meta('n1', 6, { title: 'Renamed' }), base: 5 });
    await vi.advanceTimersByTimeAsync(60_500);
    await done;
    expect(await kept(sw, '/api/notes/n1')).toMatchObject({ version: 6, title: 'Renamed', content: 'the text' });
    // A slower save answered last: nothing goes back.
    done = saved(sw, { meta: meta('n1', 4), content: 'older' });
    await vi.advanceTimersByTimeAsync(60_500);
    await done;
    expect(await kept(sw, '/api/notes/n1')).toMatchObject({ version: 6, content: 'the text' });
    expect((await kept(sw, '/api/bootstrap')).notes[0]).toMatchObject({ version: 6 });
  });

  it('drops a kept text it can’t bring up to date (saved elsewhere since), so it’s read afresh, not shown stale', async () => {
    vi.useFakeTimers();
    const sw = startWorker();
    await keep(sw, '/api/notes/n1', { ...meta('n1', 2), content: 'two versions ago' });
    const done = saved(sw, { meta: meta('n1', 5, { title: 'Renamed' }), base: 4 });
    await vi.advanceTimersByTimeAsync(60_500);
    await done;
    expect(await kept(sw, '/api/notes/n1')).toBeUndefined();
  });

  it('ignores anything that isn’t a save it understands', async () => {
    const sw = startWorker();
    for (const data of [null, 'note-saved', { type: 'other' }, { type: 'note-saved', meta: { id: 7 } }, { type: 'note-saved', meta: { id: 'n1' } }]) {
      expect(() => sw.listeners.message({ data, waitUntil: () => undefined })).not.toThrow();
    }
    expect((await sw.caches.open(DATA)).entries.size).toBe(0);
  });
});

describe('files from earlier versions', () => {
  const OLD = ['/assets/index-OLD11111.js', '/excalidraw-assets/fonts/Excalifont/Excalifont-Regular-0ld0ld0ld0ld.woff2'];
  const NEW = ['/assets/index-NEW22222.js', '/excalidraw-assets/fonts/Excalifont/Excalifont-Regular-4e44e44e44e4.woff2'];
  const app = (script: string) => `<html><script type="module" src="${script}"></script></html>`;

  async function activate(sw: ReturnType<typeof startWorker>) {
    const waits: Promise<unknown>[] = [];
    sw.listeners.activate({ waitUntil: (p: Promise<unknown>) => void waits.push(p) });
    await Promise.all(waits);
  }
  async function cached(sw: ReturnType<typeof startWorker>) {
    return [...(await sw.caches.open(STATIC)).entries.keys()].sort();
  }

  it('go once the saved app page is this version’s, Excalidraw’s fonts included', async () => {
    const sw = startWorker({ buildAssets: NEW });
    const files = await sw.caches.open(STATIC);
    for (const path of [...OLD, ...NEW]) await files.put(path, page('bytes', 200, 'application/octet-stream'));
    await sw.savePage(app(NEW[0]));
    await activate(sw);
    expect(await cached(sw)).toEqual([...NEW].sort());
  });

  it('stay while the saved app page is still an older version’s (it needs them offline)', async () => {
    const sw = startWorker({ buildAssets: NEW });
    const files = await sw.caches.open(STATIC);
    for (const path of [...OLD, ...NEW]) await files.put(path, page('bytes', 200, 'application/octet-stream'));
    await sw.savePage(app(OLD[0]));
    await activate(sw);
    expect(await cached(sw)).toEqual([...OLD, ...NEW].sort());

    // Reloading the app brings this version's page, and with it the clean-up.
    sw.fetch.mockResolvedValue(page(app(NEW[0])));
    const open = sw.request('/', { cache: 'no-cache' });
    await open.response;
    await open.done();
    expect(await cached(sw)).toEqual([...NEW].sort());
  });
});

describe('drawings and notes kept for offline use', () => {
  const DATA = 'kb-v2-data';
  const json = (body: unknown) => page(JSON.stringify(body), 200, 'application/json');
  const keys = async (sw: ReturnType<typeof startWorker>) => [...(await sw.caches.open(DATA)).entries.keys()];
  const message = async (sw: ReturnType<typeof startWorker>, data: unknown) => {
    const waits: Promise<unknown>[] = [];
    sw.listeners.message({ data, waitUntil: (p: Promise<unknown>) => void waits.push(p) });
    await Promise.allSettled(waits);
  };

  it('keeps one copy of each drawing, by its address alone, however many saves’ addresses (?v=…) it’s read under', async () => {
    const sw = startWorker();
    sw.fetch.mockResolvedValueOnce(page('<svg>1</svg>', 200, 'image/svg+xml')).mockResolvedValueOnce(page('<svg>2</svg>', 200, 'image/svg+xml'));
    await sw.request('/api/drawings/d1.svg?v=111', { mode: 'no-cors' }).done();
    await sw.request('/api/drawings/d1.svg?v=222', { mode: 'no-cors' }).done();
    expect(await keys(sw)).toEqual(['/api/drawings/d1.svg']);
    expect(await (await (await sw.caches.open(DATA)).match('/api/drawings/d1.svg'))!.text()).toBe('<svg>2</svg>');
  });

  it('keeps copies of the drawings read most recently, up to a limit, and every note’s', async () => {
    const sw = startWorker();
    await (await sw.caches.open(DATA)).put('/api/notes/n1', json({ id: 'n1', version: 1 }));
    sw.fetch.mockImplementation(async () => page('<svg/>', 200, 'image/svg+xml'));
    for (let i = 0; i < 210; i++) await sw.request(`/api/drawings/d${i}.svg`, { mode: 'no-cors' }).done();
    expect((await keys(sw)).filter((k) => k.startsWith('/api/drawings/'))).toHaveLength(200);
    expect(await keys(sw)).not.toContain('/api/drawings/d9.svg');
    // d11 read again, so among the newest; one more drawing then makes room by dropping d10, not d11.
    await sw.request('/api/drawings/d11.svg', { mode: 'no-cors' }).done();
    await sw.request('/api/drawings/d210.svg', { mode: 'no-cors' }).done();
    const kept = await keys(sw);
    expect(kept.filter((k) => k.startsWith('/api/drawings/'))).toHaveLength(200);
    expect(kept).not.toContain('/api/drawings/d10.svg');
    expect(kept).toContain('/api/drawings/d11.svg');
    expect(kept).toContain('/api/drawings/d210.svg');
    expect(kept).toContain('/api/notes/n1');
  });

  it('drops the copies of a drawing just saved (they’re of the revision before), under any address', async () => {
    const sw = startWorker();
    const cache = await sw.caches.open(DATA);
    await cache.put('/api/drawings/d1.svg', page('<svg>old</svg>'));
    await cache.put('/api/drawings/d1.svg?v=9', page('<svg>older</svg>'));
    await cache.put('/api/drawings/d1/scene', json({ elements: [] }));
    await cache.put('/api/drawings/d2.svg', page('<svg>another</svg>'));
    await message(sw, { type: 'drawing-saved', id: 'd1' });
    expect(await keys(sw)).toEqual(['/api/drawings/d2.svg']);
  });

  it('still answers with the network when the copy can’t be kept (storage full), not with the old copy as if offline', async () => {
    const sw = startWorker();
    const cache = await sw.caches.open(DATA);
    await cache.put('/api/notes/n1', json({ id: 'n1', version: 1 }));
    cache.put = async () => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    };
    sw.fetch.mockResolvedValue(json({ id: 'n1', version: 2 }));
    const res = await sw.request('/api/notes/n1', { mode: 'cors' }).response!;
    expect(res.headers.get('x-kb-offline')).toBeNull();
    expect(await res.json()).toEqual({ id: 'n1', version: 2 });
  });

  it('never takes the kept copy of a note back to an older version (an answer that arrived after a save it heard of)', async () => {
    const sw = startWorker();
    const cache = await sw.caches.open(DATA);
    await cache.put('/api/notes/n1', json({ id: 'n1', version: 5, content: 'saved here' }));
    sw.fetch.mockResolvedValue(json({ id: 'n1', version: 4, content: 'before that save' }));
    const list = sw.request('/api/notes/n1', { mode: 'cors' });
    // The app still gets the server's answer…
    expect(await (await list.response!).json()).toMatchObject({ version: 4 });
    await list.done();
    // …but the copy kept for offline stays the newer one.
    expect(await (await cache.match('/api/notes/n1'))!.json()).toMatchObject({ version: 5, content: 'saved here' });
  });
});

describe('signing out of the device', () => {
  const DATA = 'kb-v2-data';

  it('lets go of what was still to be written (a note saved just before), says when it’s ready, and writes nothing after', async () => {
    vi.useFakeTimers();
    const sw = startWorker();
    const cache = await sw.caches.open(DATA);
    await cache.put('/api/bootstrap', page(JSON.stringify({ notes: [] }), 200, 'application/json'));
    const waits: Promise<unknown>[] = [];
    const waitUntil = (p: Promise<unknown>) => void waits.push(p);
    // A save answered a moment before signing out, and the sign-out right behind it.
    sw.listeners.message({ data: { type: 'note-saved', meta: { id: 'n1', version: 2, title: 'Private' }, content: 'private text' }, waitUntil });
    const port = { postMessage: vi.fn() };
    sw.listeners.message({ data: { type: 'signed-out' }, ports: [port], waitUntil });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.allSettled(waits);
    expect(port.postMessage).toHaveBeenCalledWith('done');
    // The page now deletes the caches; nothing queued before writes into them afterwards.
    await sw.caches.delete(DATA);
    await vi.advanceTimersByTimeAsync(65_000);
    await Promise.allSettled(waits);
    expect((await sw.caches.keys()).includes(DATA)).toBe(false);
  });
});

describe('receiving a share', () => {
  function share(sw: ReturnType<typeof startWorker>, form: FormData) {
    let response: Promise<Response> | null = null;
    sw.listeners.fetch({
      request: { url: `${ORIGIN}/share`, method: 'POST', formData: async () => form },
      respondWith: (p: Promise<Response>) => void (response = Promise.resolve(p)),
      waitUntil: () => undefined,
    });
    return response!;
  }

  it('keeps its files, then its details, and opens the app to ask about it', async () => {
    const sw = startWorker();
    const form = new FormData();
    form.set('text', 'look at this');
    form.append('files', new File(['one'], 'a.jpg', { type: 'image/jpeg' }));
    const res = await share(sw, form);
    expect(res.headers.get('location')).toMatch(/\/\?share=[a-z0-9]+$/);
    const keys = [...(await sw.caches.open('kb-share')).entries.keys()];
    expect(keys.map((k) => k.replace(/\/share\/[^/]+\//, '/share/<id>/'))).toEqual(['/__kb/share/<id>/0', '/__kb/share/<id>/meta']);
  });

  it('leaves nothing behind when storage fills up as it arrives (its files would never be offered, nor cleared away)', async () => {
    const sw = startWorker();
    const cache = await sw.caches.open('kb-share');
    const put = cache.put.bind(cache);
    cache.put = async (req: string | { url: string }, res: Response) => {
      if (String(typeof req === 'string' ? req : req.url).endsWith('/1')) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      return put(req, res);
    };
    const form = new FormData();
    form.append('files', new File(['one'], 'a.jpg', { type: 'image/jpeg' }));
    form.append('files', new File(['two'], 'b.mov', { type: 'video/quicktime' }));
    const res = await share(sw, form);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/?share=failed`);
    expect(cache.entries.size).toBe(0);
  });
});

describe('the room kept files take', () => {
  const FILES = 'kb-v2-files';
  const file = (size: number) => {
    const res = new Response(new Uint8Array(size), { status: 200, headers: { 'content-type': 'image/png' } });
    Object.defineProperty(res, 'type', { value: 'basic' });
    return res;
  };
  async function open(sw: ReturnType<typeof startWorker>, path: string, size: number) {
    sw.fetch.mockImplementation(async () => file(size));
    const r = sw.request(path, { mode: 'no-cors' });
    await (await r.response!).arrayBuffer();
    await r.done();
  }
  const kept = async (sw: ReturnType<typeof startWorker>) =>
    [...(await sw.caches.open(FILES)).entries.keys()].filter((k) => k.startsWith('/api/')).sort();

  it('is a tenth of what the browser lets the site store, when that’s under the usual limit (a phone short of space)', async () => {
    const sw = startWorker({ storageQuota: 50_000 });
    for (const id of ['f1', 'f2', 'f3']) await open(sw, `/api/files/${id}/a.png`, 2000);
    // 6,000 bytes against 5,000: the one opened longest ago goes.
    expect(await kept(sw)).toEqual(['/api/files/f2/a.png', '/api/files/f3/a.png']);
  });

  it('is made when storage refuses a file: the files opened longest ago go, and the new one is kept', async () => {
    const sw = startWorker();
    const cache = await sw.caches.open(FILES);
    const put = cache.put.bind(cache);
    const used = () => [...cache.entries.values()].reduce((n, r) => n + Number(r.headers.get('x-kb-size') || 0), 0);
    // Storage itself holds 5,000 bytes of files, whatever the limits say.
    cache.put = async (req: string | { url: string }, res: Response) => {
      if (used() + Number(res.headers.get('x-kb-size') || 0) > 5000) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      return put(req, res);
    };
    for (const id of ['f1', 'f2', 'f3']) await open(sw, `/api/files/${id}/a.png`, 2000);
    expect(await kept(sw)).toEqual(['/api/files/f2/a.png', '/api/files/f3/a.png']);
  });
});

describe('keeping the app itself for offline use', () => {
  const CORE = ['/assets/NoteView-abc.js', '/assets/index-abc.js', '/assets/index-abc.css'];
  const script = () => page('export {}', 200, 'text/javascript');
  /** What the app sends once it's open and idle; resolves when the worker is done with it. */
  async function keepApp(sw: ReturnType<typeof startWorker>) {
    const waits: Promise<unknown>[] = [];
    sw.listeners.message({ data: { type: 'keep-app' }, waitUntil: (p: Promise<unknown>) => void waits.push(p) });
    await Promise.all(waits);
  }
  const files = async (sw: ReturnType<typeof startWorker>) => [...(await sw.caches.open(STATIC)).entries.keys()].filter((k) => k.startsWith('/assets/')).sort();
  const online = (sw: ReturnType<typeof startWorker>) =>
    sw.fetch.mockImplementation(async (req) => {
      const path = new URL(req.url).pathname;
      if (path === '/') return page('<html>app</html>');
      return path === '/api/bootstrap' ? page('{"notes":[]}', 200, 'application/json') : script();
    });

  it('keeps the page and what it opens and edits with, so a first visit can go offline', async () => {
    const sw = startWorker({ coreAssets: CORE });
    online(sw);
    await keepApp(sw);
    expect(await sw.savedPage()).toBe('<html>app</html>');
    expect(await files(sw)).toEqual([...CORE].sort());
    // Offline from then on: the app opens, and the editor's code is there for it.
    sw.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await (await sw.request('/note/abc').response!).text()).toBe('<html>app</html>');
    expect((await sw.request(CORE[0], { mode: 'cors' }).response!).status).toBe(200);
  });

  it('keeps the note list too, which a first visit read before this worker was in charge, and not one already kept', async () => {
    const list = JSON.stringify({ notes: [{ id: 'a' }] });
    const answer = () => page(list, 200, 'application/json');
    const sw = startWorker({ coreAssets: CORE });
    sw.fetch.mockImplementation(async (req) => {
      const path = new URL(req.url).pathname;
      return path === '/' ? page('<html>app</html>') : path === '/api/bootstrap' ? answer() : script();
    });
    await keepApp(sw);
    sw.fetch.mockClear();
    await keepApp(sw);
    expect(sw.fetch.mock.calls.filter(([req]) => req.url.includes('/api/bootstrap'))).toEqual([]);
    sw.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    const opened = await sw.request('/api/bootstrap', { mode: 'cors' }).response!;
    expect(await opened.text()).toBe(list);
    expect(opened.headers.get('x-kb-offline')).toBe('1');
  });

  it('asks only for what isn’t kept already', async () => {
    const sw = startWorker({ coreAssets: CORE });
    online(sw);
    await keepApp(sw);
    sw.fetch.mockClear();
    await keepApp(sw);
    expect(sw.fetch.mock.calls.map(([req]) => new URL(req.url).pathname).filter((p) => p === '/' || p.startsWith('/assets/'))).toEqual([]);
  });

  it('keeps no sign-in page as the app, and stops where the connection does (the rest another time)', async () => {
    const sw = startWorker({ coreAssets: CORE });
    sw.fetch.mockImplementation(async (req) => {
      const path = new URL(req.url).pathname;
      if (path === '/') return page('<html>Sign in</html>', 403);
      if (path === CORE[1]) throw new TypeError('Failed to fetch');
      return script();
    });
    await keepApp(sw);
    expect(await sw.savedPage()).toBeUndefined();
    expect(await files(sw)).toEqual([CORE[0]]);
    online(sw);
    await keepApp(sw);
    expect(await files(sw)).toEqual([...CORE].sort());
  });

  it('puts nothing back once signed out meanwhile', async () => {
    const sw = startWorker({ coreAssets: CORE });
    const first = pending();
    sw.fetch.mockImplementation((req) => (new URL(req.url).pathname === '/' ? first.promise : Promise.resolve(script())));
    const kept = keepApp(sw);
    await Promise.resolve();
    sw.listeners.message({ data: { type: 'signed-out' } });
    first.resolve(page('<html>app</html>'));
    await kept;
    expect(await sw.savedPage()).toBeUndefined();
    expect(await files(sw)).toEqual([]);
  });

  it('puts nothing back by one still waiting its turn when signed out, nor the note list by one part way', async () => {
    const sw = startWorker({ coreAssets: CORE });
    const list = pending();
    sw.fetch.mockImplementation((req) => {
      const path = new URL(req.url).pathname;
      if (path === '/api/bootstrap') return list.promise;
      return Promise.resolve(path === '/' ? page('<html>app</html>') : script());
    });
    const one = keepApp(sw);
    const two = keepApp(sw);
    await vi.waitFor(() => expect(sw.fetch).toHaveBeenCalledTimes(1));
    sw.listeners.message({ data: { type: 'signed-out' } });
    list.resolve(page('{"notes":[]}', 200, 'application/json'));
    await one;
    await two;
    expect(await sw.savedPage()).toBeUndefined();
    expect(await files(sw)).toEqual([]);
    expect([...(await sw.caches.open('kb-v2-data')).entries.keys()]).toEqual([]);
    expect(sw.fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the page alone in development, where there’s no list', async () => {
    const sw = startWorker();
    online(sw);
    await keepApp(sw);
    expect(await sw.savedPage()).toBe('<html>app</html>');
    expect(await files(sw)).toEqual([]);
  });
});
