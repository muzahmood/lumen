// @vitest-environment jsdom
/**
 * The note view (src/components/NoteView.tsx) with the app's real store, autosave and API client,
 * against a stand-in server: loading, the title, folder path and chips, Edit / Read, word
 * counts, saving (Ctrl/⌘ S and the save indicator), a conflict with another device and its four ways
 * out, a note in the trash, the ⋯ menu, links, and the clean-up of a new note
 * left empty. What's checked is what README's "What's in it" promises.
 */
import {
  advance,
  allByName,
  elapse,
  byName,
  clipboard,
  click,
  dialog,
  fakeServer,
  FAKE_TIMERS,
  metaOf,
  mount,
  phone,
  press,
  queryByName,
  resetMedia,
  settle,
  text,
  typeInto,
  unmountAll,
  useServer,
  type FakeServer,
  type ServerNote,
  sealedNote,
  settleUntil,
} from './ui-note-helpers';
import { act } from 'react';
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { undo } from '@codemirror/commands';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('mermaid', () => ({ default: { initialize: () => {}, render: async (id: string) => ({ svg: `<svg id="${id}"></svg>` }) } }));
const exported = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../src/lib/exportNote', () => ({ exportNote: exported }));

import { NoteView } from '../../src/components/NoteView';
import { DialogHost, Toasts } from '../../src/components/ui';
import { api, setCodec } from '../../src/lib/api';
import { decryptText, encryptText, newMasterKey } from '../../src/lib/crypto';
import { createCodec } from '../../src/lib/e2ee';
import { flushAll, forget, statusOf } from '../../src/lib/saver';
import { useSettings } from '../../src/lib/settings';
import { createNote, leftIn, noteCache, openNote as goToNote, upsertMeta, useApp } from '../../src/lib/store';
import type { Folder } from '../../src/lib/types';

const NOW = 1_763_400_000_000;
const MINUTE = 60_000;

let server: FakeServer;
let seq = 0;
const used: string[] = [];
const nextId = (prefix = 'note') => {
  const id = `${prefix}${++seq}x`;
  used.push(id);
  return id;
};

/** A note on the server, in the note list, open in a NoteView (with the dialogs and toasts beside it); `read`: as if left in Read. */
async function openNote(init: Partial<ServerNote> = {}, opts: { cached?: boolean; read?: boolean; others?: Array<Partial<ServerNote> & { id: string }> } = {}) {
  const id = init.id ?? nextId();
  if (!used.includes(id)) used.push(id);
  const row = server.add({ title: 'Plans', content: 'Some words here', version: 2, created_at: NOW - 60 * MINUTE, updated_at: NOW - 5 * MINUTE, ...init, id });
  for (const o of opts.others ?? []) {
    used.push(o.id);
    upsertMeta(metaOf(server.add({ created_at: NOW - 60 * MINUTE, updated_at: NOW - 30 * MINUTE, ...o })));
  }
  upsertMeta(metaOf(row));
  if (opts.cached) noteCache.set(id, { ...row });
  if (opts.read) leftIn.set(id, 'read');
  useApp.setState({ noteId: id });
  const view = await mount(
    <>
      <NoteView noteId={id} />
      <DialogHost />
      <Toasts />
    </>,
  );
  await settle();
  return { id, row, ...view };
}

const pane = () => document.querySelector<HTMLElement>('section.note-pane')!;
const titleBox = () => byName<HTMLTextAreaElement>('Note title', 'textarea');
const editorView = () => {
  const dom = document.querySelector<HTMLElement>('.cm-editor');
  return dom ? EditorView.findFromDOM(dom) : null;
};
const editorText = () => editorView()?.state.doc.toString() ?? null;
async function typeInEditor(insert: string, at?: number) {
  const view = editorView()!;
  await act(async () => view.dispatch({ changes: { from: at ?? view.state.doc.length, insert } }));
}
const mode = () => document.querySelector('[role="radiogroup"][aria-label="View"] [aria-checked="true"]')?.getAttribute('data-value') ?? null;
const meta = () => pane().querySelector('.props-meta')?.textContent ?? '';
const toastMessages = () => useApp.getState().toasts.map((t) => t.message);
const patches = (id?: string) => server.requests('PATCH', id ? `/api/notes/${id}` : undefined).map((r) => r.body!);
const saveState = () => pane().querySelector<HTMLElement>('.save-state')!;

async function openMenu(label: string) {
  await click(byName(label, 'button[aria-haspopup="menu"]'));
  await advance(20);
  return document.querySelector<HTMLElement>('[role="menu"]')!;
}

/** A change saved on another device, which this device learns of when it next saves. */
function changedElsewhere(id: string, content: string, title?: string) {
  server.savedElsewhere(id, { content, ...(title ? { title } : {}) });
  // Saved there two minutes before this device tries to save.
  server.notes.get(id)!.updated_at = Date.now() - 2 * MINUTE;
}

beforeEach(() => {
  vi.useFakeTimers({ ...FAKE_TIMERS, now: NOW });
  server = fakeServer();
  useServer(server);
  localStorage.clear();
  sessionStorage.clear();
  clipboard.written = [];
  clipboard.fail = false;
  resetMedia();
  useApp.setState({
    status: 'ready',
    notes: {},
    folders: [],
    noteId: null,
    toasts: [],
    dialog: null,
    historyFor: null,
    drawing: null,
    anchor: null,
    lightbox: null,
    filter: { kind: 'all' },
    me: { email: 'owner@example.com', verified: true, via: 'access', storage: 'kv', maxUploadBytes: 25 * 1024 * 1024 },
  });
  useSettings.setState({
    livePreview: true,
    sidebarCollapsed: false,
    spellcheck: false,
  });
});

