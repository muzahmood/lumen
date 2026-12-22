// @vitest-environment jsdom
/**
 * The app's state and its one-note actions (src/lib/store.ts), beyond sync-store.test.ts (which covers
 * changing many notes at once): an empty library, loading failing, one note's folder, tags or pin not
 * saving, the trash and deleting forever, folders, and getting around.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newMasterKey } from '../../src/lib/crypto';
import { json, NOW, plainRow, polyfillMatchMedia, settle, standInServer, type StandIn } from './cov-helpers';

polyfillMatchMedia();

let store: typeof import('../../src/lib/store');
let saver: typeof import('../../src/lib/saver');
let server: StandIn;

const folder = (id: string, parent: string | null = null, name = id) => ({ id, name, parent_id: parent, sort: 0, created_at: NOW, updated_at: NOW });
const toasts = () => store.useApp.getState().toasts;

async function answer(value: unknown) {
  await vi.waitFor(() => expect(store.useApp.getState().dialog).not.toBeNull());
  const d = store.useApp.getState().dialog!;
  store.useApp.setState({ dialog: null });
  d.resolve(value as never);
  return d;
}

function seed(id: string, fields: Partial<ReturnType<typeof plainRow>> = {}) {
  const row = plainRow(id, { content: 'text', ...fields });
  server.rows.set(id, row);
  const { content: _c, ...meta } = row;
  store.upsertMeta(meta as never);
  return row;
}

beforeEach(async () => {
  vi.stubGlobal('BroadcastChannel', undefined);
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
  server = standInServer();
  vi.resetModules();
  store = await import('../../src/lib/store');
  saver = await import('../../src/lib/saver');
  // Unlocked, with a key the stand-in reads with (cov-helpers.ts).
  server.key = await newMasterKey();
  (await import('../../src/lib/api')).setCodec((await import('../../src/lib/e2ee')).createCodec(server.key));
  store.useApp.setState({ toasts: [], dialog: null });
});

afterEach(() => {
  // Its window listeners outlive it (vi.resetModules): not 'ready', it never refreshes in a later test.
  store.useApp.setState({ status: 'loading' });
  saver.discardAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('an empty library', () => {
  it('stays empty: no note is made for it, however often it loads (two devices made two)', async () => {
    await store.loadAll();
    await store.loadAll();
    expect(server.requests('POST', '/api/notes')).toEqual([]);
    expect(store.useApp.getState().notes).toEqual({});
  });
});

describe('loading', () => {
  it('that fails shows why, unless it was a quiet refresh of a list already showing', async () => {
    server.on('GET', '/api/bootstrap', () => Promise.reject(new TypeError('Failed to fetch')));
    await store.loadAll();
    expect(store.useApp.getState()).toMatchObject({ status: 'error', loadError: 'Can’t reach the server. Check your connection.' });
  });

  it('shares one request between routine refreshes made together, and follows one with one more after a change', async () => {
    await Promise.all([store.loadAll(true, { ifIdle: true }), store.loadAll(true, { ifIdle: true }), store.loadAll(true, { ifIdle: true })]);
    expect(server.requests('GET', '/api/bootstrap')).toHaveLength(1);
    // Asked for after changing something, while a refresh from before it is on its way: one more, shared.
    await Promise.all([store.loadAll(true), store.loadAll(true), store.loadAll(true)]);
    expect(server.requests('GET', '/api/bootstrap')).toHaveLength(3);
  });

  /** The list as the server has it now, answered only once `open` is called (a slow refresh). */
  function slowList() {
    const listed = [...server.rows.values()].map(({ content: _c, ...meta }) => meta);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    server.on('GET', '/api/bootstrap', async () => {
      await gate;
      return json(200, { me: {}, notes: listed, folders: [], serverTime: NOW });
    });
    return () => open();
  }

  it('doesn’t take back a note made, or saved, here while a refresh was on its way', async () => {
    seed('n1', { title: 'Before' });
    const answer = slowList();
    const refresh = store.loadAll(true, { ifIdle: true });
    await settle();
    const made = await store.createNote({ title: 'Made meanwhile' }, { open: false });
    store.upsertMeta({ ...store.useApp.getState().notes.n1, title: 'Saved meanwhile', version: 2 });
    answer();
    await refresh;
    expect(store.useApp.getState().notes[made.id]?.title).toBe('Made meanwhile');
    expect(store.useApp.getState().notes.n1).toMatchObject({ title: 'Saved meanwhile', version: 2 });
  });

  it('doesn’t bring back a note deleted here while a refresh was on its way', async () => {
    seed('n1');
    const answer = slowList();
    const refresh = store.loadAll(true, { ifIdle: true });
    await settle();
    store.removeMeta('n1');
    answer();
    await refresh;
    expect(store.useApp.getState().notes.n1).toBeUndefined();
  });

  it('refreshes when the tab comes back after more than 10 seconds, and not sooner', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    await store.loadAll(true);
    const visible = () => document.dispatchEvent(new Event('visibilitychange'));
    vi.setSystemTime(NOW + 5_000);
    visible();
    await settle();
    expect(server.requests('GET', '/api/bootstrap')).toHaveLength(1);
    vi.setSystemTime(NOW + 15_000);
    visible();
    await settle();
    expect(server.requests('GET', '/api/bootstrap')).toHaveLength(2);
  });

  it('refreshes when the window gets focus again, or the connection comes back', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    await store.loadAll(true);
    vi.setSystemTime(NOW + 15_000);
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(server.requests('GET', '/api/bootstrap')).toHaveLength(2);
    vi.setSystemTime(NOW + 30_000);
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(server.requests('GET', '/api/bootstrap')).toHaveLength(3);
  });

  it('isn’t offline on the browser’s word alone, only once a request doesn’t get through', async () => {
    const seen: boolean[] = [];
    store.useApp.subscribe((s, prev) => s.online !== prev.online && seen.push(s.online));
    window.dispatchEvent(new Event('offline'));
    await settle();
    expect(seen).toEqual([]);
    server.on('*', /.*/, () => Promise.reject(new TypeError('Failed to fetch')));
    await store.loadAll(true);
    await settle();
    expect(seen).toEqual([false]);
  });

  it('refreshes on the first touch after a minute without one (a window that kept focus meanwhile)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    await store.loadAll(true);
    const touch = () => window.dispatchEvent(new Event('pointerdown'));
    touch();
    vi.setSystemTime(NOW + 30_000);
    touch();
    await settle();
    expect(server.requests('GET', '/api/bootstrap')).toHaveLength(1);
    vi.setSystemTime(NOW + 100_000);
    touch();
    await settle();
    expect(server.requests('GET', '/api/bootstrap')).toHaveLength(2);
  });
});

