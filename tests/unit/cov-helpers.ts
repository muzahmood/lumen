/**
 * Helpers for the cov-*.test.ts files: a stand-in server that keeps notes the way the Worker does and
 * lets each test add or replace routes, encrypted rows made with the app's own contexts, and loading
 * the app's modules afresh for each test.
 */
import { vi } from 'vitest';
import {
  decryptBytes,
  decryptText,
  encryptBytes,
  encryptText,
  formatRecoveryKey,
  fromBase64Url,
  newMasterKey,
  passphraseKey,
  randomBytes,
  recoveryWrappingKey,
  toBase64Url,
  unwrapKey,
  wrapKey,
} from '../../src/lib/crypto';
import type { KeyringData, NoteLinks } from '../../src/lib/types';

export const NOW = 1_700_000_000_000;

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/**
 * Lets real async work (WebCrypto, IndexedDB, reading a response) finish: fake timers don't cover it. At
 * least `rounds` turns, and on until no WebCrypto is under way (it runs off the main thread, slower on a busy machine).
 */
export async function settle(rounds = 40) {
  trackCrypto();
  for (let i = 0; i < 100_000; i++) {
    await new Promise((r) => setImmediate(r));
    if (i >= rounds && busy.count === 0) break;
  }
}

export function polyfillMatchMedia() {
  if (typeof window === 'undefined') return;
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
}

/**
 * Work still under way that a test should wait for: requests to the stand-in server and WebCrypto
 * operations (encrypting and decrypting run off the main thread, and take longer on a busy machine).
 */
export const busy = {
  count: 0,
  /** WebCrypto alone: what a wait still waits for when a test holds a request open on purpose. */
  crypto: 0,
  lastChange: 0,
  start() {
    this.count++;
    this.lastChange = performance.now();
  },
  end() {
    this.count--;
    this.lastChange = performance.now();
  },
};

export function trackCrypto() {
  const subtle = globalThis.crypto?.subtle as (SubtleCrypto & { __tracked?: boolean }) | undefined;
  if (!subtle || subtle.__tracked) return;
  for (const name of ['encrypt', 'decrypt', 'digest', 'importKey', 'exportKey', 'deriveKey', 'deriveBits', 'wrapKey', 'unwrapKey', 'generateKey', 'sign', 'verify'] as const) {
    const original = (subtle[name] as (...a: unknown[]) => Promise<unknown>).bind(subtle);
    Object.defineProperty(subtle, name, {
      configurable: true,
      value: (...args: unknown[]) => {
        busy.start();
        busy.crypto++;
        return original(...args).finally(() => {
          busy.end();
          busy.crypto--;
        });
      },
    });
  }
  Object.defineProperty(subtle, '__tracked', { value: true });
}

/* ------------------------------------------------------------ rows --- */

export interface Row {
  id: string;
  folder_id: string | null;
  title: string;
  excerpt: string;
  info: Record<string, unknown>;
  tags: string[];
  pinned: boolean;
  version: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  content: string;
  enc?: boolean;
  sealed?: Record<string, string>;
  kgen?: number;
  links?: NoteLinks;
}

export const at = (id: string, field: string) => `lumen/1/note/${id}/${field}`;

export function plainRow(id: string, fields: Partial<Row> = {}): Row {
  return {
    id,
    folder_id: null,
    title: `Note ${id}`,
    excerpt: '',
    info: {},
    tags: [],
    pinned: false,
    version: 1,
    created_at: NOW,
    updated_at: NOW,
    deleted_at: null,
    content: '',
    enc: false,
    ...fields,
  };
}

/**
 * An encrypted note as the server stores it. Its sealed preview holds `excerpt` (or the text's start),
 * `info` and `links` (by default none; `null` leaves them out, as previews made by older versions did).
 */
export async function sealedRow(
  key: CryptoKey,
  id: string,
  opts: { title?: string; content?: string; tags?: string[]; links?: NoteLinks | null; pv?: number } & Omit<Partial<Row>, 'links'> = {},
): Promise<Row> {
  const { title = `Note ${id}`, content = '', tags = [], links = { n: [], w: [] }, pv = 6, ...fields } = opts;
  const preview: Record<string, unknown> = { v: pv, e: fields.excerpt ?? content.slice(0, 60), i: fields.info ?? {} };
  if (links) preview.l = links;
  return {
    ...plainRow(id, fields),
    title: '',
    tags: [],
    enc: true,
    kgen: fields.kgen ?? 0,
    content: await encryptText(key, content, at(id, 'content')),
    sealed: {
      t: await encryptText(key, title, at(id, 'title')),
      g: await encryptText(key, JSON.stringify(tags), at(id, 'tags')),
      p: await encryptText(key, JSON.stringify(preview), at(id, 'preview')),
    },
  };
}