afterEach(async () => {
  useApp.setState({ noteId: null, dialog: null });
  await unmountAll();
  // Let the clean-up of empty notes and any saves started by unmounting finish against this server.
  await advance(2000);
  for (const id of used.splice(0)) {
    forget(id);
    noteCache.delete(id);
  }
  // A retry the autosave left armed fires now, finding nothing to send, so the next test starts clean.
  await advance(25_000);
  setCodec(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------------------ */

describe('opening a note', () => {
  it('shows a placeholder while the note loads, then its title and text', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    server.intercept = async (req) => {
      if (req.method === 'GET' && /^\/api\/notes\/[^/]+$/.test(req.path)) await gate;
      return undefined;
    };
    const id = nextId();
    server.add({ id, title: 'Plans', content: 'Hello there', version: 2 });
    upsertMeta(metaOf(server.notes.get(id)!));
    useApp.setState({ noteId: id });
    await mount(<NoteView noteId={id} />);
    expect(pane().querySelector('.skeleton')).not.toBeNull();
    expect(document.querySelector('textarea')).toBeNull();
    release();
    await settle();
    expect(titleBox().value).toBe('Plans');
    expect(editorText()).toBe('Hello there');
    expect(pane().getAttribute('aria-label')).toBe('Plans');
  });

  it('opens at once from this device’s copy, without waiting for the server', async () => {
    server.offline = true;
    const { id } = await openNote({ content: 'Kept here' }, { cached: true });
    expect(editorText()).toBe('Kept here');
    expect(pane().querySelector('.note-message')).toBeNull();
    expect(id).toBeTruthy();
  });

  it('opens at once on the copy kept from an earlier visit, then takes the server’s newer version', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    server.intercept = async (req) => {
      if (req.method === 'GET' && /^\/api\/notes\/[^/]+$/.test(req.path)) await gate;
      return undefined;
    };
    const id = nextId();
    // The service worker's copy from when the note was last read: the version the list shows.
    vi.stubGlobal('caches', {
      match: async (url: string) =>
        new URL(url).pathname === `/api/notes/${id}`
          ? new Response(JSON.stringify(await sealedNote(id, { title: 'Plans', content: 'Kept words', version: 2 })), { headers: { 'content-type': 'application/json' } })
          : undefined,
    });
    await openNote({ id, title: 'Plans', content: 'Kept words', version: 2 });
    expect(editorText()).toBe('Kept words');
    expect(pane().querySelector('.skeleton')).toBeNull();
    // Saved on another device meanwhile: the server's answer, when it comes, is newer and replaces it.
    server.savedElsewhere(id, { content: 'Newer words' });
    release();
    await settle();
    expect(editorText()).toBe('Newer words');
    expect(server.requests('GET', `/api/notes/${id}`)).toHaveLength(1);
  });

  it('keeps an older copy from an earlier visit out of sight, waiting for the server instead', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    server.intercept = async (req) => {
      if (req.method === 'GET' && /^\/api\/notes\/[^/]+$/.test(req.path)) await gate;
      return undefined;
    };
    const id = nextId();
    vi.stubGlobal('caches', {
      match: async () => new Response(JSON.stringify({ id, title: 'Plans', content: 'Two versions ago', version: 1 }), { headers: { 'content-type': 'application/json' } }),
    });
    await openNote({ id, title: 'Plans', content: 'Current words', version: 3 });
    expect(pane().querySelector('.skeleton')).not.toBeNull();
    release();
    await settle();
    expect(editorText()).toBe('Current words');
  });

  it('says a note isn’t here when it isn’t, with a way on rather than trying again', async () => {
    server.intercept = async (req) =>
      req.method === 'GET' && /^\/api\/notes\/[^/]+$/.test(req.path)
        ? new Response(JSON.stringify({ error: 'not_found', message: 'Note not found.' }), { status: 404, headers: { 'content-type': 'application/json' } })
        : undefined;
    await openNote({ content: 'gone' });
    expect(pane().querySelector('.note-message')?.textContent).toContain('This note isn’t here.');
    expect(allByName('Reload', 'button')).toHaveLength(0);
    await click(byName('Search', '.note-message button'));
    expect(useApp.getState().paletteOpen).toBe(true);
    useApp.setState({ paletteOpen: false });
  });

  it('says why a note can’t be opened, with a way to reload', async () => {
    server.offline = true;
    await openNote({ content: 'unreachable' });
    expect(pane().querySelector('.note-message')?.textContent).toContain('Can’t reach the server');
    expect(byName('Reload')).toBeTruthy();
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('opens a note in Edit', async () => {
    await openNote({ content: 'Has text' });
    expect(mode()).toBe('edit');
  });

  it('shows text another device saved since, once nothing is waiting to be saved here', async () => {
    const { id } = await openNote({ content: 'first' });
    server.savedElsewhere(id, { content: 'second' });
    await act(async () => upsertMeta(metaOf(server.notes.get(id)!)));
    await settle();
    expect(editorText()).toBe('second');
    expect(patches()).toEqual([]);
  });

  it('keeps what’s typed here when another device’s save arrives meanwhile', async () => {
    const { id } = await openNote({ content: 'first' });
    await typeInEditor(' typed');
    server.savedElsewhere(id, { content: 'second' });
    await act(async () => upsertMeta(metaOf(server.notes.get(id)!)));
    await settle();
    expect(editorText()).toBe('first typed');
  });
});

describe('the title', () => {
  it('is a labelled box whose changes show in the note list after a moment’s pause, and are saved after a pause', async () => {
    const { id } = await openNote({ title: 'Plans' });
    await typeInto(titleBox(), 'Better plans');
    // Not with every keystroke (each redraws the whole list): after a pause in typing.
    await advance(300);
    expect(useApp.getState().notes[id].title).toBe('Better plans');
    expect(patches()).toEqual([]);
    await advance(700);
    expect(patches(id)).toEqual([expect.objectContaining({ title: 'Better plans', baseVersion: 2 })]);
    expect(server.notes.get(id)!.title).toBe('Better plans');
  });

  it('shows in the note list at once when the title is left', async () => {
    const { id } = await openNote({ title: 'Plans' });
    await typeInto(titleBox(), 'Left at once');
    await act(async () => titleBox().blur());
    expect(useApp.getState().notes[id].title).toBe('Left at once');
  });

  it('keeps a title on one line', async () => {
    const { id } = await openNote({ title: 'Plans' });
    await typeInto(titleBox(), 'Two\nlines');
    expect(titleBox().value).toBe('Two lines');
    await advance(1000);
    expect(server.notes.get(id)!.title).toBe('Two lines');
  });

  it('moves to the text on Enter, switching to editing from reading', async () => {
    await openNote({ content: 'Body' }, { read: true });
    expect(mode()).toBe('read');
    await press('Enter', {}, titleBox());
    await advance(20);
    expect(mode()).toBe('edit');
    expect(editorView()?.hasFocus).toBe(true);
    expect(titleBox().value).toBe('Plans');
  });
});

describe('where the note is', () => {
  const folders: Folder[] = [
    { id: 'f1', parent_id: null, name: 'Work', sort: 0, created_at: 0, updated_at: 0 },
    { id: 'f2', parent_id: 'f1', name: 'Clients', sort: 0, created_at: 0, updated_at: 0 },
    { id: 'f3', parent_id: 'f2', name: 'Acme', sort: 0, created_at: 0, updated_at: 0 },
    { id: 'f4', parent_id: 'f3', name: 'Q4', sort: 0, created_at: 0, updated_at: 0 },
    { id: 'f5', parent_id: null, name: 'Home', sort: 0, created_at: 0, updated_at: 0 },
  ];

  it('shows Notes above a note in no folder, which lists every note', async () => {
    useApp.setState({ filter: { kind: 'folder', id: 'f5' } });
    await openNote();
    const crumbs = byName('Location', 'nav');
    expect(text(crumbs)).toContain('Notes');
    await click(byName('Notes', 'button', crumbs));
    expect(useApp.getState().filter).toEqual({ kind: 'all' });
  });

  it('shows the whole folder path, each folder opening its list; a deep one keeps the first and last two', async () => {
    useApp.setState({ folders });
    await openNote({ folder_id: 'f2' });
    let crumbs = byName('Location', 'nav');
    expect(Array.from(crumbs.querySelectorAll('button.crumb')).map((b) => b.textContent)).toEqual(['Work', 'Clients']);
    await click(byName('Work', 'button', crumbs));
    expect(useApp.getState().filter).toEqual({ kind: 'folder', id: 'f1' });
    await unmountAll();
    await openNote({ folder_id: 'f4' });
    crumbs = byName('Location', 'nav');
    expect(Array.from(crumbs.querySelectorAll('button.crumb')).map((b) => b.textContent)).toEqual(['Work', 'Acme', 'Q4']);
    expect(crumbs.querySelector('.crumb-gap')?.getAttribute('data-tip')).toBe('Clients');
  });

  it('moves the note to another folder from its folder chip, with the current one ticked', async () => {
    useApp.setState({ folders });
    const { id } = await openNote({ folder_id: 'f5' });
    const menu = await openMenu('Home, change folder');
    expect(menu.getAttribute('aria-label')).toBe('Home, change folder');
    expect(text(menu)).toContain('Move to');
    expect(byName('Home', '[role^="menuitem"]', menu).className).toContain('is-checked');
    await click(byName('Acme', '[role^="menuitem"]', menu));
    await settle();
    expect(patches(id)).toEqual([{ folder_id: 'f3' }]);
    expect(useApp.getState().notes[id].folder_id).toBe('f3');
    expect(byName('Acme, change folder', 'button')).toBeTruthy();
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('puts the note back where it was, and says why, when the move doesn’t save', async () => {
    useApp.setState({ folders });
    const { id } = await openNote({ folder_id: 'f5' });
    server.offline = true;
    const menu = await openMenu('Home, change folder');
    await click(byName('Work', '[role^="menuitem"]', menu));
    await settle();
    expect(useApp.getState().notes[id].folder_id).toBe('f5');
    expect(toastMessages()).toEqual([expect.stringContaining('reach the server')]);
  });
});

describe('tags', () => {
  it('saves a tag added under the title', async () => {
    const { id } = await openNote({ tags: ['work'] });
    await typeInto(byName('Add tag', 'input'), 'ideas');
    await press('Enter', {}, byName('Add tag', 'input'));
    await settle();
    expect(patches(id)).toEqual([{ tags: ['work', 'ideas'] }]);
    expect(server.notes.get(id)!.tags).toEqual(['work', 'ideas']);
  });

  it('open their list from the note', async () => {
    const { id } = await openNote({ tags: ['work'] });
    await click(byName('work: show notes with this tag', 'button'));
    expect(useApp.getState()).toMatchObject({ noteId: id, filter: { kind: 'tag', tag: 'work' } });
    useApp.setState({ filter: { kind: 'all' } });
  });

  it('can’t be changed when this device couldn’t decrypt them', async () => {
    const id = nextId();
    server.add({ id, title: 'Sealed', content: 'x', version: 2 });
    upsertMeta({ ...metaOf(server.notes.get(id)!), tags: [], tagsUnreadable: true });
    server.intercept = (req) =>
      req.method === 'GET' && req.path === `/api/notes/${id}`
        ? new Response(JSON.stringify({ ...server.notes.get(id), tagsUnreadable: true }), { headers: { 'content-type': 'application/json' } })
        : undefined;
    useApp.setState({ noteId: id });
    await mount(<NoteView noteId={id} />);
    await settle();
    expect(queryByName('Add tag', 'input')).toBeNull();
  });
});

describe('Edit and Read', () => {
  it('switches with the View buttons', async () => {
    await openNote({ content: '# One\n\nText' });
    const group = byName('View', '[role="radiogroup"]');
    expect(allByName(/./, '[role="radio"]', group).map((b) => b.getAttribute('data-value'))).toEqual(['edit', 'read']);
    await click(byName('Read', '[role="radio"]', group));
    expect(mode()).toBe('read');
    expect(pane().querySelector('.kb-prose, .preview')).not.toBeNull();
    expect(editorView()).toBeNull();
    await click(byName('Edit', '[role="radio"]', group));
    expect(mode()).toBe('edit');
    expect(editorView()).not.toBeNull();
  });

  it('switches between reading and editing with Ctrl/⌘ E, wherever the focus is', async () => {
    await openNote({ content: 'Text' });
    expect(mode()).toBe('edit');
    const ctrl = await press('e', { ctrl: true }, document.body);
    expect(ctrl.defaultPrevented).toBe(true);
    expect(mode()).toBe('read');
    await press('e', { ctrl: true }, titleBox());
    expect(mode()).toBe('edit');
    await press('E', { ctrl: true }, editorView()!.contentDOM);
    expect(mode()).toBe('read');
  });

  it('keeps the undo history and the cursor through Read and back', async () => {
    await openNote({ content: 'Text' });
    await typeInEditor(' more');
    await act(async () => editorView()!.dispatch({ selection: { anchor: 2 } }));
    await press('e', { ctrl: true }, document.body);
    expect(mode()).toBe('read');
    await press('e', { ctrl: true }, document.body);
    expect(mode()).toBe('edit');
    expect(editorView()!.state.selection.main.head).toBe(2);
    await act(async () => void undo(editorView()!));
    expect(editorText()).toBe('Text');
  });

  it('leaves AltGr E to type (€ on many keyboards), and finds E by its place on non-Latin layouts', async () => {
    await openNote({ content: 'Text' });
    // Windows reports AltGr as Ctrl Alt.
    const altGr = await press('€', { ctrl: true, alt: true }, editorView()!.contentDOM);
    expect(altGr.defaultPrevented).toBe(false);
    expect(mode()).toBe('edit');
    // A Greek layout: the E key types ε.
    const greek = new KeyboardEvent('keydown', { key: 'ε', code: 'KeyE', ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => void document.body.dispatchEvent(greek));
    expect(greek.defaultPrevented).toBe(true);
    expect(mode()).toBe('read');
  });

  it('never lets Ctrl/⌘ S fall through to the browser’s “Save page”, even with something open over the note', async () => {
    await openNote({ content: 'Text' });
    useApp.setState({ drawing: { drawingId: null, noteId: null, resolve: () => undefined } });
    expect((await press('s', { ctrl: true }, document.body)).defaultPrevented).toBe(true);
    useApp.setState({ drawing: null });
  });

  it('leaves Ctrl/⌘ E alone while the drawing editor is open, and Ctrl/⌘ Shift E always', async () => {
    await openNote({ content: 'Text' });
    useApp.setState({ drawing: { drawingId: null, noteId: null, resolve: () => undefined } });
    await press('e', { ctrl: true }, document.body);
    expect(mode()).toBe('edit');
    useApp.setState({ drawing: null });
    await press('E', { ctrl: true, shift: true }, document.body);
    expect(mode()).toBe('edit');
  });

  it('leaves Ctrl/⌘ E to the switcher (Ctrl/⌘ K) while it’s open over the note', async () => {
    await openNote({ content: 'Text' });
    useApp.setState({ paletteOpen: true });
    await press('e', { ctrl: true }, document.body);
    expect(mode()).toBe('edit');
    useApp.setState({ paletteOpen: false });
  });

  it('on a phone, offers one Edit or Read button', async () => {
    await phone();
    await openNote({ content: 'Text' });
    expect(queryByName('View', '[role="radiogroup"]')).toBeNull();
    await click(byName('Read'));
    expect(editorView()).toBeNull();
    await click(byName('Edit'));
    expect(editorView()).not.toBeNull();
    expect(byName('Back')).toBeTruthy();
  });

  it('ticks a task from reading view, and saves it', async () => {
    const { id } = await openNote({ content: '- [ ] call Sam\n- [ ] buy milk' }, { read: true });
    const boxes = pane().querySelectorAll<HTMLInputElement>('input.kb-task-box');
    await click(boxes[1]);
    await advance(1000);
    expect(server.notes.get(id)!.content).toBe('- [ ] call Sam\n- [x] buy milk');
  });

  it('ticks a repeating task from reading view: dated, and back above it for its next day', async () => {
    const { id } = await openNote({ content: '- [ ] stretch 🔁 every day 📅 2025-11-17' }, { read: true });
    await click(pane().querySelector<HTMLInputElement>('input.kb-task-box')!);
    await advance(1000);
    expect(server.notes.get(id)!.content).toBe('- [ ] stretch 🔁 every day 📅 2025-11-18\n- [x] stretch 🔁 every day 📅 2025-11-17 ✅ 2025-11-17');
  });

  it('offers to start writing in an empty note shown for reading', async () => {
    await openNote({ content: '' });
    await click(byName('Read', '[role="radio"]'));
    const start = byName('This note is empty. Click to start writing.');
    await click(start);
    expect(mode()).toBe('edit');
  });
});

describe('word count', () => {
  it('counts the note’s words with a reading time, and the words selected', async () => {
    await openNote({ content: 'One two three four five' });
    expect(meta()).toContain('5 words, 1 min read');
    await act(async () => editorView()!.dispatch({ selection: EditorSelection.range(4, 13) }));
    expect(meta()).toContain('2 of 5 words selected');
    await act(async () => editorView()!.dispatch({ selection: EditorSelection.cursor(0) }));
    expect(meta()).toContain('5 words, 1 min read');
  });

  it('says one word, not one words', async () => {
    await openNote({ content: 'Hello' });
    expect(meta()).toContain('1 word, 1 min read');
  });

  it('follows the text as it’s typed', async () => {
    await openNote({ content: 'One' });
    await typeInEditor(' two');
    await advance(50);
    expect(meta()).toContain('2 words');
  });
});

describe('saving', () => {
  it('saves typing after a pause, showing Saving until it’s done', async () => {
    const { id } = await openNote({ content: 'Start' });
    await typeInEditor(' more');
    expect(saveState().textContent).toContain('Saving');
    await advance(1000);
    expect(server.notes.get(id)!.content).toBe('Start more');
    expect(saveState().className).toContain('is-saved');
    expect(saveState().textContent).toContain('All changes saved');
    // Not read out on every save, which would talk over the writing: only when something's wrong.
    expect(saveState().querySelector('[role="status"]')!.textContent).toBe('');
  });

  it('reads out a save that needs attention, such as being offline', async () => {
    const { id } = await openNote({ content: 'Start' });
    server.offline = true;
    await typeInEditor(' more');
    await advance(10_000);
    expect(statusOf(id)).toBe('offline');
    expect(saveState().querySelector('[role="status"]')!.textContent).toContain('Saved on this device');
  });

  it('saves at once on Ctrl/⌘ S and says so', async () => {
    const { id } = await openNote({ content: 'Start' });
    await typeInEditor('!');
    const e = await press('s', { ctrl: true }, editorView()!.contentDOM);
    expect(e.defaultPrevented).toBe(true);
    await settle();
    expect(server.notes.get(id)!.content).toBe('Start!');
    expect(toastMessages()).toEqual(['All changes saved']);
  });

  it('says the changes are kept on this device when Ctrl/⌘ S finds no connection', async () => {
    const { id } = await openNote({ content: 'Start' });
    await typeInEditor('!');
    server.offline = true;
    await press('s', { ctrl: true }, document.body);
    await settle();
    expect(statusOf(id)).toBe('offline');
    expect(toastMessages()).toEqual(['You’re offline. Your changes are kept on this device and sync when you reconnect.']);
    expect(saveState().textContent).toContain('Offline');
    expect(saveState().textContent).toContain('Saved on this device. Syncs when you reconnect.');
    expect(localStorage.getItem(Object.keys(localStorage).find((k) => k.startsWith(`kb.draft.${id}`)) ?? '')).toContain('Start!');
  });

  it('says why when Ctrl/⌘ S is refused, and that the text is kept', async () => {
    const { id } = await openNote({ content: 'Start' });
    await typeInEditor('!');
    server.intercept = (req) =>
      req.method === 'PATCH'
        ? new Response(JSON.stringify({ error: 'too_large', message: 'This note is too large to save.' }), { status: 413, headers: { 'content-type': 'application/json' } })
        : undefined;
    await press('s', { ctrl: true }, document.body);
    await settle();
    expect(statusOf(id)).toBe('failed');
    expect(toastMessages()).toEqual(['This note is too large to save.']);
    expect(saveState().textContent).toContain('Not saved');
    expect(saveState().textContent).toContain('Your text is kept on this device');
  });

  it('sends what’s left when the note is closed', async () => {
    const { id } = await openNote({ content: 'Start' });
    await typeInEditor(' end');
    await unmountAll();
    await settle();
    expect(server.notes.get(id)!.content).toBe('Start end');
  });
});

describe('a conflict with another device', () => {
  async function conflicted(opts: { unreadable?: boolean } = {}) {
    const note = await openNote({ title: 'Plans', content: 'base text', tags: ['work'], folder_id: null });
    await typeInEditor(' mine');
    changedElsewhere(note.id, 'their text');
    if (opts.unreadable) {
      server.intercept = (req) =>
        req.method === 'PATCH' && !req.body?.force
          ? new Response(JSON.stringify({ error: 'conflict', message: 'Changed on another device.' }), { status: 409, headers: { 'content-type': 'application/json' } })
          : undefined;
    }
    await advance(1000);
    await advance(100);
    return note;
  }

  it('asks nothing: the later edit, made here, stays and is saved over theirs, which goes into the note’s history', async () => {
    const { id } = await conflicted();
    expect(pane().querySelector('[role="alert"]')).toBeNull();
    expect(statusOf(id)).toBe('saved');
    expect(editorText()).toBe('base text mine');
    expect(patches(id).at(-1)).toMatchObject({ content: 'base text mine', force: true });
    expect(server.notes.get(id)!.content).toBe('base text mine');
    expect(server.versions.some((v) => v.note_id === id && v.content === 'their text')).toBe(true);
    expect(toastMessages()).toEqual(['“Plans” had another version saved meanwhile. Your edits here are kept, and the other version is in its version history.']);
    expect(useApp.getState().toasts.at(-1)!.action?.label).toBe('Version history');
  });

  it('when the other version can’t be read here, saves this device’s over it the same way', async () => {
    const { id } = await conflicted({ unreadable: true });
    expect(statusOf(id)).toBe('saved');
    expect(editorText()).toBe('base text mine');
    expect(server.notes.get(id)!.content).toBe('base text mine');
    expect(server.versions.some((v) => v.note_id === id && v.content === 'their text')).toBe(true);
  });

  it('takes out an “Uploading…” placeholder left by a page that closed mid-upload, naming the file', async () => {
    const hourAgo = (Date.now() - 2 * 3_600_000).toString(36);
    const now = Date.now().toString(36);
    const note = await openNote({
      title: 'Trip',
      content: `Day one\n![Uploading beach.jpg…](#upload-${hourAgo}-ab12)\n[Uploading ticket.pdf…](#upload-k3j4h5g6)\n![Uploading still.jpg…](#upload-${now}-cd34)\nend`,
    });
    await settle();
    // The two left behind (one by an earlier version of Lumen) go; the one still on its way stays.
    expect(editorText()).toBe(`Day one\n![Uploading still.jpg…](#upload-${now}-cd34)\nend`);
    expect(toastMessages()).toContain('Uploads didn’t finish before Lumen closed, so “beach.jpg”, “ticket.pdf” aren’t in this note. Add them again.');
    await advance(1000);
    expect(server.notes.get(note.id)!.content).toBe(`Day one\n![Uploading still.jpg…](#upload-${now}-cd34)\nend`);
  });
});

describe('a note in the trash', () => {
  const trashedNote = (init: Partial<ServerNote> = {}) =>
    openNote({ deleted_at: NOW - 2 * 24 * 60 * MINUTE, content: '- [ ] task\n\nText', tags: ['old'], ...init });

  it('says it’s in the trash, opens for reading only, and offers Restore', async () => {
    const { id } = await trashedNote();
    expect(text(pane().querySelector('.alert-warn')!)).toContain('This note is in the trash and will be deleted 30 days after it was moved there.');
    expect(editorView()).toBeNull();
    expect(titleBox().readOnly).toBe(true);
    expect(queryByName('View', '[role="radiogroup"]')).toBeNull();
    expect(queryByName('Pin to top')).toBeNull();
    expect(queryByName('Add tag', 'input')).toBeNull();
    await press('e', { ctrl: true }, document.body);
    expect(editorView()).toBeNull();
    await click(byName('Restore', 'button', pane().querySelector('.alert-warn')!));
    await settle();
    expect(server.notes.get(id)!.deleted_at).toBeNull();
    expect(toastMessages()).toContain('Note restored');
  });

  it('can’t be changed by ticking a task', async () => {
    const { id } = await trashedNote();
    const box = pane().querySelector<HTMLInputElement>('input.kb-task-box')!;
    await click(box);
    await advance(1000);
    expect(box.checked).toBe(false);
    expect(patches(id)).toEqual([]);
  });

  it('is deleted forever from the ⋯ menu only after saying yes', async () => {
    const { id } = await trashedNote();
    let menu = await openMenu('More');
    expect(allByName(/./, '[role^="menuitem"]', menu).map((b) => b.textContent)).toEqual(['Restore', 'Delete forever']);
    await click(byName('Delete forever', '[role^="menuitem"]', menu));
    await settle();
    const ask = dialog()!;
    expect(ask.getAttribute('aria-label')).toBe('Delete this note forever?');
    expect(ask.querySelector('.btn-danger')?.textContent).toBe('Delete forever');
    await click(byName('Cancel', 'button', ask));
    await settle();
    expect(server.requests('DELETE')).toEqual([]);
    expect(server.notes.has(id)).toBe(true);
    menu = await openMenu('More');
    await click(byName('Delete forever', '[role^="menuitem"]', menu));
    await settle();
    await click(byName('Delete forever', '.btn-danger'));
    await settle();
    expect(server.notes.has(id)).toBe(false);
    expect(useApp.getState().notes[id]).toBeUndefined();
  });
});

describe('the ⋯ menu', () => {
  it('lists the note’s actions, with Move to trash marked as destructive', async () => {
    await openNote();
    const menu = await openMenu('More');
    expect(allByName(/./, '[role^="menuitem"]', menu).map((b) => b.querySelector('.menu-label')!.textContent)).toEqual([
      'Find in note',
      'Version history',
      'Duplicate',
      'Copy link',
      'Show Markdown syntax',
      'Export as PDF',
      'Export as Markdown',
      'Move to trash',
    ]);
    expect(byName('Move to trash', '[role^="menuitem"]', menu).className).toContain('is-danger');
  });

  it('opens version history and export for this note', async () => {
    const { id } = await openNote();
    await click(byName('Version history', '[role^="menuitem"]', await openMenu('More')));
    expect(useApp.getState().historyFor).toBe(id);
    await click(byName('Export as PDF', '[role^="menuitem"]', await openMenu('More')));
    await click(byName('Export as Markdown', '[role^="menuitem"]', await openMenu('More')));
    await settle();
    expect(exported.mock.calls).toEqual([
      [id, 'pdf'],
      [id, 'md'],
    ]);
  });

  it('copies a link to the note', async () => {
    const { id } = await openNote();
    await click(byName('Copy link', '[role^="menuitem"]', await openMenu('More')));
    await settle();
    expect(clipboard.written).toEqual([`${location.origin}/note/${id}`]);
    expect(toastMessages()).toEqual(['Link copied']);
  });

  it('switches Markdown syntax, showing when it’s on', async () => {
    await openNote();
    await click(byName('Show Markdown syntax', '[role^="menuitem"]', await openMenu('More')));
    expect(useSettings.getState().livePreview).toBe(false);
    expect(byName('Show Markdown syntax', '[role^="menuitem"]', await openMenu('More')).className).toContain('is-checked');
  });

  it('duplicates the note with its text, folder and tags', async () => {
    useApp.setState({ folders: [{ id: 'f1', parent_id: null, name: 'Work', sort: 0, created_at: 0, updated_at: 0 }] });
    await openNote({ title: 'Plans', content: 'Body', folder_id: 'f1', tags: ['a'] });
    await click(byName('Duplicate', '[role^="menuitem"]', await openMenu('More')));
    await settle();
    await act(async () => flushAll());
    const copy = [...server.notes.values()].find((n) => n.title === 'Plans (copy)');
    expect(copy).toMatchObject({ content: 'Body', folder_id: 'f1', tags: ['a'] });
    used.push(copy!.id);
    expect(useApp.getState().noteId).toBe(copy!.id);
  });

  it('moves the note to the trash with Undo, and leaves it', async () => {
    const { id } = await openNote();
    // Opened straight at the note (a link): leaving it goes to the page under it.
    history.replaceState(null, '', `/note/${id}`);
    await click(byName('Move to trash', '[role^="menuitem"]', await openMenu('More')));
    await settle();
    expect(server.notes.get(id)!.deleted_at).not.toBeNull();
    await vi.waitFor(() => expect(useApp.getState().noteId).toBeNull());
    const t = useApp.getState().toasts.at(-1)!;
    expect(t.message).toBe('Moved to trash');
    expect(t.action?.label).toBe('Undo');
    await click(byName('Undo', 'button.toast-action'));
    await settle();
    expect(server.notes.get(id)!.deleted_at).toBeNull();
  });

  it('closes on Escape without doing anything', async () => {
    await openNote();
    await openMenu('More');
    await press('Escape', {}, document.activeElement);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(byName('More', 'button[aria-haspopup="menu"]').getAttribute('aria-expanded')).toBe('false');
  });
});

describe('pinning', () => {
  it('pins and unpins with the pin button, which says which it is', async () => {
    const { id } = await openNote({ pinned: false });
    const pin = byName('Pin to top');
    expect(pin.getAttribute('aria-pressed')).toBe('false');
    await click(pin);
    await settle();
    expect(server.notes.get(id)!.pinned).toBe(true);
    expect(byName('Unpin').getAttribute('aria-pressed')).toBe('true');
    await click(byName('Unpin'));
    await settle();
    expect(server.notes.get(id)!.pinned).toBe(false);
  });
});

describe('backlinks', () => {
  it('shows how many notes link here, and opens one from the chip', async () => {
    const { id } = await openNote({ title: 'Plans' }, { others: [{ id: 'linker1x', title: 'Weekly', content: 'See [[Plans]] for more', version: 3 }] });
    await advance(300);
    const chip = byName(/^1 backlink/, 'button[aria-haspopup="menu"]');
    expect(chip.textContent).toContain('1 backlink');
    await click(chip);
    await advance(20);
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
    expect(text(menu)).toContain('Linked from');
    await click(byName('Weekly', '[role^="menuitem"]', menu));
    expect(useApp.getState().noteId).toBe('linker1x');
    expect(id).not.toBe('linker1x');
  });

  it('lists them at the end in reading view, each opening its note', async () => {
    await openNote({ title: 'Plans' }, { read: true, others: [{ id: 'linker2x', title: 'Weekly', excerpt: 'See Plans', content: 'See [[Plans]]', version: 3 }] });
    await advance(300);
    const aside = byName('Linked from', 'aside');
    expect(text(aside)).toContain('Linked from 1 note');
    const link = aside.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('/note/linker2x');
    await click(link);
    expect(useApp.getState().noteId).toBe('linker2x');
  });

  it('looks them up again once a rename has saved, not while it’s typed', async () => {
    await openNote({ title: 'Plans' }, { others: [{ id: 'linker3x', title: 'Weekly', content: 'See [[Roadmap]]', version: 3 }] });
    await advance(300);
    expect(queryByName(/backlink/, 'button')).toBeNull();
    const lookup = vi.spyOn(api, 'backlinks');
    const lookups = () => lookup.mock.calls.length;
    const before = lookups();
    await typeInto(titleBox(), 'Roadmap');
    await elapse(800);
    expect(lookups()).toBe(before);
    await elapse(600);
    expect(lookups()).toBe(before + 1);
    expect(byName(/^1 backlink/, 'button')).toBeTruthy();
  });
});

describe('renaming a note others link to', () => {
  it('offers to update the links once the title is left, and updates them on request', async () => {
    await openNote({ title: 'Plans' }, { others: [{ id: 'relink1x', title: 'Weekly', content: 'See [[Plans]] and [[Plans#Next|next]]', version: 3 }] });
    await typeInto(titleBox(), 'Roadmap');
    await act(async () => titleBox().blur());
    await settle();
    const offer = useApp.getState().toasts.at(-1)!;
    expect(offer.message).toBe('A note links to this note as “Plans”. Update it to “Roadmap”?');
    await click(byName('Update links', 'button.toast-action'));
    await advance(1000);
    expect(server.notes.get('relink1x')!.content).toBe('See [[Roadmap]] and [[Roadmap#Next|next]]');
    expect(toastMessages()).toContain('Updated links in 1 note');
  });

  it('doesn’t offer when only the case of the title changed', async () => {
    await openNote({ title: 'Plans' }, { others: [{ id: 'relink2x', title: 'Weekly', content: 'See [[Plans]]', version: 3 }] });
    await typeInto(titleBox(), 'PLANS');
    await act(async () => titleBox().blur());
    await settle();
    expect(toastMessages()).toEqual([]);
  });
});

describe('arriving at a line or heading', () => {
  it('puts the cursor on the task’s line when opened from the Tasks view (#L2)', async () => {
    useApp.setState({ anchor: 'L2' });
    await openNote({ content: 'zero\none\n- [ ] two\nthree' });
    await advance(50);
    const view = editorView()!;
    expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe('- [ ] two');
    expect(useApp.getState().anchor).toBeNull();
  });

  it('lets go of a link to a heading that isn’t there', async () => {
    useApp.setState({ anchor: 'h-missing' });
    await openNote({ content: '# Here\n\n# There' });
    await advance(2100);
    expect(useApp.getState().anchor).toBeNull();
  });
});

describe('a new note left empty', () => {
  async function leave() {
    await act(async () => useApp.setState({ noteId: 'somewhere-else' }));
    await unmountAll();
    await advance(700);
  }

  it('made here and left without anything typed, is forgotten, never having reached the server', async () => {
    const meta = await act(async () => createNote({}, { open: false }));
    useApp.setState({ noteId: meta.id });
    await mount(<NoteView noteId={meta.id} />);
    await settle();
    await leave();
    expect(useApp.getState().notes[meta.id]).toBeUndefined();
    expect(server.requests('POST', '/api/notes')).toEqual([]);
    expect(server.requests('DELETE')).toEqual([]);
  });

  it('on the server is never removed by leaving it, however empty; nor is one with text not yet saved', async () => {
    for (const init of [{}, { title: 'Named' }, { tags: ['t'] }, { pinned: true }, { version: 2 }]) {
      await openNote({ title: '', content: '', version: 1, ...init });
      await leave();
    }
    const typed = await openNote({ title: '', content: '', version: 1 });
    await typeInEditor('a thought');
    await leave();
    expect(server.requests('DELETE')).toEqual([]);
    expect(server.notes.get(typed.id)!.content).toBe('a thought');
  });

  it('is kept when it only looked empty because it couldn’t be opened', async () => {
    server.offline = true;
    const { id } = await openNote({ title: '', content: '', version: 1 });
    expect(pane().querySelector('.note-message')).not.toBeNull();
    server.offline = false;
    await leave();
    expect(server.requests('DELETE')).toEqual([]);
    expect(server.notes.has(id)).toBe(true);
  });

  it('opens with the title ready to type into', async () => {
    const id = nextId();
    const { preferredMode } = await import('../../src/lib/store');
    preferredMode.set(id, 'edit');
    await openNote({ id, title: '', content: '', version: 1 });
    await advance(50);
    expect(document.activeElement).toBe(titleBox());
    expect(pane().getAttribute('aria-label')).toBe('Untitled');
    expect(titleBox().placeholder).toBe('Untitled');
  });
});

describe('coming back to a note', () => {
  it('is in the view it was left in on Back, and in the usual one when opened afresh', async () => {
    const { id } = await openNote();
    expect(mode()).toBe('edit');
    await click(document.querySelector('[role="radiogroup"][aria-label="View"] [data-value="read"]'));
    expect(mode()).toBe('read');
    const again = async () => {
      await unmountAll();
      await mount(<NoteView noteId={id} />);
      await settle();
    };
    await again();
    expect(mode()).toBe('read');
    await unmountAll();
    goToNote(id);
    await mount(<NoteView noteId={id} />);
    await settle();
    expect(mode()).toBe('edit');
  });
});

describe('drawings from reading view', () => {
  it('adds a drawing saved as a separate copy (changed elsewhere meanwhile) to the note', async () => {
    const { id } = await openNote({ content: '![Drawing](/api/drawings/draw_old1.svg)' }, { read: true });
    await settle();
    await click(pane().querySelector('button[data-action="edit-drawing"]'));
    const request = useApp.getState().drawing!;
    expect(request).toMatchObject({ drawingId: 'draw_old1', noteId: id });
    await act(async () => request.resolve('draw_new2'));
    await advance(1000);
    expect(server.notes.get(id)!.content).toBe('![Drawing](/api/drawings/draw_old1.svg)\n\n![Drawing](/api/drawings/draw_new2.svg)\n');
  });
});

describe('another device’s save while this one’s is on its way', () => {
  it('keeps what was typed here on screen, and saves it as the later edit, rather than only theirs', async () => {
    const { id } = await openNote({ content: 'first' });
    let releaseGet!: () => void;
    let releasePatch!: () => void;
    const getHeld = new Promise<void>((r) => (releaseGet = r));
    const patchHeld = new Promise<void>((r) => (releasePatch = r));
    server.intercept = async (req) => {
      if (req.method === 'GET' && req.path === `/api/notes/${id}`) await getHeld;
      if (req.method === 'PATCH') await patchHeld;
      return undefined;
    };
    // Another device saves; the list refresh tells this one, which fetches the note again.
    server.savedElsewhere(id, { content: 'second' });
    await act(async () => upsertMeta(metaOf(server.notes.get(id)!)));
    // Meanwhile this device types, and its save goes out.
    await typeInEditor(' mine');
    await advance(1000);
    releaseGet();
    await settle();
    releasePatch();
    await settle();
    await advance(100);
    expect(editorText()).toBe('first mine');
    expect(statusOf(id)).toBe('saved');
    expect(server.notes.get(id)!.content).toBe('first mine');
  });
});

describe('picking up where another device left off', () => {
  it('shows another device’s newer save in place: the same editor, with the cursor where it was', async () => {
    const { id } = await openNote({ content: 'first line\nsecond line' });
    const view = editorView()!;
    await act(async () => view.dispatch({ selection: { anchor: 3 } }));
    server.savedElsewhere(id, { content: 'first line\nsecond line\nthird line' });
    await act(async () => upsertMeta(metaOf(server.notes.get(id)!)));
    await settle();
    expect(editorText()).toBe('first line\nsecond line\nthird line');
    expect(editorView()).toBe(view);
    expect(view.state.selection.main.head).toBe(3);
    expect(patches(id)).toHaveLength(0);
  });

  it('combines edits here with a newer version’s edits to other lines, shown in place, and asks nothing', async () => {
    const { id } = await openNote({ content: 'one\ntwo\nthree' });
    const view = editorView()!;
    await typeInEditor('!', 3);
    changedElsewhere(id, 'one\ntwo\nthree, from the computer');
    await advance(1000);
    await advance(100);
    expect(editorText()).toBe('one!\ntwo\nthree, from the computer');
    expect(editorView()).toBe(view);
    expect(statusOf(id)).toBe('saved');
    expect(server.notes.get(id)!.content).toBe('one!\ntwo\nthree, from the computer');
    expect(toastMessages()).toEqual(['“Plans” was also changed on another device. Both sets of changes are kept.']);
  });

  it('edits made here before a newer version they can’t be combined with: shows the newer one, keeping these in history', async () => {
    const { id } = await openNote({ title: 'Plans', content: 'base text' });
    await typeInEditor(' mine');
    server.offline = true;
    await advance(1000);
    expect(statusOf(id)).toBe('offline');
    // Ten minutes on, the computer rewrites the same line; then this device is back online.
    await advance(10 * MINUTE);
    server.offline = false;
    changedElsewhere(id, 'their text');
    window.dispatchEvent(new Event('online'));
    await advance(11_000);
    await settle();
    expect(editorText()).toBe('their text');
    expect(statusOf(id)).toBe('saved');
    expect(server.notes.get(id)!.content).toBe('their text');
    expect(server.versions.filter((v) => v.note_id === id).map((v) => v.content)).toContain('base text mine');
    expect(toastMessages().at(-1)).toContain('was changed on another device after your edits here');
  });
});

describe('the save indicator', () => {
  it('says Retrying, with the reason, while the server is failing, and saves once it’s back', async () => {
    const { id } = await openNote({ content: 'Start' });
    server.intercept = (req) =>
      req.method === 'PATCH'
        ? new Response(JSON.stringify({ error: 'busy', message: 'The server is busy.' }), { status: 503, headers: { 'content-type': 'application/json' } })
        : undefined;
    await typeInEditor('!');
    await advance(1000);
    expect(statusOf(id)).toBe('error');
    expect(saveState().textContent).toContain('Retrying');
    expect(saveState().textContent).toContain('The server is busy. Retrying automatically.');
    server.intercept = null;
    await advance(21_000);
    expect(server.notes.get(id)!.content).toBe('Start!');
    expect(saveState().className).toContain('is-saved');
  });
});

describe('words selected in reading view', () => {
  it('counts the words of text selected in the rendered note', async () => {
    await openNote({ content: 'Alpha beta gamma delta' }, { read: true });
    const para = pane().querySelector('.kb-prose p, p')!;
    const range = document.createRange();
    range.setStart(para.firstChild!, 0);
    range.setEnd(para.firstChild!, 10);
    await act(async () => {
      const sel = document.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(meta()).toContain('2 of 4 words selected');
    await act(async () => {
      document.getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(meta()).toContain('4 words, 1 min read');
  });
});

describe('copying a link when the clipboard is refused', () => {
  it('shows the link instead, to copy by hand', async () => {
    const { id } = await openNote();
    clipboard.fail = true;
    await click(byName('Copy link', '[role^="menuitem"]', await openMenu('More')));
    await settle();
    expect(toastMessages()).toEqual([`${location.origin}/note/${id}`]);
  });
});

describe('the sidebar button', () => {
  it('is left to the note list, which shows beside the note whenever the sidebar can', async () => {
    useSettings.setState({ sidebarCollapsed: true });
    await openNote();
    expect(queryByName('Show sidebar')).toBeNull();
  });
});

describe('adding images and files', () => {
  /** The ids of the files uploaded, chosen by the app (each file's ciphertext is bound to its id). */
  let uploads: string[];
  let failUpload: string | null;
  let holdUpload: Promise<void> | null;

  beforeEach(() => {
    uploads = [];
    failUpload = null;
    holdUpload = null;
    server.intercept = async (req) => {
      if (req.method !== 'POST' || req.path !== '/api/files') return undefined;
      if (holdUpload) await holdUpload;
      if (failUpload) return new Response(JSON.stringify({ error: 'storage', message: failUpload }), { status: 507, headers: { 'content-type': 'application/json' } });
      const id = req.headers['x-file-id'];
      uploads.push(id);
      // As the Worker answers: its name and type are in `sealed`, which the app opens.
      return new Response(
        JSON.stringify({ id, note_id: null, name: '', mime: 'application/octet-stream', size: 10, storage: 'kv', created_at: Date.now(), enc: true, sealed: req.headers['x-kb-sealed'], url: `/api/files/${id}` }),
        { headers: { 'content-type': 'application/json' } },
      );
    };
  });

  /** Answers the file picker the toolbar opens with `files`. */
  async function pick(files: File[]) {
    await settle();
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input).not.toBeNull();
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    await act(async () => void input.dispatchEvent(new Event('change')));
    await settle();
  }

  it('puts a placeholder in while an image uploads, then the image', async () => {
    const { id } = await openNote({ content: 'Intro' });
    let release!: () => void;
    holdUpload = new Promise<void>((r) => (release = r));
    await click(byName('Image', 'button', byName('Formatting', '[role="toolbar"]')));
    await pick([new File(['png'], 'photo.png', { type: 'image/png' })]);
    expect(editorText()).toMatch(/^Intro\n\n\[Uploading photo\.png…\]\(#upload-[A-Za-z0-9_-]+\)/);
    release();
    holdUpload = null;
    await settle();
    expect(uploads).toHaveLength(1);
    expect(editorText()).toBe(`Intro\n\n![photo](/api/files/${uploads[0]}/photo.png)\n`);
    // Encrypted: the server isn't told its name, its type, or which note it's in.
    expect(server.requests('POST', '/api/files')[0].headers).toMatchObject({ 'x-kb-enc': '1', 'content-type': 'application/octet-stream' });
    await advance(1000);
    expect(server.notes.get(id)!.content).toBe(`Intro\n\n![photo](/api/files/${uploads[0]}/photo.png)\n`);
  });

  it('takes the placeholder out again and says why when an upload fails', async () => {
    await openNote({ content: 'Intro' });
    failUpload = 'Storage is full.';
    await click(byName('Image', 'button', byName('Formatting', '[role="toolbar"]')));
    await pick([new File(['png'], 'photo.png', { type: 'image/png' })]);
    expect(editorText()).not.toContain('Uploading');
    expect(editorText()).toMatch(/^Intro\n*$/);
    expect(toastMessages()).toEqual(['Storage is full.']);
  });

  it('refuses a file over the upload limit before sending anything', async () => {
    useApp.setState({ me: { ...useApp.getState().me!, maxUploadBytes: 100 } });
    await openNote({ content: 'Intro' });
    const menu = await openMenu('More formatting');
    await click(byName('Attach a file', '[role^="menuitem"]', menu));
    await pick([new File(['x'.repeat(200)], 'big.pdf', { type: 'application/pdf' })]);
    // 100 B, less what encrypting it adds.
    expect(toastMessages()).toEqual(['big.pdf is larger than 36 B.']);
    expect(editorText()).toBe('Intro');
    expect(server.requests('POST', '/api/files')).toEqual([]);
  });

  it('finishes an upload into the note even after the note was left', async () => {
    const { id } = await openNote({ content: 'Intro' });
    let release!: () => void;
    holdUpload = new Promise<void>((r) => (release = r));
    await click(byName('Image', 'button', byName('Formatting', '[role="toolbar"]')));
    await pick([new File(['png'], 'late.png', { type: 'image/png' })]);
    await act(async () => useApp.setState({ noteId: 'elsewhere' }));
    await unmountAll();
    await settle();
    release();
    holdUpload = null;
    await settle();
    await advance(1000);
    expect(server.notes.get(id)!.content).toBe(`Intro\n\n![late](/api/files/${uploads[0]}/late.png)\n`);
  });
});

describe('accessibility of the note’s menus', () => {
  it('tells screen readers which folder the note is in, and which ⋯ options are on', async () => {
    useApp.setState({ folders: [{ id: 'f1', parent_id: null, name: 'Work', sort: 0, created_at: 0, updated_at: 0 }] });
    await openNote({ folder_id: 'f1' });
    const moveMenu = await openMenu('Work, change folder');
    const current = byName('Work', '[role^="menuitem"]', moveMenu);
    expect(current.getAttribute('aria-checked')).toBe('true');
    expect(byName('No folder', '[role^="menuitem"]', moveMenu).getAttribute('aria-checked')).toBe('false');
    await press('Escape', {}, document.activeElement);
    const more = await openMenu('More');
    expect(byName('Show Markdown syntax', '[role^="menuitem"]', more).getAttribute('aria-checked')).toBe('false');
  });
});

/* --------------------------------------------- what the server holds --- */

describe('ciphertext on the server', () => {
  let key: CryptoKey;
  const at = (id: string, field: string) => `lumen/1/note/${id}/${field}`;
  const preview = (content: string) => JSON.stringify({ v: 6, e: content.slice(0, 100), i: {}, l: { n: [], w: [] } });

  /** A note as an encrypted library stores it: ciphertext, with the plaintext only in this device's list. */
  async function openSealed(init: { title: string; content: string; tags?: string[] }) {
    const id = nextId('sealed');
    const tags = init.tags ?? [];
    server.add({
      id,
      title: '',
      tags: [],
      content: await encryptText(key, init.content, at(id, 'content')),
      version: 2,
      enc: true,
      kgen: 0,
      sealed: {
        t: await encryptText(key, init.title, at(id, 'title')),
        g: await encryptText(key, JSON.stringify(tags), at(id, 'tags')),
        p: await encryptText(key, preview(init.content), at(id, 'preview')),
      },
    });
    const { content: _c, sealed: _s, enc: _e, kgen: _k, ...meta } = server.notes.get(id)!;
    upsertMeta({ ...meta, title: init.title, tags, excerpt: init.content });
    useApp.setState({ noteId: id });
    await mount(
      <>
        <NoteView noteId={id} />
        <DialogHost />
        <Toasts />
      </>,
    );
    await settleUntil(() => editorText() === init.content, 'the note to open, decrypted');
    return id;
  }

  const sentText = () => JSON.stringify(server.log.filter((r) => r.method !== 'GET').map((r) => r.body));

  beforeEach(async () => {
    key = await newMasterKey();
    setCodec(createCodec(key));
  });

  it('shows the note decrypted, and saves edits without any of the text reaching the server readable', async () => {
    const id = await openSealed({ title: 'Diary', content: 'Private words', tags: ['secret'] });
    expect(titleBox().value).toBe('Diary');
    expect(editorText()).toBe('Private words');
    await typeInEditor(' and more');
    await typeInto(titleBox(), 'Dear diary');
    await advance(1000);
    await settleUntil(() => patches(id).length === 1 && statusOf(id) === 'saved', 'the encrypted save');
    expect(patches(id)).toHaveLength(1);
    expect(patches(id)[0]).toMatchObject({ enc: true, baseVersion: 2 });
    const sent = sentText();
    for (const plain of ['Private words', 'and more', 'Dear diary', 'Diary', 'secret']) expect(sent).not.toContain(plain);
    const row = server.notes.get(id)!;
    expect(await decryptText(key, row.content, at(id, 'content'))).toBe('Private words and more');
    expect(await decryptText(key, row.sealed!.t, at(id, 'title'))).toBe('Dear diary');
  });

  it('in a conflict, compares another device’s version decrypted, and saves this device’s encrypted over it', async () => {
    const id = await openSealed({ title: 'Diary', content: 'base' });
    await typeInEditor(' mine');
    const row = server.notes.get(id)!;
    row.content = await encryptText(key, 'their words', at(id, 'content'));
    row.version++;
    row.updated_at = Date.now() - 2 * MINUTE;
    await advance(1000);
    await settleUntil(() => statusOf(id) === 'pending', 'the conflict, settled');
    await advance(100);
    await settleUntil(() => statusOf(id) === 'saved', 'the save');
    expect(patches(id).at(-1)).toMatchObject({ force: true });
    expect(sentText()).not.toContain('base mine');
    expect(await decryptText(key, server.notes.get(id)!.content, at(id, 'content'))).toBe('base mine');
    expect(editorText()).toBe('base mine');
  });

  it('says a note that can’t be decrypted can’t be opened, rather than showing it empty, and doesn’t clean it up', async () => {
    const id = nextId('sealed');
    server.add({ id, title: '', content: 'not-really-ciphertext', version: 1, enc: true, kgen: 0, sealed: {} });
    upsertMeta({ ...metaOf(server.notes.get(id)!), title: '' });
    useApp.setState({ noteId: id });
    await mount(<NoteView noteId={id} />);
    await settleUntil(() => pane()?.querySelector('.note-message'), 'the note’s message');
    expect(pane().querySelector('.note-message')?.textContent).toContain('This note can’t be decrypted.');
    await act(async () => useApp.setState({ noteId: 'elsewhere' }));
    await unmountAll();
    await advance(700);
    expect(server.requests('DELETE')).toEqual([]);
  });
});
