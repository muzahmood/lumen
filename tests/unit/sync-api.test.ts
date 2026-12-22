// @vitest-environment jsdom
/**
 * How the API client (src/lib/api.ts) reads the server's answers, apart from encryption itself: what
 * counts as offline (retried), as a refusal, or as the sign-in session ending; the shared budget for
 * requests that outlive the page; and only ever taking the item that was asked for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptText, newMasterKey } from '../../src/lib/crypto';
import { json, NOW } from './cov-helpers';

let apiMod: typeof import('../../src/lib/api');
let api: typeof import('../../src/lib/api')['api'];
let key: CryptoKey;

/** What's sent and opened goes through the codec: unlocked with a key of its own. */
async function unlock() {
  key = await newMasterKey();
  apiMod.setCodec((await import('../../src/lib/e2ee')).createCodec(key));
}


interface Call {
  path: string;
  init: RequestInit;
}
let calls: Call[] = [];
/** The next answers, in order; a function is called with the request. */
let answers: Array<Response | Error | ((c: Call) => Promise<Response>)> = [];

const meta = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  folder_id: null,
  title: 'T',
  excerpt: '',
  info: {},
  tags: [],
  pinned: false,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
  deleted_at: null,
  ...extra,
});

beforeEach(async () => {
  localStorage.clear();
  calls = [];
  answers = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit = {}) => {
      const call = { path, init };
      calls.push(call);
      const next = answers.shift();
      if (!next) return json(200, { ok: true });
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(call) : next;
    }),
  );
  vi.resetModules();
  apiMod = await import('../../src/lib/api');
  api = apiMod.api;
});