export const metaOf = ({ content: _c, ...meta }: Row) => meta;

/* ---------------------------------------------------------- server --- */

export interface Req {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  /** With the stand-in's `key` set, a note's text as the app sent it, decrypted (`sent` keeps it as sent). */
  body: any;
  sent?: any;
  rawBody: unknown;
  keepalive?: boolean;
  signal?: AbortSignal | null;
}

type Handler = (req: Req) => Response | undefined | Promise<Response | undefined>;

/** A note's text as the app sends it (`enc`, `content` and `sealed`), opened with `key`: what tests can read. */
async function openSent(key: CryptoKey, id: string, body: Record<string, any>) {
  const open = (cipher: string, field: string) => decryptText(key, cipher, at(id, field));
  const { enc: _e, sealed = {}, ...plain } = body;
  if (typeof body.content === 'string') plain.content = await open(body.content, 'content');
  if (sealed.t) plain.title = await open(sealed.t, 'title');
  if (sealed.g) plain.tags = JSON.parse(await open(sealed.g, 'tags'));
  if (sealed.p) {
    const p = JSON.parse(await open(sealed.p, 'preview'));
    Object.assign(plain, { excerpt: p.e, info: p.i, links: p.l });
  }
  return plain;
}

const folderName = (id: string) => `lumen/1/folder/${id}/name`;