describe('changing one note’s folder, tags or pin', () => {
  it('shows the change at once and keeps it when it saves', async () => {
    seed('n1');
    await store.updateNoteMeta('n1', { pinned: true });
    expect(store.useApp.getState().notes.n1.pinned).toBe(true);
    expect(server.rows.get('n1')!.pinned).toBe(true);
  });

  it('puts back only what it changed when the save fails, and says why', async () => {
    seed('n1', { tags: ['a'] });
    server.on('PATCH', '/api/notes/n1', () => json(500, { error: 'server_error', message: 'Something went wrong on the server.' }));
    const saving = store.updateNoteMeta('n1', { tags: ['a', 'b'] });
    expect(store.useApp.getState().notes.n1.tags).toEqual(['a', 'b']);
    // A save of the note's text landed meanwhile.
    store.upsertMeta({ ...store.useApp.getState().notes.n1, title: 'Newer title', version: 2 });
    await saving;
    expect(store.useApp.getState().notes.n1).toMatchObject({ tags: ['a'], title: 'Newer title', version: 2 });
    expect(toasts().map((t) => t.message)).toEqual(['Something went wrong on the server.']);
  });

  it('sends quick changes one at a time, in order, so a later one is never undone by an earlier one landing last', async () => {
    seed('n1', { tags: [] });
    const gates: Array<() => void> = [];
    server.on('PATCH', '/api/notes/n1', async () => {
      await new Promise<void>((open) => gates.push(open));
      return undefined; // then the stand-in server answers as usual
    });
    const first = store.updateNoteMeta('n1', { tags: ['alpha'] });
    const second = store.updateNoteMeta('n1', { tags: ['alpha', 'beta'] });
    await settle();
    // The second waits for the first, and the screen shows both meanwhile.
    expect(server.requests('PATCH', '/api/notes/n1')).toHaveLength(1);
    expect(store.useApp.getState().notes.n1.tags).toEqual(['alpha', 'beta']);
    gates.shift()!();
    await first;
    await settle();
    // The first's answer doesn't take the second's tag off the screen while it's on its way.
    expect(store.useApp.getState().notes.n1.tags).toEqual(['alpha', 'beta']);
    expect(server.requests('PATCH', '/api/notes/n1')).toHaveLength(2);
    gates.shift()!();
    await second;
    expect(server.rows.get('n1')!.tags).toEqual(['alpha', 'beta']);
    expect(store.useApp.getState().notes.n1.tags).toEqual(['alpha', 'beta']);
  });

  it('refreshes the list when the folder it was moved to was deleted elsewhere', async () => {
    seed('n1');
    server.on('PATCH', '/api/notes/n1', () => json(404, { error: 'folder_missing', message: 'That folder no longer exists.' }));
    await store.updateNoteMeta('n1', { folder_id: 'gone1' });
    await settle();
    expect(store.useApp.getState().notes.n1.folder_id).toBeNull();
    expect(server.requests('GET', '/api/bootstrap')).toHaveLength(1);
  });
});

