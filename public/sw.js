/*
 * Opening at once, and offline. The app's page opens from the copy kept here (openApp); notes and the note
 * list are network-first with a timeout; hashed assets and uploaded files are cache-first. Writes are never
 * cached. Sign-out deletes every cache this file makes.
 */
const VERSION = 'kb-v2';
const SHELL = `${VERSION}-shell`;
const STATIC = `${VERSION}-static`;
const DATA = `${VERSION}-data`;
const FILES = `${VERSION}-files`;

// Written in by the build (vite.config.ts); it also makes this file change each deploy so the new worker
// installs. Null in development.
const BUILD_ASSETS = null;

// What the app needs to open and edit, fetched ahead (keepApp). Written in by the build too.
const CORE_ASSETS = null;

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      // Pending shares outlive an update; sign-out still clears them.
      await Promise.all(keys.filter((k) => !k.startsWith(VERSION) && k !== SHARE).map((k) => caches.delete(k)));
      await pruneStatic();
      try {
        await self.registration.navigationPreload?.enable();
      } catch {
        /* not supported here: openApp fetches the page itself */
      }
      await self.clients.claim();
    })(),
  );
});

const savedPage = async () => (await caches.open(SHELL)).match('/index.html');

/** The hashed files a page of the app starts with; none for any other page. */
async function filesOf(page) {
  const html = await page.clone().text();
  return [...html.matchAll(/(?:src|href)="(\/assets\/[^"?#]+)"/g)].map((m) => m[1]);
}

/** Whether a page is this version's (in development, with no list to go by, any is). */
async function isOurs(page) {
  if (!Array.isArray(BUILD_ASSETS)) return true;
  const files = await filesOf(page);
  return files.length > 0 && files.every((path) => BUILD_ASSETS.includes(path));
}

/** Whether a page can open without the server: it's the app's, and every file it starts with is kept here. */
async function opensHere(page) {
  const files = await filesOf(page);
  const cache = await caches.open(STATIC);
  const kept = await Promise.all(files.map((path) => cache.match(path)));
  return files.length > 0 && kept.every(Boolean);
}

/**
 * Drops earlier deploys' hashed files, but only once the saved app page is this version's: an older
 * saved page still needs its own files to launch offline.
 */
async function pruneStatic() {
  if (!Array.isArray(BUILD_ASSETS)) return;
  const page = await savedPage();
  if (!page || !(await isOurs(page))) return;
  const keep = new Set(BUILD_ASSETS);
  const cache = await caches.open(STATIC);
  const requests = await cache.keys();
  await Promise.all(
    requests.map((req) => {
      const path = new URL(req.url).pathname;
      return (path.startsWith('/assets/') || path.startsWith('/excalidraw-assets/')) && !keep.has(path) ? cache.delete(req) : undefined;
    }),
  );
}

const cacheable = (res) => res && res.ok && res.type === 'basic' && !res.redirected;
const isHtml = (res) => (res.headers.get('content-type') || '').includes('text/html');

/** A kept copy, marked so the app knows it came from here, not the server. */
function offlineCopy(hit) {
  const headers = new Headers(hit.headers);
  headers.set('x-kb-offline', '1');
  return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers });
}

/** A barely-working connection would otherwise leave the app waiting for its own 30 s timeout. */
const DATA_TIMEOUT_MS = 5000;

