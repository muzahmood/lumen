import { create } from 'zustand';
import { cleanTags } from '../../shared/noteText';
import { api, ApiError, errorMessage, onAuthExpired, onReachabilityChange, serverReachable } from './api';
import { changePage, layerOf, onPageChange } from './backLayers';
import { MERMAID_TEMPLATES } from './mermaid';
import { receiveSettings } from './settingsSync';
import { parseTasks } from './tasks';
import { isUnder } from './titles';
import type { Bootstrap, Folder, ListFilter, Me, Note, NoteMeta, ViewMode } from './types';
import { newId, todayIso } from './utils';

export interface DialogRequest {
  kind: 'confirm' | 'prompt';
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** A third choice, between the two (see chooseDialog). */
  altLabel?: string;
  /** Only the main button (see noticeDialog). */
  notice?: boolean;
  danger?: boolean;
  initial?: string;
  placeholder?: string;
  secret?: boolean;
  /** Answered as YYYY-MM-DD. */
  date?: boolean;
  resolve: (value: string | boolean | null) => void;
}

export interface ToastAction {
  label: string;
  run: () => void;
  danger?: boolean;
}

export interface Toast {
  id: number;
  message: string;
  kind?: 'info' | 'error' | 'success';
  /** The main button, shown last. */
  action?: ToastAction;
  /** Further buttons, shown before the main one. */
  more?: ToastAction[];
  timeout?: number;
}

export interface DrawingRequest {
  drawingId: string | null;
  noteId: string | null;
  resolve: (drawingId: string | null) => void;
  /**
   * Called on first save, not on close, so a new drawing is linked even if the page closes first (and
   * isn't later removed as unused).
   */
  onSaved?: (drawingId: string) => void;
}

export type LightboxRequest = { kind: 'image'; src: string; alt?: string };

interface AppState {
  status: 'loading' | 'ready' | 'error';
  loadError: string | null;
  me: Me | null;
  folders: Folder[];
  notes: Record<string, NoteMeta>;
  filter: ListFilter;
  listQuery: string;
  /** Changes at midnight, so "Today" labels redraw. */
  day: string;
  noteId: string | null;
  drawerOpen: boolean;
  authExpired: boolean;
  online: boolean;
  paletteOpen: boolean;
  settingsOpen: boolean;
  historyFor: string | null;
  dialog: DialogRequest | null;
  toasts: Toast[];
  drawing: DrawingRequest | null;
  lightbox: LightboxRequest | null;
  /** Bumped when a drawing is saved so previews refetch the SVG. */
  drawingRevs: Record<string, number>;
  lastSync: number;
  /** The list is the service worker's offline copy: it may lack new notes, so unlisted isn't deleted. */
  offlineList: boolean;
  /** Bumped to force the open note to reload (e.g. after restoring a version). */
  reloadToken: number;
  mobileTab: 'home' | 'notes';
  screen: 'home' | 'tasks';
  /** Heading id, "L12" (a line) or "?words" (a search) to scroll to once the open note has loaded. */
  anchor: string | null;
  lastBackup: number | null;
  settingsSection: string | null;
}

function storedFilter(): ListFilter {
  try {
    const raw = sessionStorage.getItem('kb.filter');
    // A saved search's, from before they were removed, shows all notes.
    if (raw && !raw.includes('"kind":"search"')) return JSON.parse(raw);
  } catch {
    /* ignore */
  }
  return { kind: 'all' };
}

/** Never a tag's name, which says something and would be kept readable: a reload then shows all notes. */
function rememberFilter(filter: ListFilter) {
  try {
    sessionStorage.setItem('kb.filter', JSON.stringify(filter.kind === 'tag' ? { kind: 'all' } : filter));
  } catch {
    /* ignore */
  }
}

export function parseLocation(): string | null {
  const m = /^\/note\/([A-Za-z0-9_-]+)/.exec(window.location.pathname);
  return m ? m[1] : null;
}

function parseScreen(): 'home' | 'tasks' {
  return /^\/tasks\/?$/.test(window.location.pathname) ? 'tasks' : 'home';
}

function parseTab(): 'home' | 'notes' {
  return /^\/notes\/?$/.test(window.location.pathname) ? 'notes' : 'home';
}

function filterFromAddress(params: URLSearchParams): ListFilter | null {
  const folder = params.get('folder');
  if (folder && /^[A-Za-z0-9_-]{1,64}$/.test(folder)) return { kind: 'folder', id: folder };
  const tag = params.get('tag')?.trim();
  if (tag) return { kind: 'tag', tag };
  const view = params.get('view');
  if (view === 'pinned' || view === 'trash') return { kind: view };
  return null;
}

/**
 * Tag names, searches and heading ids stay out of the address and history (browsers keep both on disk and
 * may sync them), so each step's are kept here in memory.
 */
const unlisted = new Map<string, { filter: ListFilter; listQuery: string; hash?: string }>();
let stepSeq = 0;
const newStep = () => `${Date.now().toString(36)}-${(++stepSeq).toString(36)}`;
const stepOf = (state: unknown): string | null => {
  const step = (state as { step?: unknown } | null)?.step;
  return typeof step === 'string' ? step : null;
};

function listPlace(fallback: ListFilter): { filter: ListFilter; listQuery: string } {
  const params = new URLSearchParams(window.location.search);
  const step = stepOf(history.state);
  const kept = step ? unlisted.get(step) : undefined;
  return {
    filter: filterFromAddress(params) ?? kept?.filter ?? fallback,
    // This page's own record first: the address may not have caught up with the last few letters typed.
    listQuery: kept?.listQuery ?? params.get('q') ?? '',
  };
}

const start = typeof window === 'undefined' ? { filter: { kind: 'all' } as ListFilter, listQuery: '' } : listPlace(storedFilter());

function decodeHash(hash: string): string {
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

function parseAnchor(hash = window.location.hash): string | null {
  return parseLocation() ? anchorOf(hash) : null;
}

function anchorOf(hash: string): string | null {
  if (hash.length < 2) return null;
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return null;
  }
}

export const useApp = create<AppState>(() => ({
  status: 'loading',
  loadError: null,
  me: null,
  folders: [],
  notes: {},
  filter: start.filter,
  listQuery: start.listQuery,
  day: todayIso(),
  noteId: parseLocation(),
  drawerOpen: false,
  authExpired: false,
  online: serverReachable(),
  paletteOpen: false,
  settingsOpen: false,
  historyFor: null,
  dialog: null,
  toasts: [],
  drawing: null,
  lightbox: null,
  drawingRevs: {},
  lastSync: 0,
  offlineList: false,
  reloadToken: 0,
  mobileTab: parseTab(),
  screen: parseScreen(),
  anchor: parseAnchor(),
  lastBackup: null,
  settingsSection: null,
}));

const set = useApp.setState;
const get = useApp.getState;