afterEach(() => {
  apiMod.setCodec(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('what counts as offline', () => {
  it('a request that never reaches the server is a dropped connection', async () => {
    answers = [new TypeError('Failed to fetch')];
    await expect(api.me()).rejects.toBeInstanceOf(apiMod.NetworkError);
  });

  it('a reply cut off partway is a dropped connection too', async () => {
    answers = [new Response('{"id":"a","tit', { status: 200, headers: { 'content-type': 'application/json' } })];
    await expect(api.getNote('a')).rejects.toBeInstanceOf(apiMod.NetworkError);
  });

  it('a request that hangs is given up after a while as a dropped connection', async () => {
    await unlock();
    const timer = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal);
    answers = [
      ({ init }) =>
        new Promise((_, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
        }),
    ];
    const pending = api.updateNote('a', { content: 'x' });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    timer.abort(new DOMException('timed out', 'TimeoutError'));
    await expect(pending).rejects.toBeInstanceOf(apiMod.NetworkError);
  });

  it('a request the app cancels itself stays a cancellation, and says nothing about the connection', async () => {
    await unlock();
    const heard: boolean[] = [];
    apiMod.onReachabilityChange((r) => heard.push(r));
    const ctl = new AbortController();
    answers = [
      ({ init }) =>
        new Promise((_, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
        }),
    ];
    const pending = api.updateNote('a', { pinned: true }, { signal: ctl.signal });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    ctl.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(heard).toEqual([]);
  });
});

describe('telling the app it’s offline', () => {
  const dropped = () => new TypeError('Failed to fetch');
  let heard: boolean[];

  beforeEach(() => {
    heard = [];
    apiMod.onReachabilityChange((r) => heard.push(r));
  });

  it('as soon as a request doesn’t get through, and online again with the next that gets any answer', async () => {
    answers = [dropped()];
    await expect(api.me()).rejects.toBeInstanceOf(apiMod.NetworkError);
    expect(heard).toEqual([false]);
    expect(apiMod.serverReachable()).toBe(false);
    answers = [json(500, { error: 'boom', message: 'Broken.' })];
    await expect(api.me()).rejects.toBeInstanceOf(apiMod.ApiError);
    expect(heard).toEqual([false, true]);
    expect(apiMod.serverReachable()).toBe(true);
  });

  it('an answer from the service worker’s offline copy is a request that didn’t get through', async () => {
    answers = [json(200, { email: null }, { 'x-kb-offline': '1' })];
    expect(await api.me()).toEqual({ email: null });
    expect(heard).toEqual([false]);
  });

  it('a file the service worker kept on the device says nothing about the server: offline stays offline', async () => {
    answers = [dropped(), json(200, { email: null }, { 'x-kb-cached': '1' })];
    await expect(api.me()).rejects.toBeInstanceOf(apiMod.NetworkError);
    await api.me();
    expect(heard).toEqual([false]);
    expect(apiMod.serverReachable()).toBe(false);
  });
});

describe('the sign-in session ending', () => {
  it('is a 401, a redirect to the sign-in page, or a sign-in page in place of JSON', async () => {
    const ended = vi.fn();
    apiMod.onAuthExpired(ended);
    answers = [
      new Response('', { status: 401 }),
      { type: 'opaqueredirect', status: 0, ok: false, headers: new Headers() } as unknown as Response,
      new Response('<html>Sign in</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    ];
    for (let i = 0; i < 3; i++) await expect(api.getNote('a')).rejects.toMatchObject({ status: 401, code: 'auth' });
    expect(ended).toHaveBeenCalledTimes(3);
  });

  it('isn’t an error page from Cloudflare itself, which is a passing server problem', async () => {
    const ended = vi.fn();
    apiMod.onAuthExpired(ended);
    answers = [new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })];
    await expect(api.getNote('a')).rejects.toMatchObject({ status: 502, code: 'http' });
    expect(ended).not.toHaveBeenCalled();
  });
});

describe('the server’s refusals', () => {
  it('carry its code, message and the data that came with them', async () => {
    answers = [json(409, { error: 'conflict', message: 'Changed elsewhere.', now: 5 })];
    const err = await api.me().catch((e) => e);
    expect(err).toBeInstanceOf(apiMod.ApiError);
    expect(err).toMatchObject({ status: 409, code: 'conflict', message: 'Changed elsewhere.' });
    expect(err.data.now).toBe(5);
  });
});

describe('requests that outlive the page', () => {
  it('share one budget: a save that doesn’t fit goes as a normal request', async () => {
    await unlock();
    const big = 'x'.repeat(24_000); // about 32 KB once encrypted
    let release!: () => void;
    answers = [() => new Promise((r) => (release = () => r(json(200, meta('a'))))), json(200, meta('b'))];
    const first = api.updateNote('a', { content: big }, { keepalive: true });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await api.updateNote('b', { content: big }, { keepalive: true });
    expect(calls.map((c) => !!c.init.keepalive)).toEqual([true, false]);
    release();
    await first;
    // Once the first is done, its share is free again.
    answers = [json(200, meta('c'))];
    await api.updateNote('c', { content: big }, { keepalive: true });
    expect(calls[2].init.keepalive).toBe(true);
  });

  it('frees a request’s share when it fails too', async () => {
    await unlock();
    const big = 'x'.repeat(24_000);
    answers = [new TypeError('Failed to fetch'), json(200, meta('a'))];
    await expect(api.updateNote('a', { content: big }, { keepalive: true })).rejects.toBeInstanceOf(apiMod.NetworkError);
    await api.updateNote('a', { content: big }, { keepalive: true });
    expect(calls.map((c) => !!c.init.keepalive)).toEqual([true, true]);
  });
});

describe('the item asked for, and only that', () => {
  it('takes from a batch only the notes asked for', async () => {
    answers = [json(200, { notes: [{ ...meta('a'), content: '' }, { ...meta('zzz'), content: '' }, null, { id: 7 }] })];
    expect((await api.rawNotes(['a', 'b'])).map((n) => n.id)).toEqual(['a']);
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ ids: ['a', 'b'] });
  });

  it('asks nothing for an empty batch', async () => {
    expect(await api.rawNotes([])).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('refuses a changed note, a trashed one or a restored one that isn’t the one asked for', async () => {
    await unlock();
    answers = [json(200, meta('b')), json(200, meta('b')), json(200, meta('b'))];
    await expect(api.updateNote('a', { pinned: true })).rejects.toMatchObject({ code: 'wrong_item' });
    await expect(api.trashNote('a')).rejects.toMatchObject({ code: 'wrong_item' });
    await expect(api.restoreNote('a')).rejects.toMatchObject({ code: 'wrong_item' });
  });

  it('refuses a new note answered under another id than the one chosen for it', async () => {
    await unlock();
    answers = [json(200, meta('someone-else'))];
    await expect(api.createNote({ title: 'x', content: 'y' })).rejects.toMatchObject({ code: 'wrong_item' });
  });

  it('doesn’t show another note’s text as the version a conflict is with', async () => {
    await unlock();
    const other = { ...meta('b', { enc: true }), content: await encryptText(key, 'other note', 'lumen/1/note/b/content'), sealed: {} };
    answers = [json(409, { error: 'conflict', message: 'Changed elsewhere.', note: other })];
    const err = await api.updateNote('a', { content: 'x', baseVersion: 1 }).catch((e) => e);
    expect(err).toMatchObject({ code: 'conflict' });
    expect(err.data.note).toBeUndefined();
  });

  it('deletes a note for good', async () => {
    answers = [json(200, { ok: true, deleted: true })];
    expect(await api.deleteNote('a')).toEqual({ ok: true, deleted: true });
    expect(calls[0].path).toBe('/api/notes/a');
    expect(calls[0].init.method).toBe('DELETE');
  });
});

describe('opening a note offline', () => {
  it('falls back to the copy on the device only when the server can’t be reached', async () => {
    const offline = vi.fn(async (id: string) => ({ ...meta(id), content: 'kept here' }));
    apiMod.setNoteHooks({ fetched: () => undefined, offline });
    answers = [new TypeError('Failed to fetch'), json(404, { error: 'not_found', message: 'Note not found.' })];
    expect((await api.getNote('a')).content).toBe('kept here');
    await expect(api.getNote('a')).rejects.toMatchObject({ code: 'not_found' });
    expect(offline).toHaveBeenCalledTimes(1);
  });

  it('still says offline when there’s no copy on the device either', async () => {
    apiMod.setNoteHooks({ fetched: () => undefined, offline: async () => null });
    answers = [new TypeError('Failed to fetch')];
    await expect(api.getNote('a')).rejects.toBeInstanceOf(apiMod.NetworkError);
  });

  it('tells the on-device copy about every note fetched, as the server sent it', async () => {
    await unlock();
    const fetched = vi.fn();
    apiMod.setNoteHooks({ fetched, offline: async () => null });
    const raw = { ...meta('a', { enc: true }), content: await encryptText(key, 'hello', 'lumen/1/note/a/content'), sealed: {} };
    answers = [json(200, raw)];
    expect((await api.getNote('a')).content).toBe('hello');
    expect(fetched).toHaveBeenCalledWith(raw);
  });
});

describe('refreshing the note list', () => {
  // Locked, the list comes as the server sent it.
  const list = (title: string) => ({ me: {}, notes: [meta('a', { title })], folders: [] });
  const ifNoneMatch = (c: Call) => new Headers(c.init.headers).get('if-none-match');
  const listCalls = () => calls.filter((c) => c.path === '/api/bootstrap');

  it('asks only if it changed since the list it has, and on "not modified" uses that list again', async () => {
    answers = [json(200, list('First'), { etag: '"t1"' }), new Response(null, { status: 304, headers: { etag: '"t1"' } })];
    const first = await api.bootstrap();
    expect(ifNoneMatch(listCalls()[0])).toBeNull();
    const again = await api.bootstrap();
    expect(ifNoneMatch(listCalls()[1])).toBe('"t1"');
    expect(again.notes).toEqual(first.notes);
    expect(again.offline).toBeUndefined();
    // A copy each time: what's done with one (the welcome note added to it, say) doesn't reach the next.
    again.notes.push(meta('b'));
    answers = [new Response(null, { status: 304, headers: { etag: '"t1"' } })];
    expect((await api.bootstrap()).notes.map((n) => n.id)).toEqual(['a']);
  });

  it('takes the new list and its tag once something changed', async () => {
    answers = [json(200, list('First'), { etag: '"t1"' }), json(200, list('Second'), { etag: '"t2"' }), new Response(null, { status: 304 })];
    await api.bootstrap();
    expect((await api.bootstrap()).notes[0].title).toBe('Second');
    expect((await api.bootstrap()).notes[0].title).toBe('Second');
    expect(ifNoneMatch(listCalls()[2])).toBe('"t2"');
  });

  it('never keeps the tag of the service worker’s offline copy, whose list may have moved on from it', async () => {
    answers = [
      json(200, list('First'), { etag: '"t1"' }),
      json(200, list('Offline'), { etag: '"t0"', 'x-kb-offline': '1' }),
      new Response(null, { status: 304, headers: { etag: '"t1"' } }),
    ];
    await api.bootstrap();
    const offline = await api.bootstrap();
    expect(offline.offline).toBe(true);
    expect(offline.notes[0].title).toBe('Offline');
    // Still asked with the server's own tag, and answered with the server's own list.
    const after = await api.bootstrap();
    expect(ifNoneMatch(listCalls()[2])).toBe('"t1"');
    expect(after.notes[0].title).toBe('First');
  });
});