/** With nothing kept, waits for the network however long it takes. */
function networkFirst(event, request, cacheName, { onFresh, onNotModified, timeout, key = request, keepNewer = false } = {}) {
  // An answer that arrives after signing out deleted every cache mustn't put a copy back.
  const started = session;
  const fresh = fetch(request).then(async (res) => {
    if (cacheable(res) && session === started) {
      // Storage full must not throw away the server's answer and show the old copy as if offline.
      try {
        const cache = await caches.open(cacheName);
        if (!keepNewer || !(await newerKept(cache, key, res))) await cache.put(key, res.clone());
      } catch {
        /* not kept this time */
      }
      if (onFresh) onFresh(res.clone());
    } else if (res.status === 304 && onNotModified) {
      onNotModified();
    }
    return res;
  });
  // Kept alive to save the network's answer even when the copy answered first.
  event.waitUntil(fresh.catch(() => undefined));
  const kept = () => caches.open(cacheName).then((cache) => cache.match(key));
  return new Promise((resolve, reject) => {
    let answered = false;
    let timer;
    const answer = (res) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      resolve(res);
    };
    if (timeout) {
      timer = setTimeout(() => {
        kept().then((hit) => hit && answer(offlineCopy(hit)), () => undefined);
      }, timeout);
    }
    fresh.then(answer, async (err) => {
      const hit = await kept().catch(() => undefined);
      if (hit) return answer(offlineCopy(hit));
      if (!answered) {
        answered = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

/** A slow answer from before a save can arrive after note-saved updated the copy; it mustn't roll it back. */
async function newerKept(cache, key, res) {
  const kept = await cache.match(key);
  if (!kept) return false;
  try {
    const [was, now] = await Promise.all([kept.json(), res.clone().json()]);
    return typeof was?.version === 'number' && typeof now?.version === 'number' && was.version > now.version;
  } catch {
    return false;
  }
}

/** Without the query, so each save's fresh ?v=… doesn't add another copy. */
const drawingKey = (url) => new Request(url.origin + url.pathname);

/** Copies of drawings kept for offline reading (a scene and its picture are two): the newest this many, as photos pasted in can make each one big. */
const DRAWING_COPIES_MAX = 200;

/** Keys come back oldest first, and a copy written again moves to the end. */
async function trimDrawingCopies() {
  const cache = await caches.open(DATA);
  const copies = (await cache.keys()).filter((req) => new URL(req.url).pathname.startsWith('/api/drawings/'));
  for (const req of copies.slice(0, -DRAWING_COPIES_MAX)) await cache.delete(req);
}

/** A barely-working connection would otherwise leave the app blank for a minute or more. */
const SHELL_TIMEOUT_MS = 3000;

function staleWhileRevalidate(event, request, cacheName) {
  const opened = caches.open(cacheName);
  const fresh = fetch(request).then(async (res) => {
    if (cacheable(res) && !isHtml(res)) {
      try {
        await (await opened).put(request, res.clone());
      } catch {
        /* storage full: the copy kept stays as it is */
      }
    }
    return res;
  });
  event.waitUntil(fresh.catch(() => undefined));
  return opened
    .then((cache) => cache.match(request))
    .catch(() => undefined)
    .then((hit) => hit || fresh);
}

// Firefox answers a preload that failed (offline) with a network error rather than failing it.
const preloadedOrFetch = (event) =>
  Promise.resolve(event.preloadResponse).then(
    (res) => (res && res.type !== 'error' ? res : fetch(event.request)),
    () => fetch(event.request),
  );

const slow = () => new Promise((resolve) => setTimeout(resolve, SHELL_TIMEOUT_MS));

/**
 * The server's page once something else has opened. Safari then never settles the one it was preloading, and a
 * worker with work left is never replaced by a new version's, so after a while the page is asked for afresh.
 */
const stillToCome = (server) => Promise.race([server, slow().then(() => fetch('/', { credentials: 'same-origin', redirect: 'manual' }))]);

const savePage = async (res) => (await caches.open(SHELL)).put('/index.html', res.clone());

/** The server's page while the saved one is open: saved for next time, once all it starts with is here too. */
async function keepForNextTime(res) {
  if (!cacheable(res) || !isHtml(res)) return;
  if (await opensHere(res)) await savePage(res);
  // A newer version is kept by its own worker, which the browser may be in no hurry to look for.
  else if (await isOurs(res)) await keepAppNext();
  else await self.registration.update();
}

/** The app said its next opening must be the server's page: to sign in again, or to reload onto a new version. */
let fromServer = false;

/**
 * The saved page opens at once, without waiting for the server's, so a new version shows the time after. A
 * reload asks the server first (Safari doesn't mark one, so the app says: fromServer), and so does an address
 * that does something, as only the server can refuse another site's link to it (foreignAction in gate.ts).
 */
async function openApp(event) {
  const { request } = event;
  const asked = fromServer || request.cache === 'no-cache' || request.cache === 'reload' || new URL(request.url).searchParams.has('do');
  fromServer = false;
  const server = preloadedOrFetch(event);
  server.catch(() => undefined);
  if (!asked) {
    const page = await savedPage().catch(() => undefined);
    if (page && (await opensHere(page).catch(() => false))) {
      // Pruned first: once the server's page is saved, the files of the one opening now would go.
      event.waitUntil(
        pruneStatic()
          .then(() => stillToCome(server))
          .then(keepForNextTime)
          .catch(() => undefined),
      );
      return page;
    }
  }
  return openFromServer(event, server);
}

/** The saved page also answers a 5xx, or after SHELL_TIMEOUT_MS; with nothing saved, waits for the network however long. */
async function openFromServer(event, server) {
  // Null if it failed, undefined if it's slow.
  let res = await Promise.race([server.catch(() => null), slow()]);
  if (!res || res.status >= 500) {
    const copy = await savedPage().catch(() => undefined);
    if (copy) {
      if (res === undefined) event.waitUntil(stillToCome(server).then(keepForNextTime).catch(() => undefined));
      return copy;
    }
    res = await server;
  }
  if (cacheable(res) && isHtml(res)) await savePage(res).catch(() => undefined);
  event.waitUntil(pruneStatic().catch(() => undefined));
  return res;
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  // An HTML answer here is the app's "not found" page or a sign-in page, never the file asked for.
  if (cacheable(res) && !isHtml(res)) cache.put(request, res.clone());
  return res;
}

/*
 * Opened files are capped (least recently opened go first): a browser short of space may clear the
 * whole site, unsent drafts included.
 */
const FILES_MAX_BYTES = 200 * 1024 * 1024;
const FILES_MAX_COUNT = 400;
const FILES_INDEX = '/__kb/files-index';

/** At most a tenth of the site's quota, so files never crowd out the offline notes. */
let filesBudget = null;
async function filesMaxBytes() {
  if (filesBudget && Date.now() - filesBudget.at < 3_600_000) return filesBudget.bytes;
  let bytes = FILES_MAX_BYTES;
  try {
    const quota = (await self.navigator.storage.estimate()).quota;
    if (quota > 0) bytes = Math.min(FILES_MAX_BYTES, Math.floor(quota / 10));
  } catch {
    /* not offered here: the fixed limit */
  }
  filesBudget = { bytes, at: Date.now() };
  return bytes;
}

let filesIndex = null;
let indexWrite = null;
let trimming = Promise.resolve();

async function readIndex(cache) {
  if (!filesIndex) {
    try {
      const hit = await cache.match(FILES_INDEX);
      filesIndex = hit ? await hit.json() : {};
    } catch {
      filesIndex = {};
    }
  }
  return filesIndex;
}

function saveIndexSoon(cache) {
  clearTimeout(indexWrite);
  indexWrite = setTimeout(() => {
    cache.put(FILES_INDEX, new Response(JSON.stringify(filesIndex || {}), { headers: { 'Content-Type': 'application/json' } })).catch(() => {});
  }, 2000);
}

/** `shrink` (a fraction) makes room for a file storage refused. */
async function trimFiles(cache, shrink = 1) {
  const index = await readIndex(cache);
  const entries = [];
  const keys = await cache.keys();
  for (let i = 0; i < keys.length; i++) {
    const req = keys[i];
    if (new URL(req.url).pathname === FILES_INDEX) continue;
    const res = await cache.match(req);
    const size = Number(res && (res.headers.get('x-kb-size') || res.headers.get('content-length'))) || 0;
    // Copies from before the index existed count as oldest.
    entries.push({ req, size, at: index[req.url] || i });
  }
  let bytes = entries.reduce((sum, e) => sum + e.size, 0);
  let count = entries.length;
  const maxBytes = Math.min(await filesMaxBytes(), shrink < 1 ? Math.floor(bytes * shrink) : Infinity);
  if (bytes <= maxBytes && count <= FILES_MAX_COUNT) return;
  entries.sort((a, b) => a.at - b.at);
  for (const e of entries) {
    if (bytes <= maxBytes && count <= FILES_MAX_COUNT) break;
    await cache.delete(e.req);
    delete index[e.req.url];
    bytes -= e.size;
    count--;
  }
  saveIndexSoon(cache);
}

async function cacheFile(event) {
  const { request } = event;
  const cache = await caches.open(FILES);
  const hit = await cache.match(request);
  const index = await readIndex(cache);
  index[request.url] = Date.now();
  if (hit) {
    saveIndexSoon(cache);
    // Marked, so the app doesn't take it as proof the server is reachable (hiding "You're offline").
    const headers = new Headers(hit.headers);
    headers.set('x-kb-cached', '1');
    const kept = new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers });
    const range = request.headers.get('range');
    return range ? partOf(kept, range) : kept;
  }
  const res = await fetch(request);
  // Whole files only (not video ranges), and never an HTML page in a file's place.
  if (res.status === 200 && cacheable(res) && !isHtml(res)) {
    const copy = res.clone();
    event.waitUntil(
      (async () => {
        const blob = await copy.blob();
        const headers = new Headers(copy.headers);
        headers.set('x-kb-size', String(blob.size));
        const keep = () => cache.put(request, new Response(blob, { status: 200, statusText: copy.statusText, headers }));
        try {
          await keep();
        } catch {
          // Storage full: free a quarter and retry once, or no file would ever be kept again.
          trimming = trimming.then(() => trimFiles(cache, 0.75)).catch(() => {});
          await trimming;
          await keep();
        }
        saveIndexSoon(cache);
        trimming = trimming.then(() => trimFiles(cache)).catch(() => {});
        await trimming;
      })().catch(() => {}),
    );
  }
  return res;
}

/**
 * Safari on iOS won't play media from a whole file sent in reply to a range request. Multi-part or
 * unparsed ranges get the whole file (RFC 9110 allows it).
 */
async function partOf(res, header) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return res;
  const blob = await res.blob();
  const size = blob.size;
  let start;
  let end;
  if (!m[1]) {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (m[2] && Number(m[2]) < start) return new Response(blob, { status: 200, headers: res.headers });
  }
  const headers = new Headers(res.headers);
  headers.delete('x-kb-size');
  headers.set('Accept-Ranges', 'bytes');
  if (size === 0 || start >= size || (!m[1] && Number(m[2]) === 0)) {
    headers.set('Content-Range', `bytes */${size}`);
    headers.delete('Content-Length');
    return new Response(null, { status: 416, headers });
  }
  headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  headers.set('Content-Length', String(end - start + 1));
  return new Response(blob.slice(start, end + 1), { status: 206, statusText: 'Partial Content', headers });
}

/** A fresh list includes trashed notes, so a copy of any note not in it was deleted for good. */
async function dropDeletedNotes(res) {
  const data = await res.json();
  if (!data || !Array.isArray(data.notes)) return;
  const ids = new Set(data.notes.map((n) => n.id));
  const cache = await caches.open(DATA);
  for (const req of await cache.keys()) {
    const m = /^\/api\/notes\/([^/]+)$/.exec(new URL(req.url).pathname);
    if (m && !ids.has(decodeURIComponent(m[1]))) await cache.delete(req);
  }
}

const ROOT_FILES = new Set(['/theme-init.js', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png']);

/*
 * The manifest's share_target. Kept on the device until the app asks (any website can POST here too,
 * so nothing is saved without asking; src/lib/launch.ts). Not versioned, so an update keeps pending shares.
 */
const SHARE = 'kb-share';

async function receiveShare(request) {
  const home = (query) => Response.redirect(new URL(`/?share=${query}`, self.location.origin).href, 303);
  let cache = null;
  let id = '';
  try {
    const form = await request.formData();
    id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const files = form.getAll('files').filter((f) => f && typeof f === 'object' && f.size > 0);
    const meta = {
      title: String(form.get('title') || ''),
      text: String(form.get('text') || ''),
      url: String(form.get('url') || ''),
      files: files.map((f, i) => ({ name: f.name || `shared-${i + 1}`, type: f.type || 'application/octet-stream' })),
    };
    cache = await caches.open(SHARE);
    const kept = cache;
    // Meta last: a share is offered only once it exists, so only once all its files do.
    await Promise.all(files.map((f, i) => kept.put(`/__kb/share/${id}/${i}`, new Response(f, { headers: { 'Content-Type': meta.files[i].type } }))));
    await kept.put(`/__kb/share/${id}/meta`, new Response(JSON.stringify(meta), { headers: { 'Content-Type': 'application/json' } }));
    return home(id);
  } catch {
    // Partial parts would never be offered nor cleared.
    if (cache && id) await dropShareParts(cache, id).catch(() => undefined);
    return home('failed');
  }
}

async function dropShareParts(cache, id) {
  const base = `/__kb/share/${id}/`;
  const keys = await cache.keys();
  await Promise.all(keys.filter((k) => new URL(k.url).pathname.startsWith(base)).map((k) => cache.delete(k)));
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method === 'POST' && new URL(request.url).pathname === '/share' && new URL(request.url).origin === self.location.origin) {
    event.respondWith(receiveShare(request));
    return;
  }
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;

  if (request.mode === 'navigate') {
    // Uses the preload the browser already started; left alone, it would ask a second time.
    if (path.startsWith('/api/') || path.startsWith('/cdn-cgi/') || url.searchParams.has('fresh')) {
      event.respondWith(preloadedOrFetch(event));
      return;
    }
    event.respondWith(openApp(event));
    return;
  }
  if (url.searchParams.has('fresh')) return;
  if (path.startsWith('/assets/') || path.startsWith('/excalidraw-assets/')) {
    event.respondWith(cacheFirst(request, STATIC));
    return;
  }
  if (path === '/theme-init.js') {
    // It holds up the first paint.
    event.respondWith(staleWhileRevalidate(event, request, STATIC));
    return;
  }
  if (ROOT_FILES.has(path)) {
    event.respondWith(networkFirst(event, request, STATIC, { timeout: SHELL_TIMEOUT_MS }));
    return;
  }
  if (path.startsWith('/api/files/')) {
    event.respondWith(cacheFile(event));
    return;
  }
  // No timeout for the list or a note: the app opens on the copies kept here itself (api.bootstrapLocal,
  // library.ts deviceCopy) when they're current, and a note older than the list must not be opened to edit.
  // They answer only when the network fails.
  if (path === '/api/bootstrap') {
    event.respondWith(
      networkFirst(event, request, DATA, {
        onFresh: (copy) => event.waitUntil(dropDeletedNotes(copy).catch(() => {})),
        onNotModified: () => event.waitUntil(keepListCopy().catch(() => {})),
      }),
    );
    return;
  }
  if (/^\/api\/notes\/[^/]+$/.test(path)) {
    event.respondWith(networkFirst(event, request, DATA, { keepNewer: true }));
    return;
  }
  if (/^\/api\/drawings\/[^/]+(\.svg|\/scene)$/.test(path)) {
    event.respondWith(
      networkFirst(event, request, DATA, {
        timeout: DATA_TIMEOUT_MS,
        key: drawingKey(url),
        onFresh: () => event.waitUntil(trimDrawingCopies().catch(() => {})),
      }),
    );
  }
});

async function dropDrawingCopies(id) {
  const cache = await caches.open(DATA);
  const paths = new Set([`/api/drawings/${encodeURIComponent(id)}.svg`, `/api/drawings/${encodeURIComponent(id)}/scene`]);
  for (const req of await cache.keys()) if (paths.has(new URL(req.url).pathname)) await cache.delete(req);
}

/*
 * Offline copies are updated on each save, not on next read: otherwise a phone locked right after saving
 * reopens offline on stale text, and edits there conflict with its own save. Never made older.
 */
const noteUrl = (id) => new URL(`/api/notes/${encodeURIComponent(id)}`, self.location.origin).href;
const LIST_URL = new URL('/api/bootstrap', self.location.origin).href;
const asJson = (body, headers) => new Response(JSON.stringify(body), { headers: headers ?? { 'Content-Type': 'application/json; charset=utf-8' } });

/** After a 304 there's nothing to keep; if no copy exists (storage cleared), fetch the full list. */
async function keepListCopy(started = session) {
  if (session !== started) return;
  const cache = await caches.open(DATA);
  if (await cache.match(LIST_URL)) return;
  const res = await fetch(LIST_URL, { credentials: 'same-origin', redirect: 'manual', headers: { 'x-kb-client': '1' } });
  // Signed out meanwhile: nothing is put back into the caches the page is deleting.
  if (cacheable(res) && session === started) await cache.put(LIST_URL, res);
}

async function saveNoteCopy(meta, content, base) {
  const cache = await caches.open(DATA);
  const url = noteUrl(meta.id);
  const kept = await cache.match(url);
  const old = kept ? await kept.json().catch(() => null) : null;
  if (old && typeof old.version === 'number' && old.version > meta.version) return;
  if (typeof content === 'string') await cache.put(url, asJson({ ...meta, content }));
  // A save that didn't change the text.
  else if (old && typeof old.content === 'string' && (old.version === meta.version || old.version === base)) {
    await cache.put(url, asJson({ ...old, ...meta, content: old.content }));
  }
  // Missed a save in between: read afresh next time rather than show stale text.
  else if (old) await cache.delete(url);
}

const listUpdates = new Map();
let listWrite = null;
let listTimer = null;
let listDue = 0;
let startListWrite = null;

/* The list can be large (about 5 MB at 5,000 notes) and saves come with every typing pause; once hidden, a phone may be killed any moment. */
const LIST_WRITE_MS = 60_000;
const LIST_WRITE_HIDDEN_MS = 1500;

/** Or sooner if one is already due. */
function writeListIn(delay) {
  const due = Date.now() + delay;
  if (!listWrite) {
    listWrite = new Promise((resolve) => (startListWrite = resolve)).then(saveListCopy).catch(() => undefined);
  } else if (due >= listDue) {
    return listWrite;
  }
  clearTimeout(listTimer);
  listDue = due;
  listTimer = setTimeout(() => startListWrite(), delay);
  return listWrite;
}

/** Signing out waits for it. */
let listCopying = Promise.resolve();

function saveListCopy() {
  listCopying = copyList();
  return listCopying;
}

async function copyList() {
  listWrite = null;
  clearTimeout(listTimer);
  const started = session;
  const updates = [...listUpdates.values()];
  listUpdates.clear();
  if (!updates.length) return;
  const cache = await caches.open(DATA);
  const kept = await cache.match(LIST_URL);
  if (!kept) return;
  const list = await kept.json().catch(() => null);
  if (!list || !Array.isArray(list.notes)) return;
  const at = new Map(list.notes.map((n, i) => [n && n.id, i]));
  for (const meta of updates) {
    const i = at.get(meta.id);
    if (i === undefined) list.notes.push(meta);
    else if (!(list.notes[i].version > meta.version)) list.notes[i] = meta;
  }
  // Signed out meanwhile: the list isn't put back into the caches the page is deleting.
  if (session !== started) return;
  // The edited copy no longer matches its ETag, so the app must ask for the whole list.
  const headers = new Headers(kept.headers);
  headers.delete('etag');
  await cache.put(LIST_URL, asJson(list, headers));
}

/** One note copy written at a time, in the order the saves were answered. */
let noteWrites = Promise.resolve();

/** Counts sign-outs, so a queued write can't put back what the page just deleted. */
let session = 0;

/** Lets go of pending writes and finishes running ones before the page deletes every cache. */
async function signedOut() {
  session++;
  listUpdates.clear();
  clearTimeout(indexWrite);
  filesIndex = null;
  // Run a waiting rewrite now (with nothing to add, it writes nothing) so nothing waits on it forever.
  const waiting = listWrite;
  if (waiting && startListWrite) startListWrite();
  await noteWrites.catch(() => undefined);
  await Promise.resolve(waiting).catch(() => undefined);
  await listCopying.catch(() => undefined);
}

/**
 * A first visit loads the page, list and CORE_ASSETS before this worker is in charge, and an update opens
 * on the version before, so they're fetched here once idle; otherwise going offline soon after leaves
 * nothing to open, and the new version never shows.
 */
let keepingApp = Promise.resolve();

/** One at a time, each looking afresh at what's missing. */
function keepAppNext() {
  const asked = session;
  keepingApp = keepingApp.then(() => keepApp(asked)).catch(() => undefined);
  return keepingApp;
}

/** Signed out since `started`, it keeps nothing. */
async function keepApp(started) {
  if (session !== started) return;
  await keepListCopy(started).catch(() => undefined);
  if (Array.isArray(CORE_ASSETS)) {
    const cache = await caches.open(STATIC);
    let missing = false;
    for (const path of [...ROOT_FILES, ...CORE_ASSETS]) {
      if (session !== started) return;
      if (await cache.match(path)) continue;
      const res = await fetch(path).catch(() => null);
      // Offline again (the rest another time), or signed out meanwhile (nothing is put back).
      if (!res || session !== started) return;
      if (cacheable(res) && !isHtml(res)) await cache.put(path, res);
      else if (path.startsWith('/assets/')) missing = true;
    }
    // The server has moved on to a newer version, whose own worker is on its way.
    if (missing) return;
  }
  // The page last, in place of an earlier version's only now that all this one needs is here.
  const kept = await savedPage();
  if (kept && (await isOurs(kept))) return;
  const res = await fetch('/', { credentials: 'same-origin', redirect: 'manual' });
  if (cacheable(res) && isHtml(res) && (await isOurs(res)) && session === started) await savePage(res);
}

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg && msg.type === 'keep-app') {
    const keeping = keepAppNext();
    if (event.waitUntil) event.waitUntil(keeping);
    return;
  }
  if (msg && msg.type === 'from-server') {
    fromServer = true;
    event.ports?.[0]?.postMessage('done');
    return;
  }
  if (msg && msg.type === 'signed-out') {
    const done = signedOut().catch(() => undefined);
    if (event.waitUntil) event.waitUntil(done);
    void done.then(() => event.ports?.[0]?.postMessage('done'));
    return;
  }
  if (msg && msg.type === 'flush-list') {
    if (listWrite && event.waitUntil) event.waitUntil(writeListIn(0));
    return;
  }
  if (msg && msg.type === 'drawing-saved' && typeof msg.id === 'string') {
    const dropping = dropDrawingCopies(msg.id).catch(() => undefined);
    if (event.waitUntil) event.waitUntil(dropping);
    return;
  }
  if (!msg || msg.type !== 'note-saved' || !msg.meta || typeof msg.meta.id !== 'string' || typeof msg.meta.version !== 'number') return;
  const { meta, content, base } = msg;
  const at = session;
  noteWrites = noteWrites.then(() => (at === session ? saveNoteCopy(meta, content, base) : undefined)).catch(() => undefined);
  const waiting = listUpdates.get(meta.id);
  if (!waiting || waiting.version <= meta.version) listUpdates.set(meta.id, meta);
  const write = writeListIn(msg.hidden ? LIST_WRITE_HIDDEN_MS : LIST_WRITE_MS);
  if (event.waitUntil) event.waitUntil(Promise.all([noteWrites, write]));
});