export const noteCache = new Map<string, Note>();

/** Notes created moments ago open straight into the editor. Entries expire rather than being consumed. */
const preferredModes = new Map<string, { mode: ViewMode; at: number }>();
export const preferredMode = {
  set(id: string, mode: ViewMode) {
    preferredModes.set(id, { mode, at: Date.now() });
  },
  get(id: string): ViewMode | undefined {
    const p = preferredModes.get(id);
    if (!p) return undefined;
    if (Date.now() - p.at > 4000) {
      preferredModes.delete(id);
      return undefined;
    }
    return p.mode;
  },
};

onAuthExpired(() => set({ authExpired: true }));

// Phones pause timers in the background, so the date is also checked whenever Lumen is back on screen.
if (typeof window !== 'undefined') {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    const day = todayIso();
    if (get().day !== day) set({ day });
    clearTimeout(timer);
    const midnight = new Date();
    midnight.setHours(24, 0, 1, 0);
    timer = setTimeout(check, Math.max(1000, midnight.getTime() - Date.now()));
  };
  check();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) check();
  });
  window.addEventListener('focus', check);
}
onReachabilityChange((reachable) => set({ online: reachable }));

/* ------------------------------------------------------------ routing --- */
/*
 * Every page has its own address and Back step: / (Home), /tasks, /notes (phones), /note/<id>, plus the
 * list's ?folder=, ?tag=, ?view=, &q=. backLayers.ts closes overlays first.
 */

interface Place {
  noteId: string | null;
  /** As in the address ("#h-…"), or empty. */
  hash: string;
  screen: 'home' | 'tasks';
  mobileTab: 'home' | 'notes';
  filter: ListFilter;
  listQuery: string;
}

const matches = (query: string) => typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
/** Must match app.css's phone breakpoint. */
const phoneLayout = () => matches('(max-width: 759px)');

function hashNow(): string {
  if (window.location.hash) return window.location.hash;
  const step = stepOf(history.state);
  return (step && unlisted.get(step)?.hash) || '';
}

function hereNow(): Place {
  const s = get();
  const hash = s.noteId && parseLocation() === s.noteId ? hashNow() : '';
  return { noteId: s.noteId, hash, screen: s.screen, mobileTab: s.mobileTab, filter: s.filter, listQuery: s.listQuery };
}