const real = window.matchMedia;
const phone = (on: boolean) => {
  window.matchMedia = ((q: string) => ({ matches: on && q.includes('max-width: 759px'), media: q, addEventListener() {}, removeEventListener() {} })) as never;
};
afterEach(() => {
  window.matchMedia = real;
});

describe('where a new note goes', () => {
  it('into the folder the list shows, on a wide screen where the list is beside the page', async () => {
    phone(false);
    store.useApp.setState({ filter: { kind: 'folder', id: 'f1' } });
    expect(await store.createNote({}, { open: false })).toMatchObject({ folder_id: 'f1' });
  });

  it('on a phone, only while the list is the page showing, not from Home with a filter left from before', async () => {
    phone(true);
    store.useApp.setState({ filter: { kind: 'pinned' }, mobileTab: 'home' });
    expect(await store.createNote({}, { open: false })).toMatchObject({ folder_id: null, pinned: false, tags: [] });
    store.useApp.setState({ mobileTab: 'notes' });
    expect(await store.createNote({}, { open: false })).toMatchObject({ pinned: true });
  });

  it('a quick capture is never pinned for the list showing pinned notes', async () => {
    phone(false);
    store.useApp.setState({ filter: { kind: 'pinned' } });
    await store.captureNote('Buy milk');
    await saver.flushAll();
    expect(server.requests('POST', '/api/notes').at(-1)!.body).toMatchObject({ title: 'Buy milk', pinned: false });
  });
});

describe('a [[link]] to a note not written yet', () => {
  it('makes it unpinned, untagged and unfiled whatever the list shows, and says so with Undo', async () => {
    phone(false);
    store.useApp.setState({ filter: { kind: 'pinned' } });
    await store.newLinkedNote('New idea');
    await saver.flushAll();
    expect(server.requests('POST', '/api/notes').at(-1)!.body).toMatchObject({ title: 'New idea', pinned: false, tags: [], folder_id: null });
    const id = store.useApp.getState().noteId!;
    const said = store.useApp.getState().toasts.at(-1)!;
    expect(said).toMatchObject({ message: 'Created “New idea”', action: { label: 'Undo' } });
    said.action!.run();
    await vi.waitFor(() => expect(store.useApp.getState().notes[id].deleted_at).toBeTruthy());
  });
});

describe('picking a list on a phone', () => {
  it('closes the open note, which would cover it; on a wide screen the note stays', () => {
    for (const isPhone of [true, false]) {
      phone(isPhone);
      store.openNote('n1');
      store.setFilter({ kind: 'tag', tag: 'work' });
      expect(store.useApp.getState()).toMatchObject({ noteId: isPhone ? null : 'n1', mobileTab: 'notes', filter: { kind: 'tag', tag: 'work' } });
    }
  });
});

describe('duplicating a note', () => {
  it('copies it as it’s shown, with edits not saved yet, not the last version saved', async () => {
    seed('n1', { title: 'Plans', content: 'first part', tags: ['work'] });
    store.noteCache.set('n1', { ...server.rows.get('n1')! } as never);
    // Typed, and not saved yet (the server isn't answering).
    server.on('PATCH', '/api/notes/n1', () => new Promise<Response>(() => undefined));
    saver.edit('n1', { title: 'Plans v2', content: 'first part and the second part' }, 1);
    await store.duplicateNote('n1');
    const copy = Object.values(store.useApp.getState().notes).find((n) => n.title === 'Plans v2 (copy)')!;
    await saver.flush(copy.id);
    const made = server.requests('POST', '/api/notes').at(-1)!;
    expect(made.body).toMatchObject({ title: 'Plans v2 (copy)', content: 'first part and the second part', tags: ['work'] });
  });
});