/** Notes, versions and folders kept readable (not `enc`) in an answer, encrypted as the Worker would send them. */
async function sealAnswer(key: CryptoKey, value: any, noteId?: string): Promise<any> {
  if (Array.isArray(value)) return Promise.all(value.map((v) => sealAnswer(key, v, noteId)));
  if (!value || typeof value !== 'object' || value.enc === true) return value;
  if (typeof value.id === 'string' && 'parent_id' in value && typeof value.name === 'string') {
    return { ...value, name: '', enc: true, sealed: await encryptText(key, value.name, folderName(value.id)) };
  }
  const sealedTitle = async (id: string) => ({ t: await encryptText(key, value.title ?? '', at(id, 'title')) });
  if (typeof value.id === 'string' && typeof value.version === 'number' && 'title' in value) {
    const { links, ...row } = value;
    const sealed = await sealedRow(key, value.id, { ...row, content: value.content ?? '', links: links ?? { n: [], w: [] } });
    const out: Record<string, unknown> = { ...sealed, excerpt: '', info: {} };
    if (!('content' in value)) delete out.content;
    return out;
  }
  // A saved version: of the note it names, or (in a note's list of them) the note asked for.
  const vid = typeof value.note_id === 'string' ? value.note_id : noteId;
  if (typeof value.id === 'number' && vid && 'title' in value) {
    const content = typeof value.content === 'string' ? { content: await encryptText(key, value.content, at(vid, 'content')) } : {};
    // A list's `size` is the stored ciphertext's length.
    const size = typeof value.size === 'number' ? { size: 3 + Math.ceil(((28 + value.size) * 4) / 3) } : {};
    return { ...value, ...content, ...size, title: '', enc: true, sealed: await sealedTitle(vid) };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = await sealAnswer(key, v, noteId);
  return out;
}

/**
 * A stand-in server, installed as fetch: notes in `rows` (list, get, batch, create, patch, trash,
 * restore, delete, empty the trash) refused and remembered as the Worker does (a stale save, a taken
 * id or deleting a note that isn't in the trash: 409; `?ifVersion=`), anything else from `on(...)`,
 * which tests add (checked first, newest first).
 *
 * With `key` set (the key the test unlocked the app with), it reads what the app encrypts: notes,
 * folders' names and settings are kept readable (`rows`) and logged readable (`body`), and sent back
 * encrypted, so tests can say what was saved while the app does everything it does for real.
 */
export function standInServer() {
  const rows = new Map<string, Row>();
  const folders: Array<Record<string, unknown>> = [];
  const log: Req[] = [];
  const handlers: Array<{ method: string; path: string | RegExp; fn: Handler }> = [];
  let created = 0;
  let key: CryptoKey | null = null;

  const bootstrap = () =>
    json(200, {
      me: {},
      notes: [...rows.values()].map(metaOf),
      folders,
      serverTime: NOW,
    });

  function notes(req: Req): Response {
    const b = req.body ?? {};
    const one = /^\/api\/notes\/([^/]+)$/.exec(req.path);
    const action = /^\/api\/notes\/([^/]+)\/(trash|restore)$/.exec(req.path);
    if (req.method === 'GET' && req.path === '/api/bootstrap') return bootstrap();
    if (req.method === 'POST' && req.path === '/api/notes/batch') {
      return json(200, { notes: (b.ids as string[]).filter((id) => rows.has(id)).map((id) => rows.get(id)!) });
    }
    if (req.method === 'POST' && req.path === '/api/trash/empty') {
      const gone = [...rows.values()].filter((r) => r.deleted_at);
      gone.forEach((r) => rows.delete(r.id));
      return json(200, { ok: true, deleted: gone.length });
    }
    if (req.method === 'POST' && req.path === '/api/notes') {
      const id = (b.id as string) ?? `srv${++created}`;
      const there = rows.get(id);
      if (there && !b.restore) return json(409, { error: 'exists', message: 'A note with this id already exists.', note: there });
      const row = plainRow(id, {
        folder_id: b.folder_id ?? null,
        title: b.title ?? '',
        tags: b.tags ?? [],
        pinned: !!b.pinned,
        content: b.content ?? '',
        created_at: Date.now(),
        updated_at: Date.now(),
        ...(b.excerpt !== undefined ? { excerpt: b.excerpt, info: b.info, links: b.links } : {}),
        ...(b.enc ? { enc: true, sealed: b.sealed, kgen: b.kgen ?? 0, title: '', tags: [] } : {}),
      });
      rows.set(id, row);
      return json(201, metaOf(row));
    }
    if (action && req.method === 'POST') {
      const row = rows.get(action[1]);
      if (!row) return json(404, { error: 'not_found', message: 'Note not found.' });
      row.deleted_at = action[2] === 'trash' ? Date.now() : null;
      return json(200, metaOf(row));
    }
    if (one && req.method === 'GET') {
      const row = rows.get(one[1]);
      return row ? json(200, row) : json(404, { error: 'not_found', message: 'Note not found.' });
    }
    if (one && req.method === 'DELETE') {
      const ifVersion = req.query.get('ifVersion');
      if (ifVersion === null && rows.has(one[1]) && !rows.get(one[1])!.deleted_at) return json(409, { error: 'not_in_trash', message: 'Not in the trash.' });
      const deleted = rows.has(one[1]) && (ifVersion === null || Number(ifVersion) === rows.get(one[1])!.version);
      if (deleted) rows.delete(one[1]);
      return json(200, { ok: true, deleted });
    }
    if (one && req.method === 'PATCH') {
      const row = rows.get(one[1]);
      if (!row) return json(404, { error: 'not_found', message: 'Note not found.' });
      const textChanged =
        (typeof b.content === 'string' && b.content !== row.content) ||
        (typeof b.title === 'string' && b.title !== row.title) ||
        (b.sealed?.t !== undefined && b.sealed.t !== row.sealed?.t);
      // As the Worker: text sent from an older version conflicts even when it changes nothing.
      const sendsText = textChanged || 'title' in b || 'content' in b;
      if (sendsText && typeof b.baseVersion === 'number' && b.baseVersion !== row.version && b.force !== true) {
        return json(409, { error: 'conflict', message: 'Changed on another device.', note: row, now: Date.now() });
      }
      if (typeof b.content === 'string') row.content = b.content;
      if (typeof b.title === 'string') row.title = b.title;
      if (b.tags) row.tags = b.tags;
      if (b.excerpt !== undefined) Object.assign(row, { excerpt: b.excerpt, info: b.info, links: b.links });
      if ('folder_id' in b) row.folder_id = b.folder_id;
      if ('pinned' in b) row.pinned = b.pinned;
      if (b.sealed) row.sealed = { ...row.sealed, ...b.sealed };
      // Read with the key: kept readable from now on.
      if (req.sent?.enc) {
        row.enc = false;
        delete row.sealed;
      }
      if (textChanged) {
        row.version++;
        row.updated_at = Date.now();
      }
      return json(200, metaOf(row));
    }
    return json(404, { error: 'no_route', message: 'No such route.' });
  }

  const fetchFn = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost');
    let body: unknown;
    if (typeof init.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const req: Req = {
      method: init.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      headers: (init.headers ?? {}) as Record<string, string>,
      body,
      rawBody: init.body,
      keepalive: init.keepalive,
      signal: init.signal,
    };
    const sent = body as { enc?: unknown; id?: string; sealed?: string } | undefined;
    if (key && sent?.enc === true) {
      const id = sent.id ?? req.path.split('/')[3];
      const plain = /^\/api\/notes(\/|$)/.test(req.path)
        ? await openSent(key, id, sent).catch(() => null)
        : /^\/api\/folders(\/|$)/.test(req.path)
          ? await decryptText(key, sent.sealed!, folderName(id)).then((name) => ({ ...sent, enc: undefined, sealed: undefined, name }), () => null)
          : req.path === '/api/settings'
            ? await decryptText(key, (sent as { data: string }).data, 'lumen/1/settings').then((data) => ({ ...sent, enc: undefined, data }), () => null)
            : null;
      if (plain) Object.assign(req, { sent, body: plain });
    }
    log.push(req);
    let res: Response | undefined;
    for (const h of handlers) {
      if (h.method !== '*' && h.method !== req.method) continue;
      if (typeof h.path === 'string' ? h.path !== req.path : !h.path.test(req.path)) continue;
      res = await h.fn(req);
      if (res) break;
    }
    res ??= notes(req);
    if (!key || !res.headers.get('content-type')?.includes('application/json')) return res;
    const versionsOf = /^\/api\/notes\/([^/]+)\/versions$/.exec(req.path)?.[1];
    const answer = await sealAnswer(key, await res.json(), versionsOf);
    return new Response(JSON.stringify(answer), { status: res.status, headers: res.headers });
  });
  vi.stubGlobal('fetch', fetchFn);

  return {
    rows,
    folders,
    log,
    fetch: fetchFn,
    get key() {
      return key;
    },
    set key(k: CryptoKey | null) {
      key = k;
    },
    /** The built-in routes alone, at once (no `on` routes, nothing logged): the server acting on a request whose reply is then lost. */
    serve: notes,
    /** Answers `method path` (a string or a pattern; method '*' for any) before the built-in routes. */
    on(method: string, path: string | RegExp, fn: Handler) {
      handlers.unshift({ method, path, fn });
    },
    requests: (method: string, path: string | RegExp) =>
      log.filter((r) => r.method === method && (typeof path === 'string' ? r.path === path : path.test(r.path))),
  };
}