function addressOf(p: Place): string {
  const path = p.noteId ? `/note/${p.noteId}` : p.screen === 'tasks' ? '/tasks' : p.mobileTab === 'notes' ? '/notes' : '/';
  const params = new URLSearchParams();
  const f = p.filter;
  if (f.kind === 'folder') params.set('folder', f.id);
  else if (f.kind === 'pinned' || f.kind === 'trash') params.set('view', f.kind);
  const search = params.toString();
  // A heading id is made from its words; a line number ("#L12") says nothing.
  return path + (search ? `?${search}` : '') + (p.noteId && /^#L\d{1,7}$/.test(p.hash) ? p.hash : '');
}

function compare(address: string): { page: boolean; exact: boolean } {
  const to = new URL(address, window.location.origin);
  const page = to.pathname === window.location.pathname && to.search === window.location.search;
  return { page, exact: page && decodeHash(to.hash) === decodeHash(window.location.hash) };
}

/** Only the heading differing counts as the same step. `kb` marks a Lumen step before it (for goBack). */
function writeStep(p: Place, replace = false) {
  const address = addressOf(p);
  const { page, exact } = compare(address);
  const current = stepOf(history.state);
  const again = replace || page;
  const step = again && current ? current : newStep();
  unlisted.set(step, { filter: p.filter, listQuery: p.listQuery, hash: p.noteId ? p.hash : '' });
  if (exact && current === step) return;
  try {
    if (again) history.replaceState({ ...(history.state as object | null), kb: !!history.state?.kb, step }, '', address);
    else history.pushState({ kb: true, step }, '', address);
  } catch {
    /* too many changes too quickly (Safari): what's shown is right, if not the address */
  }
}

let queryTimer: ReturnType<typeof setTimeout> | undefined;
function writeQuery() {
  if (queryTimer === undefined) return;
  clearTimeout(queryTimer);
  queryTimer = undefined;
  const here = hereNow();
  const step = stepOf(history.state);
  if (step) unlisted.set(step, { filter: here.filter, listQuery: here.listQuery, hash: here.hash });
  // While an overlay is open, its step is the current one, so the address waits.
  if (!layerOf(history.state)) writeStep(here, true);
  else queryTimer = setTimeout(writeQuery, 400);
}

/** While Back/Forward restores a step, a filter change keeps that step's search. */
let restoring = false;

function go(change: Partial<Place>, opts: { replace?: boolean } = {}, also: Partial<AppState> = {}) {
  writeQuery();
  const place = { ...hereNow(), ...change };
  set({ noteId: place.noteId, screen: place.screen, mobileTab: place.mobileTab, filter: place.filter, listQuery: place.listQuery, ...also });
  rememberFilter(place.filter);
  changePage(() => writeStep(place, opts.replace));
}

/** `find`: the search it was found by, to open at the first match. Never in the address. */
export function openNote(id: string | null, opts: { replace?: boolean; hash?: string; find?: string } = {}) {
  const hash = id && opts.hash && opts.hash.length > 1 ? opts.hash : '';
  const anchor = hash ? anchorOf(hash) : id && opts.find ? `?${opts.find}` : null;
  if (id) leftIn.delete(id);
  go({ noteId: id, hash, ...(id ? {} : { screen: 'home' as const }) }, opts, { drawerOpen: false, anchor });
}

/** Waits for overlays to take back their own steps first, so it's the page's step that goes. */
export function goBack() {
  changePage(() => {
    if (history.state?.kb) history.back();
    else openNote(null, { replace: true });
  });
}

export function goHome() {
  go({ noteId: null, hash: '', screen: 'home', mobileTab: 'home' }, {}, { drawerOpen: false, anchor: null });
}

export function openTasks() {
  go({ noteId: null, hash: '', screen: 'tasks', mobileTab: 'home' }, {}, { drawerOpen: false, anchor: null });
}

export function showNotes() {
  go({ noteId: null, hash: '', screen: 'home', mobileTab: 'notes' }, {}, { drawerOpen: false, anchor: null });
}

/** `replace` corrects the current step instead (its tag renamed, its folder deleted). */
export function setFilter(filter: ListFilter, opts: { replace?: boolean } = {}) {
  if (opts.replace) {
    go({ filter, listQuery: '' }, opts);
    return;
  }
  // On a phone the list replaces the page, so Tasks or an open note gives way to it.
  const phone = phoneLayout();
  go(
    { filter, listQuery: '', mobileTab: 'notes', ...(phone ? { screen: 'home' as const, noteId: null, hash: '' } : {}) },
    {},
    { drawerOpen: false, ...(phone ? { anchor: null } : {}) },
  );
}

export function searchAllNotes(query: string) {
  const phone = phoneLayout();
  go(
    { filter: { kind: 'all' }, listQuery: query, mobileTab: 'notes', ...(phone ? { screen: 'home' as const, noteId: null, hash: '' } : {}) },
    {},
    { drawerOpen: false, ...(phone ? { anchor: null } : {}) },
  );
}

/** The address follows shortly after, in the same step (typing isn't a step each). */
export function setListQuery(listQuery: string) {
  set({ listQuery });
  clearTimeout(queryTimer);
  queryTimer = setTimeout(writeQuery, 400);
}

/** Only the kind of page: browsers keep titles in history and may sync it. */
export function pageTitle(s: AppState): string {
  const name = ((): string | null => {
    if (s.noteId) return 'Note';
    if (s.screen === 'tasks') return 'Tasks';
    if (s.mobileTab !== 'notes') return null;
    const f = s.filter;
    if (f.kind === 'all') return 'All notes';
    if (f.kind === 'pinned') return 'Pinned';
    if (f.kind === 'trash') return 'Trash';
    return f.kind === 'folder' ? 'Folder' : 'Tag';
  })();
  return name ? `${name} – Lumen` : 'Lumen';
}

if (typeof window !== 'undefined') {
  onPageChange(() => {
    clearTimeout(queryTimer);
    queryTimer = undefined;
    const s = get();
    const noteId = parseLocation();
    const list = listPlace({ kind: 'all' });
    const next: Partial<AppState> = { noteId, anchor: noteId ? anchorOf(hashNow()) : null, screen: parseScreen() };
    if (!noteId) next.mobileTab = parseTab();
    if (JSON.stringify(list.filter) !== JSON.stringify(s.filter)) next.filter = list.filter;
    if (list.listQuery !== s.listQuery) next.listQuery = list.listQuery;
    restoring = true;
    try {
      set(next);
    } finally {
      restoring = false;
    }
    rememberFilter(get().filter);
    // A search typed under an overlay reached only this step's record, so update the address now.
    if (!layerOf(history.state)) writeStep(hereNow(), true);
  });

  // A filter changed some other way clears the search, so the list shows what was picked.
  useApp.subscribe((s, prev) => {
    if (restoring || !s.listQuery || s.listQuery !== prev.listQuery) return;
    if (JSON.stringify(s.filter) !== JSON.stringify(prev.filter)) setListQuery('');
  });

  const title = () => {
    const t = pageTitle(get());
    if (document.title !== t) document.title = t;
  };
  useApp.subscribe(title);
  title();

  // Opened deep on a phone or installed app, Home goes underneath so Back lands there before leaving
  // (not for ?do= or ?share=, which move on by themselves).
  const params = new URLSearchParams(window.location.search);
  if (!params.has('do') && !params.has('share')) {
    const here = hereNow();
    const home: Place = { ...here, noteId: null, hash: '', screen: 'home', mobileTab: 'home', listQuery: '' };
    const fresh = !stepOf(history.state) && !history.state?.kb;
    if (fresh && (phoneLayout() || matches('(display-mode: standalone)')) && addressOf(home) !== addressOf(here)) {
      const step = newStep();
      unlisted.set(step, { filter: home.filter, listQuery: '' });
      history.replaceState({ kb: false, step }, '', addressOf(home));
      writeStep(here);
    } else {
      writeStep(here, true);
    }
  }
}

/* ------------------------------------------------------------ loading --- */

let loading: Promise<void> | null = null;
let queuedLoad: Promise<void> | null = null;

/**
 * A load already on its way predates the caller's change, so one more follows (shared by everyone asking
 * meanwhile). `ifIdle` (a routine refresh) shares the one on its way instead.
 */
export function loadAll(silent = false, opts: { ifIdle?: boolean } = {}): Promise<void> {
  if (!loading) {
    loading = doLoad(silent).finally(() => (loading = null));
    return loading;
  }
  if (opts.ifIdle) return loading;
  queuedLoad ??= loading.then(() => {
    queuedLoad = null;
    return loadAll(silent);
  });
  return queuedLoad;
}

/** Numbers local list changes, so a refresh asked for before one can't undo it. */
let listChange = 0;
const listChangedAt = new Map<string, number>();

async function doLoad(silent: boolean) {
  // Show the service worker's copy at once; the server's follows.
  let shownLocal = false;
  if (!silent && get().status !== 'ready') {
    const asked = listChange;
    const kept = await api.bootstrapLocal().catch(() => null);
    if (kept) {
      showList(kept, asked, true);
      shownLocal = true;
    }
  }
  const asked = listChange;
  try {
    const data = await api.bootstrap();
    showList(data, asked);
  } catch (err) {
    if ((silent || shownLocal) && get().status === 'ready') return;
    set({ status: 'error', loadError: errorMessage(err) });
  }
}

/** `local`: the copy the app opened on; settings sync only with the server. */
function showList(data: Bootstrap, asked: number, local = false) {
  // Unchanged notes keep their old object (and an unchanged list its identity), so only changed rows redraw.
  const prev = get().notes;
  const offline = !!data.offline;
  const notes: Record<string, NoteMeta> = {};
  const changedSince = (id: string) => (listChangedAt.get(id) ?? 0) > asked;
  for (const n of data.notes) {
    // "__proto__" and the like: the server refuses them, but an old copy or untrusted server might not.
    if (Object.hasOwn(Object.prototype, n.id)) continue;
    const old = prev[n.id];
    if (changedSince(n.id)) {
      // Kept as here, or stays gone if deleted here meanwhile.
      if (old) notes[n.id] = old;
      continue;
    }
    // Offline, never go back to an older version than the one known here.
    const same = !!old && (sameMeta(old, n) || (offline && old.version > n.version));
    notes[n.id] = same ? old : n;
  }
  for (const [id, old] of Object.entries(prev)) {
    // Unlisted notes stay if changed here since, if offline, or if not on the server yet (version 0, saver.ts).
    if (!notes[id] && (changedSince(id) || (offline && get().status === 'ready') || old.version === 0)) notes[id] = old;
  }
  const ids = Object.keys(notes);
  const unchanged = ids.length === Object.keys(prev).length && ids.every((id) => notes[id] === prev[id]);
  // Drop stale cached text, as upsertMeta does, so nothing takes it for current.
  for (const [id, cached] of noteCache) if (notes[id] && notes[id].version > cached.version) noteCache.delete(id);
  const prevFolders = get().folders;
  const sameFolders = JSON.stringify(prevFolders) === JSON.stringify(data.folders);
  // Offline, folders made since stay too.
  const folders = sameFolders
    ? prevFolders
    : offline
      ? [...data.folders, ...prevFolders.filter((f) => !data.folders.some((d) => d.id === f.id))]
      : data.folders;
  set({
    status: 'ready',
    loadError: null,
    me: data.me,
    folders,
    notes: unchanged ? prev : notes,
    // When the server was last heard from, which an offline copy isn't.
    lastSync: offline ? get().lastSync : Date.now(),
    offlineList: offline,
    lastBackup: data.lastBackup ?? null,
  });
  if (!local) void receiveSettings(data.settings);
}

/** Not via JSON: with thousands of notes on every refresh, that added up. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((v, i) => sameValue(v, (b as unknown[])[i]));
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return ka.length === kb.length && ka.every((k) => sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

function sameMeta(a: NoteMeta, b: NoteMeta): boolean {
  return (
    a.version === b.version &&
    a.updated_at === b.updated_at &&
    a.created_at === b.created_at &&
    a.deleted_at === b.deleted_at &&
    a.pinned === b.pinned &&
    a.folder_id === b.folder_id &&
    a.title === b.title &&
    a.excerpt === b.excerpt &&
    !!a.enc === !!b.enc &&
    sameValue(a.tags, b.tags) &&
    sameValue(a.info, b.info) &&
    sameValue(a.links, b.links) &&
    a.pv === b.pv
  );
}

export function upsertMeta(meta: NoteMeta) {
  upsertMetas([meta]);
}

/** False (and nothing kept) when the cache or list already has a newer version. */
export function keepNote(n: Note): boolean {
  const cached = noteCache.get(n.id);
  const listed = get().notes[n.id];
  if ((cached && cached.version > n.version) || (listed && listed.version > n.version)) return false;
  noteCache.set(n.id, n);
  const { content: _c, ...meta } = n;
  upsertMeta(meta);
  return true;
}

const prefetching = new Set<string>();

/** For a note about to be opened that this device has no copy of. */
export function prefetchNote(id: string) {
  if (prefetching.has(id) || !get().online || noteCache.has(id)) return;
  prefetching.add(id);
  void api
    .getNote(id)
    .then(keepNote, () => undefined)
    .finally(() => prefetching.delete(id));
}

/** One redraw for all, not one each. */
export function upsertMetas(metas: NoteMeta[]) {
  if (!metas.length) return;
  for (const m of metas) listChangedAt.set(m.id, ++listChange);
  set((s) => {
    const notes = { ...s.notes };
    for (const m of metas) notes[m.id] = m;
    return { notes };
  });
  for (const m of metas) {
    const cached = noteCache.get(m.id);
    if (!cached) continue;
    // Cached text is only good at its own version; never pass old text off as a newer one.
    if (cached.version === m.version) noteCache.set(m.id, { ...cached, ...m });
    else noteCache.delete(m.id);
  }
}

/** Upserts a bulk change's answers in batches rather than one redraw each. */
function batchedUpserts(): { add: (meta: NoteMeta) => void; done: () => void } {
  const waiting: NoteMeta[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = () => {
    clearTimeout(timer);
    timer = undefined;
    upsertMetas(waiting.splice(0));
  };
  return {
    add: (meta) => {
      waiting.push(meta);
      timer ??= setTimeout(done, 150);
    },
    done,
  };
}

export function removeMeta(id: string) {
  listChangedAt.set(id, ++listChange);
  set((s) => {
    const notes = { ...s.notes };
    delete notes[id];
    return { notes };
  });
  noteCache.delete(id);
}

/* ------------------------------------------------------------ toasts ---- */

let toastSeq = 0;
const toastTimes = new Map<number, { left: number; since: number; timer?: ReturnType<typeof setTimeout> }>();
let toastsHeld = false;

function runToastTime(id: number) {
  const t = toastTimes.get(id);
  if (!t || toastsHeld) return;
  t.since = Date.now();
  t.timer = setTimeout(() => dismissToast(id), t.left);
}

export function toast(message: string, opts: Omit<Toast, 'id' | 'message'> = {}) {
  const id = ++toastSeq;
  // The same words again take the place of those showing, unless they can be undone: each Undo is for its own item.
  const kept = (t: Toast) => t.message !== message || t.action?.label === 'Undo';
  set((s) => ({ toasts: [...s.toasts.filter(kept).slice(-3), { id, message, ...opts }] }));
  // Drop timers of toasts pushed off screen.
  const shown = new Set(get().toasts.map((t) => t.id));
  for (const [other, t] of toastTimes) {
    if (shown.has(other)) continue;
    clearTimeout(t.timer);
    toastTimes.delete(other);
  }
  const timeout = opts.timeout ?? (opts.more?.length ? 8000 : opts.action ? 6000 : opts.kind === 'error' ? 6000 : 3200);
  if (timeout > 0) {
    toastTimes.set(id, { left: timeout, since: 0 });
    runToastTime(id);
  }
  return id;
}
export function dismissToast(id: number) {
  clearTimeout(toastTimes.get(id)?.timer);
  toastTimes.delete(id);
  set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}
/** While hovered or focused, so an Undo reached by keyboard is still there. */
export function holdToasts(hold: boolean) {
  if (hold === toastsHeld) return;
  toastsHeld = hold;
  for (const [id, t] of toastTimes) {
    if (hold) {
      if (t.timer === undefined) continue;
      clearTimeout(t.timer);
      t.timer = undefined;
      t.left = Math.max(0, t.left - (Date.now() - t.since));
    } else {
      // So a toast doesn't vanish the instant the pointer leaves it.
      t.left = Math.max(t.left, 1500);
      runToastTime(id);
    }
  }
}
export function toastError(err: unknown) {
  toast(errorMessage(err), { kind: 'error' });
}

/* ------------------------------------------------------------ dialogs --- */

/** Queued rather than replacing the one showing, which would leave its caller waiting forever. */
const waitingDialogs: DialogRequest[] = [];

function ask(dialog: DialogRequest) {
  if (get().dialog) waitingDialogs.push(dialog);
  else set({ dialog });
}

useApp.subscribe((s, prev) => {
  if (prev.dialog && !s.dialog && waitingDialogs.length) set({ dialog: waitingDialogs.shift()! });
});

export function confirmDialog(opts: Omit<DialogRequest, 'kind' | 'resolve'>): Promise<boolean> {
  return new Promise((resolve) => ask({ kind: 'confirm', ...opts, resolve: (v) => resolve(!!v) }));
}

export function chooseDialog(opts: Omit<DialogRequest, 'kind' | 'resolve'> & { altLabel: string }): Promise<'confirm' | 'alt' | null> {
  return new Promise((resolve) => ask({ kind: 'confirm', ...opts, resolve: (v) => resolve(v === 'alt' ? 'alt' : v ? 'confirm' : null) }));
}

export function noticeDialog(opts: Omit<DialogRequest, 'kind' | 'resolve' | 'notice' | 'altLabel'>): Promise<void> {
  return new Promise((resolve) => ask({ kind: 'confirm', ...opts, notice: true, resolve: () => resolve() }));
}

export function promptDialog(opts: Omit<DialogRequest, 'kind' | 'resolve'>): Promise<string | null> {
  return new Promise((resolve) => ask({ kind: 'prompt', ...opts, resolve: (v) => resolve(typeof v === 'string' ? v : null) }));
}

export function openDrawingEditor(drawingId: string | null, noteId: string | null, onSaved?: (drawingId: string) => void): Promise<string | null> {
  return new Promise((resolve) => set({ drawing: { drawingId, noteId, resolve, onSaved } }));
}

/** The view each note was left in, for Back to return to; opened afresh (openNote), it starts in Edit. */
export const leftIn = new Map<string, ViewMode>();

export function bumpDrawing(id: string) {
  set((s) => ({ drawingRevs: { ...s.drawingRevs, [id]: Date.now() } }));
}

/* -------------------------------------------------------------- notes --- */

/** Kept on this device as version 0 until its first save with text reaches the server (saver.ts). */
export async function createNote(init: Partial<Note> = {}, opts: { open?: boolean; mode?: ViewMode; id?: string } = {}) {
  const s = get();
  // Goes where the list is looking, but only while the list is on screen (not from Home on a phone).
  const filter: ListFilter = !phoneLayout() || s.mobileTab === 'notes' ? s.filter : { kind: 'all' };
  const folderId = init.folder_id !== undefined ? init.folder_id : filter.kind === 'folder' ? filter.id : null;
  const tags = init.tags ?? (filter.kind === 'tag' ? [filter.tag] : []);
  const pinned = init.pinned ?? filter.kind === 'pinned';
  const content = init.content ?? '';
  const data = { title: init.title ?? '', content, folder_id: folderId, tags, pinned };
  const { keepNewNote } = await import('./saver');
  const meta = keepNewNote(opts.id ?? newId(), data);
  upsertMeta(meta);
  noteCache.set(meta.id, { ...meta, content });
  if (opts.open !== false) {
    preferredMode.set(meta.id, opts.mode ?? 'edit');
    openNote(meta.id);
  }
  return meta;
}

export async function newNote() {
  try {
    await createNote();
  } catch (err) {
    toastError(err);
  }
}

/** From a [[link]] to a note not written yet: unfiled, untagged and unpinned whatever the list shows, and said, since one tap makes it. */
export async function newLinkedNote(title: string) {
  try {
    const { id } = await createNote({ title, folder_id: null, tags: [], pinned: false });
    toast(`Created “${title}”`, { action: { label: 'Undo', run: () => void trashNote(id) } });
  } catch (err) {
    toastError(err);
  }
}

/** The note is made on the drawing's first save, not on close, so a page closed mid-edit still leaves it in a note. */
export async function newDrawingNote() {
  let made: Promise<NoteMeta | null> | null = null;
  const make = (id: string) => {
    const data = { title: 'Untitled drawing', content: `![Drawing](/api/drawings/${id}.svg)\n` };
    made ??= createNote(data, { open: false }).catch((err) => {
      toastError(err);
      return null;
    });
  };
  const drawingId = await openDrawingEditor(null, null, make);
  if (drawingId) make(drawingId);
  // Set by `make`, which the compiler can't see run.
  const making = made as Promise<NoteMeta | null> | null;
  const meta = drawingId && making ? await making : null;
  if (!meta) return;
  preferredMode.set(meta.id, 'read');
  openNote(meta.id);
}

/** A note holding a starter diagram, opened with the cursor at the end of its code: written with the drawing below. */
export async function newDiagramNote() {
  const code = MERMAID_TEMPLATES[0].code;
  try {
    const meta = await createNote({ title: 'Untitled diagram', content: `\`\`\`mermaid\n${code}\n\`\`\`\n` }, { open: false });
    preferredMode.set(meta.id, 'edit');
    // #L counts lines from 0: the fence is line 0, so this is the code's last line.
    openNote(meta.id, { hash: `#L${code.split('\n').length}` });
  } catch (err) {
    toastError(err);
  }
}

export async function captureNote(text: string): Promise<boolean> {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const [first, ...rest] = trimmed.split('\n');
  // A to-do stays in the text too, or it would be a title and never a task.
  const [task] = parseTasks(first);
  const firstPlain = task?.text || first.replace(/^#+\s*|[*_`>]/g, '').replace(/^[-+]\s(\[[ xX]\]\s)?/, '').trim();
  const short = firstPlain.length <= 80;
  const title = short ? firstPlain : `${firstPlain.slice(0, 60).trim()}…`;
  const content = short && !task ? rest.join('\n').trim() : trimmed;
  try {
    // Not pinned just because the list showed pinned notes.
    const meta = await createNote({ title, content, pinned: false }, { open: false });
    toast(serverReachable() ? 'Saved to your notes' : 'Saved on this device. It syncs once you’re back online.', {
      kind: 'success',
      action: { label: 'Open', run: () => openNote(meta.id) },
    });
    return true;
  } catch (err) {
    toastError(err);
    return false;
  }
}

/** Each change sends the whole value, so two in flight could land out of order; one at a time per note. */
const metaQueues = new Map<string, { tail: Promise<void>; waiting: MetaPatch[] }>();

export function updateNoteMeta(id: string, patch: Partial<Pick<NoteMeta, 'folder_id' | 'tags' | 'pinned'>>): Promise<void> {
  const prev = get().notes[id];
  if (prev) upsertMeta({ ...prev, ...patch });
  const queue = metaQueues.get(id) ?? { tail: Promise.resolve(), waiting: [] };
  metaQueues.set(id, queue);
  queue.waiting.push(patch);
  // Pending changes stay shown on top of each answer, rather than flickering back.
  const withWaiting = (meta: NoteMeta) => Object.assign({ ...meta }, ...queue.waiting) as NoteMeta;
  const run = queue.tail.then(async () => {
    try {
      if (await keptWithLocalNote(id, patch)) {
        queue.waiting.shift();
        return;
      }
      const meta = await api.updateNote(id, patch);
      queue.waiting.shift();
      upsertMeta(withWaiting(meta));
    } catch (err) {
      queue.waiting.shift();
      if (prev) revertMeta(id, prev, patch);
      const now = get().notes[id];
      if (now && queue.waiting.length) upsertMeta(withWaiting(now));
      toastError(err);
      // The folder was deleted elsewhere: refresh so it leaves the sidebar and menus.
      if (err instanceof ApiError && err.code === 'folder_missing') void loadAll(true);
    } finally {
      if (metaQueues.get(id) === queue && !queue.waiting.length) metaQueues.delete(id);
    }
  });
  queue.tail = run;
  return run;
}

/** For a note not on the server yet: sends it first, else keeps the change with it (true). */
async function keptWithLocalNote(id: string, patch: MetaPatch): Promise<boolean> {
  const saver = await import('./saver');
  if (!saver.isLocalNote(id)) return false;
  await saver.flush(id);
  return saver.amendLocalNote(id, patch);
}

/** A note not on the server yet goes there first; one with nothing in it is simply forgotten (true). */
async function sendIfLocal(id: string): Promise<boolean> {
  const saver = await import('./saver');
  if (!saver.isLocalNote(id)) return false;
  await saver.flush(id);
  return saver.discardIfEmpty(id);
}

/* ---------------------------------------------------- many at once --- */

type MetaPatch = Partial<Pick<NoteMeta, 'folder_id' | 'tags' | 'pinned'>>;

/** Applied to the note as it is now: a text save may have landed meanwhile. */
function revertMeta(id: string, prev: NoteMeta, patch: MetaPatch) {
  const now = get().notes[id];
  if (!now) return;
  const back: MetaPatch = {};
  if ('folder_id' in patch) back.folder_id = prev.folder_id;
  if ('tags' in patch) back.tags = prev.tags;
  if ('pinned' in patch) back.pinned = prev.pinned;
  upsertMeta({ ...now, ...back });
}

async function fewAtATime<T>(items: T[], task: (item: T) => Promise<void>, size = 4) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await task(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
}

/** Returns the ids saved; the rest revert. */
export async function updateNotesMeta(changes: Array<{ id: string; patch: MetaPatch }>): Promise<string[]> {
  const before = new Map<string, NoteMeta>();
  const shown: NoteMeta[] = [];
  for (const { id, patch } of changes) {
    const prev = get().notes[id];
    if (!prev) continue;
    before.set(id, prev);
    shown.push({ ...prev, ...patch });
  }
  upsertMetas(shown);
  const saved: string[] = [];
  let failure: unknown = null;
  let failed = 0;
  const answers = batchedUpserts();
  await fewAtATime(changes, async ({ id, patch }) => {
    try {
      if (!(await keptWithLocalNote(id, patch))) answers.add(await api.updateNote(id, patch));
      saved.push(id);
    } catch (err) {
      const prev = before.get(id);
      if (prev) revertMeta(id, prev, patch);
      failure = err;
      failed++;
    }
  });
  answers.done();
  if (failed) {
    toast(`${failed === 1 ? 'A note' : `${failed} notes`} couldn’t be changed: ${errorMessage(failure)}`, { kind: 'error' });
    if (failure instanceof ApiError && failure.code === 'folder_missing') void loadAll(true);
  }
  return saved;
}

/** Every move of notes to a folder (null: none) goes through here: it says where, with Undo. */
export async function moveNotes(ids: string[], folderId: string | null) {
  const before = ids.map((id) => get().notes[id]).filter((n) => n && n.folder_id !== folderId);
  if (!before.length) return;
  // One note's changes go in its own queue, so a tag or pin changed just before isn't shown undone.
  const put = async (to: (n: NoteMeta) => string | null) => {
    if (before.length === 1) await updateNoteMeta(before[0].id, { folder_id: to(before[0]) });
    else await updateNotesMeta(before.map((n) => ({ id: n.id, patch: { folder_id: to(n) } })));
  };
  await put(() => folderId);
  const moved = before.filter((n) => get().notes[n.id]?.folder_id === folderId).length;
  if (!moved) return;
  const name = folderId ? (get().folders.find((f) => f.id === folderId)?.name ?? 'the folder') : 'No folder';
  toast(`Moved ${moved} ${moved === 1 ? 'note' : 'notes'} to ${name}`, {
    kind: 'success',
    action: { label: 'Undo', run: () => void put((n) => n.folder_id) },
  });
}

export async function trashNotes(ids: string[]) {
  const done: string[] = [];
  let failure: unknown = null;
  const answers = batchedUpserts();
  await fewAtATime(ids, async (id) => {
    try {
      if (await sendIfLocal(id)) return;
      answers.add(await api.trashNote(id));
      done.push(id);
    } catch (err) {
      failure = err;
    }
  });
  answers.done();
  // Back, not forward to Home, so the note's step goes too.
  if (done.includes(get().noteId ?? '')) goBack();
  if (failure) toastError(failure);
  if (!done.length) return;
  toast(`Moved ${done.length} ${done.length === 1 ? 'note' : 'notes'} to the trash`, {
    action: { label: 'Undo', run: () => void restoreNotes(done) },
  });
}

export async function restoreNotes(ids: string[]) {
  let restored = 0;
  let failure: unknown = null;
  const answers = batchedUpserts();
  await fewAtATime(ids, async (id) => {
    try {
      answers.add(await api.restoreNote(id));
      restored++;
    } catch (err) {
      failure = err;
    }
  });
  answers.done();
  if (failure) toastError(failure);
  else if (restored) toast(`Restored ${restored} ${restored === 1 ? 'note' : 'notes'}`, { kind: 'success' });
}

/** Returns whether it went ahead. */
export async function deleteNotesForever(chosen: string[]): Promise<boolean> {
  // Only notes in the trash, whatever was passed in.
  let ids = chosen.filter((id) => get().notes[id]?.deleted_at);
  const n = ids.length;
  if (!n) return false;
  const ok = await confirmDialog({
    title: `Delete ${n} ${n === 1 ? 'note' : 'notes'} forever?`,
    message: 'Their history goes with them. This can’t be undone.',
    confirmLabel: 'Delete forever',
    danger: true,
  });
  if (!ok) return false;
  // Any restored while the question was up stay.
  ids = ids.filter((id) => get().notes[id]?.deleted_at);
  const gone = ids.map((id) => get().notes[id]).filter(Boolean);
  const deleted: string[] = [];
  let failure: unknown = null;
  await fewAtATime(ids, async (id) => {
    try {
      await api.deleteNote(id);
      deleted.push(id);
    } catch (err) {
      failure = err;
    }
  });
  await forgetEdits(deleted);
  deleted.forEach(removeMeta);
  if (failure instanceof ApiError && failure.code === 'not_in_trash') void loadAll(true);
  if (deleted.includes(get().noteId ?? '')) goBack();
  const counted = (k: number) => `${k} ${k === 1 ? 'note' : 'notes'}`;
  if (failure && deleted.length) toast(`Deleted ${counted(deleted.length)} forever; ${counted(ids.length - deleted.length)} couldn’t be: ${errorMessage(failure)}`, { kind: 'error' });
  else if (failure) toastError(failure);
  else toast(`Deleted ${counted(deleted.length)} forever`, { kind: 'success', ...removeFilesTheyUsed(gone.filter((n) => deleted.includes(n.id))) });
  return true;
}

/* -------------------------------------------------------------- tags --- */

const sameTag = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function restoreTags(before: Array<{ id: string; tags: string[] }>) {
  void updateNotesMeta(before.map(({ id, tags }) => ({ id, patch: { tags } })));
}

/**
 * The tags under it go along (work/clients with work), in trashed notes too. Renaming to a tag already in
 * use merges the two, after asking.
 */
export async function renameTag(from: string, raw: string) {
  const to = cleanTags([raw])[0] ?? '';
  if (!to || to === from) return;
  // Moved to a place under itself (work to work/general), it goes alone: work/clients isn't work/general/clients.
  const alone = !sameTag(from, to) && isUnder(to, from);
  const moves = (t: string) => (alone ? sameTag(t, from) : isUnder(t, from));
  const depth = from.split('/').length;
  const renamed = (t: string) => (moves(t) ? cleanTags([[to, ...t.split('/').slice(depth)].join('/')])[0] : t);
  const all = Object.values(get().notes);
  const notes = all.filter((n) => !n.tagsUnreadable && n.tags.some(moves));
  if (!notes.length) return;
  const names = new Set(notes.flatMap((n) => n.tags.filter(moves).map((t) => renamed(t).toLowerCase())));
  const merging = all.flatMap((n) => n.tags).find((t) => !moves(t) && names.has(t.toLowerCase()));
  if (merging) {
    const ok = await confirmDialog({
      title: `Merge #${from} into #${to}?`,
      message: `#${merging} is already a tag. ${notes.length === 1 ? `The note tagged #${from} gets` : `The ${notes.length} notes tagged #${from} get`} #${to} instead.`,
      confirmLabel: 'Merge tags',
    });
    if (!ok) return;
  }
  const before = notes.map((n) => ({ id: n.id, tags: n.tags }));
  // Cleaned, so a note with both tags is left with one.
  const changes = notes.map((n) => ({ id: n.id, patch: { tags: cleanTags(n.tags.map(renamed)) } }));
  const { filter } = get();
  if (filter.kind === 'tag' && moves(filter.tag)) setFilter({ kind: 'tag', tag: renamed(filter.tag) }, { replace: true });
  const saved = await updateNotesMeta(changes);
  if (!saved.length) return;
  toast(`${merging ? 'Merged' : 'Renamed'} #${from} ${merging ? 'into' : 'to'} #${to} in ${saved.length} ${saved.length === 1 ? 'note' : 'notes'}`, {
    kind: 'success',
    action: { label: 'Undo', run: () => restoreTags(before.filter((b) => saved.includes(b.id))) },
  });
}

export async function promptRenameTag(tag: string) {
  const name = await promptDialog({ title: `Rename #${tag}`, initial: tag, confirmLabel: 'Rename', placeholder: 'New tag name' });
  if (name?.trim()) await renameTag(tag, name);
}

/** The tags under it go too (work/clients with work), as with renameTag. */
export async function removeTag(tag: string) {
  const notes = Object.values(get().notes).filter((n) => !n.tagsUnreadable && n.tags.some((t) => isUnder(t, tag)));
  if (!notes.length) return;
  const under = notes.some((n) => n.tags.some((t) => isUnder(t, tag) && !sameTag(t, tag)));
  const ok = await confirmDialog({
    title: `Remove #${tag}?`,
    message: `It comes off ${notes.length} ${notes.length === 1 ? 'note' : 'notes'}${under ? ', with the tags under it' : ''}. The notes themselves stay.`,
    confirmLabel: 'Remove tag',
    danger: true,
  });
  if (!ok) return;
  const before = notes.map((n) => ({ id: n.id, tags: n.tags }));
  const s = get();
  if (s.filter.kind === 'tag' && isUnder(s.filter.tag, tag)) setFilter({ kind: 'all' }, { replace: true });
  const saved = await updateNotesMeta(notes.map((n) => ({ id: n.id, patch: { tags: n.tags.filter((t) => !isUnder(t, tag)) } })));
  if (!saved.length) return;
  toast(`Removed #${tag} from ${saved.length} ${saved.length === 1 ? 'note' : 'notes'}`, {
    action: { label: 'Undo', run: () => restoreTags(before.filter((b) => saved.includes(b.id))) },
  });
}

export async function trashNote(id: string) {
  try {
    if (await sendIfLocal(id)) {
      if (get().noteId === id) goBack();
      return;
    }
    const meta = await api.trashNote(id);
    upsertMeta(meta);
    // Back, not forward to Home, so the note's step goes too.
    const open = get().noteId === id;
    if (open) goBack();
    toast('Moved to trash', {
      more: [{ label: 'Delete forever', danger: true, run: () => void deleteNoteForever(id) }],
      action: {
        label: 'Undo',
        // Back where it was: open, if it was; otherwise in the list, whatever else is open left as it is.
        run: () => void restoreNote(id, open),
      },
    });
  } catch (err) {
    toastError(err);
  }
}

export async function restoreNote(id: string, reopen = false) {
  try {
    const meta = await api.restoreNote(id);
    upsertMeta(meta);
    if (reopen) openNote(id);
    else toast('Note restored', { kind: 'success' });
  } catch (err) {
    toastError(err);
  }
}

export async function deleteNoteForever(id: string) {
  const ok = await confirmDialog({
    title: 'Delete this note forever?',
    message: 'Its history goes with it. This can’t be undone.',
    confirmLabel: 'Delete forever',
    danger: true,
  });
  if (!ok) return;
  const note = get().notes[id];
  try {
    await api.deleteNote(id);
    await forgetEdits([id]);
    const offer = removeFilesTheyUsed(note ? [note] : []);
    removeMeta(id);
    if (get().noteId === id) goBack();
    toast('Note deleted forever', { kind: 'success', ...offer });
  } catch (err) {
    toastError(err);
    if (err instanceof ApiError && err.code === 'not_in_trash') void loadAll(true);
  }
}

/** Attachments outlive deleted notes, so offer Settings' "Remove unused files" right then. */
function removeFilesTheyUsed(notes: NoteMeta[]): { action?: ToastAction; timeout?: number } {
  const had = notes.some(
    (n) => n.info?.th || n.info?.im || n.info?.dr || /\/api\/(?:files|drawings)\//.test(noteCache.get(n.id)?.content ?? ''),
  );
  if (!had) return {};
  return { timeout: 10_000, action: { label: 'Remove unused files', run: () => void import('./cleanup').then((m) => m.removeUnusedFilesNow()) } };
}

/** So they're never sent, retried or "rescued" later. */
async function forgetEdits(ids: string[]) {
  const { forget } = await import('./saver');
  ids.forEach(forget);
}

export async function emptyTrash() {
  const trashed = Object.values(get().notes)
    .filter((n) => n.deleted_at)
    .map((n) => n.id);
  const count = trashed.length;
  if (!count) return;
  const ok = await confirmDialog({
    title: `Delete ${count} ${count === 1 ? 'note' : 'notes'} forever?`,
    message: 'Everything in the trash is removed permanently.',
    confirmLabel: 'Empty trash',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.emptyTrash();
    await forgetEdits(trashed);
    const offer = removeFilesTheyUsed(trashed.map((id) => get().notes[id]).filter(Boolean));
    set((s) => ({ notes: Object.fromEntries(Object.entries(s.notes).filter(([, n]) => !n.deleted_at)) }));
    toast('Trash emptied', { kind: 'success', ...offer });
  } catch (err) {
    toastError(err);
  }
}

/** Includes unsaved edits, not just the last saved version. */
export async function duplicateNote(id: string) {
  try {
    const [{ unsavedPatch }, { knownText }] = await Promise.all([import('./saver'), import('./liveEdit')]);
    const meta = get().notes[id];
    const known = knownText(id);
    const fetched = known && meta ? null : (noteCache.get(id) ?? (await api.getNote(id)));
    const title = unsavedPatch(id)?.title ?? meta?.title ?? fetched?.title ?? '';
    await createNote({
      title: `${title.trim() || 'Untitled'} (copy)`,
      content: known ? known.content : (fetched?.content ?? ''),
      folder_id: meta ? meta.folder_id : (fetched?.folder_id ?? null),
      // Tags that couldn't be decrypted are a stand-in, never saved as the note's own.
      tags: meta ? (meta.tagsUnreadable ? [] : meta.tags) : (fetched?.tags ?? []),
    });
  } catch (err) {
    toastError(err);
  }
}

/* ------------------------------------------------------------ folders --- */

export async function createFolder(parentId: string | null = null): Promise<Folder | null> {
  const name = await promptDialog({
    title: parentId ? 'New subfolder' : 'New folder',
    placeholder: 'Folder name',
    confirmLabel: 'Create folder',
  });
  if (!name?.trim()) return null;
  try {
    const folder = await api.createFolder({ name: name.trim(), parent_id: parentId });
    set((s) => ({ folders: [...s.folders, folder] }));
    return folder;
  } catch (err) {
    toastError(err);
    // Parent deleted elsewhere: refresh so it leaves the sidebar and menus.
    if (err instanceof ApiError && err.code === 'folder_missing') void loadAll(true);
    return null;
  }
}

export async function renameFolder(folder: Folder) {
  const name = await promptDialog({ title: 'Rename folder', initial: folder.name, confirmLabel: 'Rename' });
  if (!name?.trim() || name.trim() === folder.name) return;
  try {
    const updated = await api.updateFolder(folder.id, { name: name.trim() });
    set((s) => ({ folders: s.folders.map((f) => (f.id === folder.id ? updated : f)) }));
  } catch (err) {
    toastError(err);
  }
}

export async function moveFolder(folder: Folder, parentId: string | null) {
  try {
    const updated = await api.updateFolder(folder.id, { parent_id: parentId });
    set((s) => ({ folders: s.folders.map((f) => (f.id === folder.id ? updated : f)) }));
  } catch (err) {
    toastError(err);
    if (err instanceof ApiError && err.code === 'folder_missing') void loadAll(true);
  }
}

export function copyNoteLink(id: string) {
  const url = `${location.origin}/note/${id}`;
  // No clipboard (insecure page, old browser): show the link to copy by hand.
  if (!navigator.clipboard) return void toast(url);
  void navigator.clipboard.writeText(url).then(
    () => toast('Link copied', { kind: 'success' }),
    () => toast(url),
  );
}

export function folderDescendants(folders: Folder[], id: string): Set<string> {
  const out = new Set<string>([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of folders) {
      if (f.parent_id && out.has(f.parent_id) && !out.has(f.id)) {
        out.add(f.id);
        grew = true;
      }
    }
  }
  return out;
}

export async function deleteFolder(folder: Folder) {
  const s = get();
  const ids = folderDescendants(s.folders, folder.id);
  const inside = Object.values(s.notes).filter((n) => n.folder_id && ids.has(n.folder_id));
  const live = inside.filter((n) => !n.deleted_at).map((n) => n.id);
  const count = live.length;
  const ok = await confirmDialog({
    title: `Delete “${folder.name}”?`,
    message:
      count > 0
        ? `${count} ${count === 1 ? 'note moves' : 'notes move'} to the trash, along with any subfolders.`
        : 'The folder is empty. Any subfolders are removed too.',
    confirmLabel: 'Delete folder',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.deleteFolder(folder.id);
    if (s.filter.kind === 'folder' && ids.has(s.filter.id)) setFilter({ kind: 'all' }, { replace: true });
    await loadAll(true);
  } catch (err) {
    toastError(err);
    return;
  }
  // As they were, each folder after the one it's in (the order folderDescendants finds them).
  const gone = [...ids].flatMap((id) => s.folders.find((f) => f.id === id) ?? []);
  const undo = async () => {
    try {
      for (const { id, name, parent_id, sort } of gone) await api.createFolder({ id, name, parent_id, sort });
      if (live.length) await restoreNotes(live);
      await updateNotesMeta(inside.map((n) => ({ id: n.id, patch: { folder_id: n.folder_id } })));
    } catch (err) {
      toastError(err);
    }
    await loadAll(true);
  };
  toast(`Deleted “${folder.name}”${count ? `, and moved ${count} ${count === 1 ? 'note' : 'notes'} to the trash` : ''}`, {
    // A name that couldn't be decrypted is a stand-in, never saved as the folder's own.
    ...(gone.some((f) => f.nameUnreadable) ? {} : { action: { label: 'Undo', run: () => void undo() } }),
  });
}

export function folderPath(folders: Folder[], id: string | null): Folder[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const out: Folder[] = [];
  let cur = id ? byId.get(id) : undefined;
  let guard = 0;
  while (cur && guard++ < 50) {
    out.unshift(cur);
    cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
  }
  return out;
}

/* -------------------------------------------------------- daily note ---- */

export async function openDailyNote() {
  const { openJournal } = await import('./journal');
  await openJournal(todayIso());
}

/* ------------------------------------------------------- background ----- */

/*
 * Refresh on picking the device up again, so other devices' saves show before anything is typed on top
 * of older text. The idle check covers a window that kept focus while the person was on their phone.
 */
const REFRESH_GAP_MS = 10_000;
const IDLE_MS = 60_000;

function refreshIfStale() {
  const s = get();
  if (s.status === 'ready' && Date.now() - s.lastSync > REFRESH_GAP_MS) void loadAll(true, { ifIdle: true });
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshIfStale();
});
window.addEventListener('focus', refreshIfStale);
window.addEventListener('pageshow', (e) => {
  if (e.persisted) refreshIfStale();
});
window.addEventListener('online', refreshIfStale);
onReachabilityChange((reachable) => {
  if (reachable) refreshIfStale();
});
let lastActive = Date.now();
const onActivity = () => {
  const now = Date.now();
  if (now - lastActive > IDLE_MS) refreshIfStale();
  lastActive = now;
};
window.addEventListener('pointerdown', onActivity, { capture: true, passive: true });
window.addEventListener('keydown', onActivity, { capture: true });