describe('the trash', () => {
  it('trashing the open note goes home, with Undo to bring it back and open it', async () => {
    seed('n1');
    store.openNote('n1');
    await store.trashNote('n1');
    // Back to where it was opened from (a moment later, as Back is), its step gone with it.
    await vi.waitFor(() => expect(store.useApp.getState().noteId).toBeNull());
    expect(location.pathname).toBe('/');
    expect(store.useApp.getState().notes.n1.deleted_at).not.toBeNull();
    const t = toasts().find((x) => x.message === 'Moved to trash')!;
    t.action!.run();
    await settle();
    expect(store.useApp.getState().notes.n1.deleted_at).toBeNull();
    expect(store.useApp.getState().noteId).toBe('n1');
  });

  it('“Delete forever” from that message asks first, then deletes the note and its unsent edits', async () => {
    seed('n1');
    await store.trashNote('n1');
    saver.track({ ...plainRow('n1'), version: 1 } as never);
    saver.edit('n1', { content: 'never to be sent' });
    toasts().find((x) => x.message === 'Moved to trash')!.more![0].run();
    const d = await answer(true);
    expect(d).toMatchObject({ title: 'Delete this note forever?', danger: true });
    await vi.waitFor(() => expect(server.rows.has('n1')).toBe(false));
    await settle();
    expect(store.useApp.getState().notes.n1).toBeUndefined();
    expect(saver.pendingText('n1')).toBeNull();
    await saver.flushAll();
    expect(server.requests('PATCH', '/api/notes/n1')).toEqual([]);
    expect(server.requests('POST', '/api/notes')).toEqual([]);
    expect(Object.keys(localStorage).filter((k) => k.startsWith('kb.draft.n1'))).toEqual([]);
  });

  it('deleting forever does nothing when declined, and says why when it fails', async () => {
    seed('n1', { deleted_at: NOW });
    const declined = store.deleteNoteForever('n1');
    await answer(false);
    await declined;
    expect(server.requests('DELETE', '/api/notes/n1')).toEqual([]);
    server.on('DELETE', '/api/notes/n1', () => Promise.reject(new TypeError('Failed to fetch')));
    const failing = store.deleteNoteForever('n1');
    await answer(true);
    await failing;
    expect(store.useApp.getState().notes.n1).toBeDefined();
    expect(toasts().map((t) => t.message)).toContain('Can’t reach the server. Check your connection.');
  });

  it.each([
    ['one note', () => store.deleteNoteForever('n1')],
    ['several', () => store.deleteNotesForever(['n1', 'n2'])],
  ])('deleting %s forever keeps a note another device has restored, and shows it again', async (_, run) => {
    seed('n1', { deleted_at: NOW });
    seed('n2', { deleted_at: NOW });
    server.rows.get('n1')!.deleted_at = null; // restored on the phone; this list hasn't heard
    const done = run();
    await answer(true);
    await done;
    await settle();
    expect(server.rows.has('n1')).toBe(true);
    expect(toasts().map((t) => t.message).join()).toContain('Not in the trash.');
    expect(store.useApp.getState().notes.n1?.deleted_at).toBeNull();
  });

  it('offline, a note list from the service worker’s copy loses no note known here and takes none back a version', async () => {
    seed('a1', { version: 3, title: 'Newer here' });
    seed('b1', { version: 1 });
    await store.loadAll(true);
    seed('made1', { title: 'Made this session' });
    store.useApp.setState({ folders: [folder('fold1', null, 'Made today')] });
    const lastSync = store.useApp.getState().lastSync;
    // The copy kept from when the list was last fetched: a1 two versions back, no made1, no fold1.
    const stale = { ...plainRow('a1', { version: 1, title: 'Old' }) } as Record<string, unknown>;
    delete stale.content;
    server.on('GET', '/api/bootstrap', () =>
      json(200, { me: {}, notes: [stale, { ...plainRow('b1'), content: undefined }], folders: [] }, { 'x-kb-offline': '1' }),
    );
    await store.loadAll(true);
    const s = store.useApp.getState();
    expect(s.notes.a1).toMatchObject({ version: 3, title: 'Newer here' });
    expect(s.notes.made1).toBeDefined();
    expect(s.folders.map((f) => f.id)).toEqual(['fold1']);
    expect(s.offlineList).toBe(true);
    // The server wasn't heard from.
    expect(s.lastSync).toBe(lastSync);

    // Back online: the server's list is the list again.
    server.on('GET', '/api/bootstrap', () => json(200, { me: {}, notes: [{ ...plainRow('b1'), content: undefined }], folders: [] }));
    await store.loadAll(true);
    expect(Object.keys(store.useApp.getState().notes)).toEqual(['b1']);
    expect(store.useApp.getState().offlineList).toBe(false);
  });

  it('deleting forever offers to remove the files only those notes used, when they had any', async () => {
    seed('plain1', { deleted_at: NOW, info: {} });
    seed('pics1', { deleted_at: NOW, info: { im: 2, th: '/api/files/abcdef12/a.png' } });
    server.on('DELETE', /^\/api\/notes\//, () => json(200, { ok: true }));
    const plain = store.deleteNoteForever('plain1');
    await answer(true);
    await plain;
    expect(toasts().at(-1)).toMatchObject({ message: 'Note deleted forever' });
    expect(toasts().at(-1)!.action).toBeUndefined();

    const pics = store.deleteNoteForever('pics1');
    await answer(true);
    await pics;
    const offer = toasts().at(-1)!;
    expect(offer.message).toBe('Note deleted forever');
    expect(offer.action?.label).toBe('Remove unused files');
    // Chosen: the same check and question as Settings → Data.
    server.on('GET', '/api/export/notes', () => json(200, { notes: [], next: null }));
    server.on('GET', '/api/versions/export', () => json(200, { versions: [], next: null }));
    server.on('POST', '/api/files/cleanup', (req) =>
      json(200, { dryRun: req.body.dryRun, files: [{ id: 'abcdef12', name: 'a.png', size: 2048 }], drawings: [], bytes: 2048 }),
    );
    offer.action!.run();
    const question = await answer(true);
    expect(question.title).toBe('Delete 1 unused file?');
    await vi.waitFor(() => expect(toasts().map((t) => t.message)).toContain('Freed 2.0 KB'));
    expect(server.requests('POST', '/api/files/cleanup').map((r) => r.body.confirm)).toEqual([undefined, { files: ['abcdef12'], drawings: [] }]);
  });

  it('restoring says so, or why it couldn’t', async () => {
    seed('n1', { deleted_at: NOW });
    await store.restoreNote('n1');
    expect(toasts().map((t) => t.message)).toContain('Note restored');
    server.on('POST', '/api/notes/n2/restore', () => json(404, { error: 'not_found', message: 'Note not found.' }));
    await store.restoreNote('n2');
    expect(toasts().map((t) => t.message)).toContain('Note not found.');
  });
});

describe('folders', () => {
  beforeEach(() => {
    server.on('POST', '/api/folders', (req) => json(201, folder(req.body.id ?? 'newf1', req.body.parent_id ?? null, req.body.name)));
    server.on('PATCH', /^\/api\/folders\//, (req) => {
      const id = req.path.split('/').pop()!;
      const f = store.useApp.getState().folders.find((x) => x.id === id)!;
      return json(200, { ...f, ...req.body });
    });
    server.on('DELETE', /^\/api\/folders\//, () => json(200, { ok: true, trashed: 2 }));
  });

  it('a new one is named first; a blank name makes none', async () => {
    const none = store.createFolder();
    await answer('   ');
    expect(await none).toBeNull();
    const made = store.createFolder('parent1');
    const d = await answer('  Receipts ');
    expect(d).toMatchObject({ title: 'New subfolder' });
    expect(await made).toMatchObject({ name: 'Receipts', parent_id: 'parent1' });
    expect(store.useApp.getState().folders.map((f) => f.name)).toEqual(['Receipts']);
  });

  it('renaming to the same name or nothing sends nothing; a new name is saved', async () => {
    store.useApp.setState({ folders: [folder('f1', null, 'Work')] });
    const f1 = store.useApp.getState().folders[0];
    const same = store.renameFolder(f1);
    await answer('Work');
    await same;
    expect(server.requests('PATCH', '/api/folders/f1')).toEqual([]);
    const renamed = store.renameFolder(f1);
    await answer('Projects');
    await renamed;
    expect(store.useApp.getState().folders[0].name).toBe('Projects');
    await store.moveFolder(store.useApp.getState().folders[0], 'p9');
    expect(store.useApp.getState().folders[0].parent_id).toBe('p9');
  });

  it('a folder to make or move one into that was deleted elsewhere: says so and refreshes, so it leaves the sidebar', async () => {
    const missing = () => json(409, { error: 'folder_missing', message: 'That folder no longer exists. It may have been deleted on another device.' });
    server.on('POST', '/api/folders', missing);
    server.on('PATCH', /^\/api\/folders\//, missing);
    store.useApp.setState({ folders: [folder('f1', null, 'Work'), folder('gone', null, 'Old')] });
    const made = store.createFolder('gone');
    await answer('Receipts');
    expect(await made).toBeNull();
    await store.moveFolder(store.useApp.getState().folders[0], 'gone');
    await settle();
    expect(store.useApp.getState().toasts.map((t) => t.message)).toContain('That folder no longer exists. It may have been deleted on another device.');
    expect(server.requests('GET', '/api/bootstrap').length).toBeGreaterThanOrEqual(1);
  });

  it('deleting one counts the notes in it and its subfolders, leaves it if open, and refreshes', async () => {
    store.useApp.setState({ folders: [folder('top'), folder('sub', 'top'), folder('other')] });
    seed('a', { folder_id: 'top' });
    seed('b', { folder_id: 'sub' });
    seed('c', { folder_id: 'sub', deleted_at: NOW });
    seed('d', { folder_id: 'other' });
    store.setFilter({ kind: 'folder', id: 'sub' });
    const deleting = store.deleteFolder(store.useApp.getState().folders[0]);
    const d = await answer(true);
    await deleting;
    expect(d.message).toBe('2 notes move to the trash, along with any subfolders.');
    expect(store.useApp.getState().filter).toEqual({ kind: 'all' });
    expect(server.requests('GET', '/api/bootstrap')).toHaveLength(1);
  });

  it('deleting an empty one says it’s empty, and nothing happens when declined', async () => {
    store.useApp.setState({ folders: [folder('empty1')] });
    const deleting = store.deleteFolder(store.useApp.getState().folders[0]);
    const d = await answer(false);
    await deleting;
    expect(d.message).toBe('The folder is empty. Any subfolders are removed too.');
    expect(server.requests('DELETE', '/api/folders/empty1')).toEqual([]);
  });

  it('a folder’s path stops on a loop rather than going round it forever', () => {
    const loop = [folder('a', 'b'), folder('b', 'a')];
    expect(store.folderPath(loop, 'a').length).toBeLessThanOrEqual(51);
    expect(store.folderPath([folder('x'), folder('y', 'x'), folder('z', 'y')], 'z').map((f) => f.id)).toEqual(['x', 'y', 'z']);
    expect(store.folderPath([], null)).toEqual([]);
  });
});

describe('getting around', () => {
  it('opens a note at a heading, with the address kept encoded', () => {
    store.openNote('n1', { hash: '#h-%C3%A9t%C3%A9' });
    expect(location.pathname).toBe('/note/n1');
    expect(store.useApp.getState()).toMatchObject({ noteId: 'n1', anchor: 'h-été' });
    // Opening the same place again adds no history entry.
    const length = history.length;
    store.openNote('n1', { hash: '#h-été' });
    expect(history.length).toBe(length);
  });

  it('Back leaves the app’s own pages, or goes home when there’s nothing to go back to', () => {
    history.replaceState(null, '', '/note/x1');
    store.goBack();
    expect(location.pathname).toBe('/');
    expect(store.useApp.getState().noteId).toBeNull();
  });

  it('Tasks and Home are pages of their own', () => {
    store.openTasks();
    expect(location.pathname).toBe('/tasks');
    expect(store.useApp.getState()).toMatchObject({ screen: 'tasks', noteId: null });
    store.goHome();
    expect(location.pathname).toBe('/');
    expect(store.useApp.getState()).toMatchObject({ screen: 'home', mobileTab: 'home' });
  });

  it('a view chosen for a new note is used only right away', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    store.preferredMode.set('n1', 'read');
    expect(store.preferredMode.get('n1')).toBe('read');
    vi.setSystemTime(NOW + 5000);
    expect(store.preferredMode.get('n1')).toBeUndefined();
    expect(store.preferredMode.get('never')).toBeUndefined();
  });
});