export type StandIn = ReturnType<typeof standInServer>;

/* ------------------------------------------- a key replaced long ago --- */

const PREV = 'lumen/1/keyring/prev';

/**
 * The keyring as "Replace key" left it, from when Lumen had it: a new master key a generation on, opened
 * by the same passphrase, with the earlier keys wrapped by it in `prev`. With its new recovery key.
 */
export async function replacedKeyring(data: KeyringData, passphrase: string): Promise<{ data: KeyringData; recoveryKey: string }> {
  const wrapping = await passphraseKey(passphrase, fromBase64Url(data.kdf.salt), data.kdf.iterations);
  const old = await unwrapKey(data.pass, wrapping, 'lumen/1/keyring/pass', true);
  const raws = [new Uint8Array(await crypto.subtle.exportKey('raw', old))];
  for (const w of data.prev ?? []) raws.push(await decryptBytes(old, new Uint8Array([...fromBase64Url(w.iv), ...fromBase64Url(w.key)]), PREV));
  const next = await newMasterKey();
  const recovery = randomBytes(32);
  const prev: Array<{ iv: string; key: string }> = [];
  for (const raw of raws) {
    const sealed = await encryptBytes(next, raw, PREV);
    prev.push({ iv: toBase64Url(sealed.subarray(0, 12)), key: toBase64Url(sealed.subarray(12)) });
  }
  return {
    data: {
      v: 1,
      gen: (data.gen ?? 0) + 1,
      kdf: data.kdf,
      pass: await wrapKey(next, wrapping, 'lumen/1/keyring/pass'),
      recovery: await wrapKey(next, await recoveryWrappingKey(recovery), 'lumen/1/keyring/recovery'),
      check: await encryptText(next, 'lumen-key-check', 'lumen/1/keyring/check'),
      prev,
    },
    recoveryKey: formatRecoveryKey(recovery),
  };
}
