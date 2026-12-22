// @vitest-environment jsdom
/**
 * The note list (src/components/NoteList.tsx): which notes each view lists and how they're grouped and
 * sorted, its rows, empty states, the search box (on the device, since the library is encrypted; its
 * filters), the keyboard (arrows, Ctrl/⌘ A, Esc), choosing several notes (Ctrl/⌘ and
 * Shift click, "Select notes") and what the bulk bar does with them, the row menu, dragging, and the trash.
 */
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  allByRole,
  answerDialog,
  boot,
  byRole,
  chooseMenuItem,
  click,
  contextMenu,
  DAY,
  dataTransfer,
  drag,
  focus,
  focused,
  listNotes,
  menuLabels,
  metaFor,
  NOW,
  openMenu,
  pendingDialog,
  press,
  queryByRole,
  queryByText,
  render,
  scrolled,
  seedFolder,
  seedNote,
  server,
  setApp,
  setSettings,
  settle,
  teardown,
  textOf,
  toasts,
  type,
  wait,
  type Booted,
} from './ui-shell-helpers';

let h: Booted;
let NoteList: typeof import('../../src/components/NoteList').NoteList;

async function start() {
  h = await boot();
  ({ NoteList } = await import('../../src/components/NoteList'));
}

beforeEach(async () => {
  // Dates are fixed (for the date groups); timers run for real.
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  await start();
});
afterEach(teardown);

const show = () => render(<NoteList />);
const pane = () => document.querySelector<HTMLElement>('section.list-pane')!;
const rows = () => Array.from(pane().querySelectorAll<HTMLAnchorElement>('a.row'));
const titles = () => rows().map((r) => textOf(r.querySelector('.row-title')));
const row = (title: string) => {
  const r = rows().find((x) => textOf(x.querySelector('.row-title')) === title);
  if (!r) throw new Error(`No row ${title}; rows are ${titles().join(', ')}`);
  return r;
};
const groups = () =>
  Array.from(pane().querySelectorAll('.group')).map((g) => [textOf(g.querySelector('.group-label')), Array.from(g.querySelectorAll('.row-title')).map(textOf)]);
const searchBox = () => pane().querySelector<HTMLInputElement>('input[type="search"]')!;
const bulkBar = () => queryByRole('toolbar', 'Chosen notes');
const state = () => h.store.useApp.getState();

/** Types a search and waits for its debounce and the on-device search. */
async function search(q: string) {
  await type(searchBox(), q);
  await wait(260);
  await settle(30);
}

describe('what the list shows', () => {
  it('titles itself after the view, with how many notes are in it', async () => {
    await seedNote('a');
    await seedNote('b');
    await seedNote('c', { deleted_at: NOW });
    await show();
    expect(textOf(pane().querySelector('h1'))).toBe('All notes');
    expect(textOf(pane().querySelector('.list-count'))).toBe('2');
    expect(pane().getAttribute('aria-label')).toBe('All notes');
  });

  it('puts pinned notes first, then the rest by when they were last edited', async () => {
    await seedNote('today', { title: 'Today note', updated_at: NOW - 3_600_000 });
    await seedNote('pin', { title: 'Pinned old', pinned: true, updated_at: NOW - 90 * DAY });
    await seedNote('yday', { title: 'Yesterday note', updated_at: NOW - DAY });
    await seedNote('week', { title: 'This week', updated_at: NOW - 4 * DAY });
    await seedNote('month', { title: 'This month', updated_at: NOW - 20 * DAY });
    await seedNote('sept', { title: 'September note', updated_at: new Date(2026, 8, 3).getTime() });
    await seedNote('last', { title: 'Last year', updated_at: new Date(2025, 2, 3).getTime() });
    await show();
    expect(groups()).toEqual([
      ['Pinned', ['Pinned old']],
      ['Today', ['Today note']],
      ['Yesterday', ['Yesterday note']],
      ['Previous 7 days', ['This week']],
      ['Previous 30 days', ['This month']],
      ['September', ['September note']],
      ['March 2025', ['Last year']],
    ]);
  });

  it('sorts by title after the pinned ones, ignoring case, under each first letter', async () => {
    await setSettings({ sort: 'title' });
    await seedNote('c', { title: 'cherry' });
    await seedNote('a', { title: 'Apple' });
    await seedNote('a2', { title: 'avocado' });
    await seedNote('b', { title: 'banana' });
    await seedNote('e', { title: 'Été plans' });
    await seedNote('n', { title: '2027 goals' });
    await seedNote('p', { title: 'Zebra', pinned: true });
    await show();
    expect(groups()).toEqual([
      ['Pinned', ['Zebra']],
      ['0–9', ['2027 goals']],
      ['A', ['Apple', 'avocado']],
      ['B', ['banana']],
      ['C', ['cherry']],
      ['E', ['Été plans']],
    ]);
  });

  it('sorts by last edited or by title from View options', async () => {
    await seedNote('old', { title: 'Apple', updated_at: NOW - 40 * DAY });
    await seedNote('new', { title: 'Banana', updated_at: NOW - 3_600_000 });
    await show();
    expect(titles()).toEqual(['Banana', 'Apple']);
    await click(byRole('button', 'View options'));
    expect(menuLabels().slice(0, 2)).toEqual(['Last edited', 'Title']);
    await chooseMenuItem('Title');
    expect(h.settings.useSettings.getState().sort).toBe('title');
    expect(titles()).toEqual(['Apple', 'Banana']);
  });

  // Not just a tick icon: the items say whether they're checked.
  it('tells screen readers which sort is chosen and whether previews are on', async () => {
    await show();
    await click(byRole('button', 'View options'));
    const items = allByRole('menuitem', undefined, openMenu());
    const lastEdited = items.find((b) => textOf(b).startsWith('Last edited'))!;
    const previews = items.find((b) => textOf(b).startsWith('Show previews'))!;
    expect(lastEdited.getAttribute('aria-checked')).toBe('true');
    expect(previews.getAttribute('aria-checked')).toBe('true');
  });

  it('shows each row’s title, preview, folder, tags, tasks and drawings', async () => {
    await seedFolder('p', 'Projects');
    await seedNote('a', {
      title: 'Plan',
      excerpt: 'First steps',
      folder_id: 'p',
      tags: ['work', 'q4', 'big'],
      pinned: true,
      info: { t: [1, 3], d: 2, dr: 1 },
    });
    await seedNote('b', { title: '   ', excerpt: '' });
    await show();
    const r = row('Plan');
    expect(textOf(r.querySelector('.row-excerpt'))).toBe('First steps');
    expect(textOf(r.querySelector('.row-chip'))).toBe('Projects');
    expect(Array.from(r.querySelectorAll('.row-tag')).map(textOf)).toEqual(['#work', '#q4', '+1']);
    expect(textOf(r.querySelector('.row-badge'))).toBe('1/3');
    expect(r.querySelector('[data-tip="2 diagrams"]')).not.toBeNull();
    expect(r.querySelector('[data-tip="1 drawing"]')).not.toBeNull();
    expect(r.querySelector('[aria-label="Pinned"]')).not.toBeNull();
    const untitled = row('Untitled');
    expect(untitled.querySelector('.row-title')!.classList.contains('is-untitled')).toBe(true);
    expect(textOf(untitled.querySelector('.row-excerpt'))).toBe('No additional text');
  });

  it('hides previews when they’re turned off', async () => {
    await seedNote('a', { title: 'Plan', excerpt: 'First steps' });
    await show();
    await click(byRole('button', 'View options'));
    await chooseMenuItem('Show previews');
    expect(row('Plan').querySelector('.row-excerpt')).toBeNull();
  });

  it('keeps a very long title whole (the row shortens it on screen, not in the page)', async () => {
    const long = 'A very long title '.repeat(40).trim();
    await seedNote('a', { title: long });
    await show();
    expect(textOf(rows()[0].querySelector('.row-title'))).toBe(long);
  });

  it('keeps the row that has focus when a section appears above it: the first pin, the day’s first edit', async () => {
    await seedNote('a1', { title: 'Morning', updated_at: NOW - 3_600_000 });
    await seedNote('a2', { title: 'Noon', updated_at: NOW - 3_000_000 });
    await seedNote('b', { title: 'Yesterday’s', updated_at: NOW - DAY });
    await seedNote('c', { title: 'Older', updated_at: NOW - 3 * DAY });
    await show();
    const yesterday = row('Yesterday’s');
    await focus(yesterday);
    // Pinned on another device: a Pinned section above the rest.
    await act(async () => h.store.upsertMeta({ ...state().notes.a1, pinned: true }));
    expect(groups().map(([label]) => label)).toEqual(['Pinned', 'Today', 'Yesterday', 'Previous 7 days']);
    expect(row('Yesterday’s')).toBe(yesterday);
    expect(document.activeElement).toBe(yesterday);
    // Nothing edited yet today; then the day's first edit makes a "Today" section above the rest.
    await act(async () => h.store.upsertMeta({ ...state().notes.a1, pinned: false, updated_at: NOW - DAY + 2000 }));
    await act(async () => h.store.upsertMeta({ ...state().notes.a2, updated_at: NOW - DAY + 1000 }));
    expect(groups().map(([label]) => label)).toEqual(['Yesterday', 'Previous 7 days']);
    const older = row('Older');
    await focus(older);
    await act(async () => h.store.upsertMeta({ ...state().notes.a1, updated_at: NOW }));
    expect(groups().map(([label]) => label)).toEqual(['Today', 'Yesterday', 'Previous 7 days']);
    expect(row('Older')).toBe(older);
    expect(document.activeElement).toBe(older);
  });

  it('lists a large library a page at a time (all of it counted), grouped once, the rest on asking', async () => {
    await listNotes(Array.from({ length: 800 }, (_, i) => metaFor(`n${i}`, { title: `Note ${i}`, updated_at: NOW - (i % 4) * DAY - 1000 })));
    await show();
    // The first 40 drawn, more than a screen holds, so the list shows sooner; the rest aren't built
    // (and redrawn on every save) until they're scrolled to.
    expect(rows()).toHaveLength(40);
    expect(groups().map((g) => g[0])).toEqual(['Today']);
    expect(textOf(pane().querySelector('.list-count'))).toBe('800');
    await click(byRole('button', /^Show more \(760 more notes\)/));
    expect(rows()).toHaveLength(240);
    // End goes to the very last note, drawing the rest first.
    rows()[0].focus();
    await press('End', {}, rows()[0]);
    await act(async () => new Promise((r) => requestAnimationFrame(() => r(undefined))));
    expect(rows()).toHaveLength(800);
    expect(groups().map((g) => g[0])).toEqual(['Today', 'Yesterday', 'Previous 7 days']);
    expect(document.activeElement).toBe(rows()[799]);
  });

  it('draws the rest of the first page straight after the first rows, once their end is in reach', async () => {
    // jsdom has no IntersectionObserver: this one reports whatever it watches as in reach at once.
    const watched: Array<() => void> = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private cb: IntersectionObserverCallback) {}
        observe(target: Element) {
          watched.push(() => this.cb([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
        }
        disconnect() {}
        unobserve() {}
        takeRecords() {
          return [];
        }
      },
    );
    try {
      await listNotes(Array.from({ length: 800 }, (_, i) => metaFor(`n${i}`, { title: `Note ${i}`, updated_at: NOW - 1000 - i })));
      await show();
      expect(rows()).toHaveLength(40);
      await act(async () => watched.shift()?.());
      expect(rows()).toHaveLength(240);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('always draws the open note, however far down the list it is', async () => {
    await listNotes(Array.from({ length: 500 }, (_, i) => metaFor(`n${i}`, { title: `Note ${i}`, updated_at: NOW - i * 1000 })));
    await setApp({ noteId: 'n450' });
    await show();
    expect(rows().some((r) => r.getAttribute('aria-current') === 'page')).toBe(true);
  });

  it('shows placeholders while the library loads', async () => {
    await setApp({ status: 'loading' });
    await show();
    expect(pane().querySelector('.list-skeleton')!.getAttribute('aria-hidden')).toBe('true');
    expect(rows()).toHaveLength(0);
  });

  it('offers to make the first note in an empty view, in that view', async () => {
    await seedFolder('p', 'Projects');
    await setApp({ filter: { kind: 'folder', id: 'p' } });
    await show();
    expect(queryByText('No notes here yet')).not.toBeNull();
    await click(byRole('button', 'New note', pane().querySelector('.empty-state')!));
    await settle();
    expect(state().notes[state().noteId!].folder_id).toBe('p');
  });

  it('says what the pinned list and the trash are for when they’re empty', async () => {
    await setApp({ filter: { kind: 'pinned' } });
    await show();
    expect(queryByText('Nothing pinned yet')).not.toBeNull();
    await setApp({ filter: { kind: 'trash' } });
    expect(queryByText('Trash is empty')).not.toBeNull();
    expect(queryByText(/stay here for 30 days/)).not.toBeNull();
    expect(queryByRole('button', 'Empty trash')).toBeNull();
  });
});

describe('views', () => {
  it('lists a folder with its subfolders’ notes, naming only the subfolder', async () => {
    await seedFolder('p', 'Projects');
    await seedFolder('c', 'Clients', 'p');
    await seedNote('a', { title: 'In projects', folder_id: 'p' });
    await seedNote('b', { title: 'In clients', folder_id: 'c' });
    await seedNote('x', { title: 'Elsewhere' });
    await seedNote('t', { title: 'Trashed', folder_id: 'p', deleted_at: NOW });
    await setApp({ filter: { kind: 'folder', id: 'p' } });
    await show();
    expect(textOf(pane().querySelector('h1'))).toBe('Projects');
    expect(titles().sort()).toEqual(['In clients', 'In projects']);
    expect(row('In projects').querySelector('.row-chip')).toBeNull();
    expect(textOf(row('In clients').querySelector('.row-chip'))).toBe('Clients');
  });

  it('lists a tag’s notes whatever the case, with the tag’s menu', async () => {
    await seedNote('a', { title: 'One', tags: ['Work'] });
    await seedNote('b', { title: 'Two', tags: ['work'] });
    await seedNote('c', { title: 'Three', tags: ['workshop'] });
    await setApp({ filter: { kind: 'tag', tag: 'work' } });
    await show();
    expect(pane().getAttribute('aria-label')).toBe('#work');
    expect(titles().sort()).toEqual(['One', 'Two']);
    await click(byRole('button', 'Tag options'));
    expect(menuLabels()).toEqual(['Rename or merge…', 'Remove from all notes']);
  });

  it('lists only pinned notes in Pinned, without a separate Pinned section', async () => {
    await seedNote('a', { title: 'Pinned one', pinned: true });
    await seedNote('b', { title: 'Plain' });
    await setApp({ filter: { kind: 'pinned' } });
    await show();
    expect(groups()).toEqual([['Today', ['Pinned one']]]);
  });

  it('lists the trash newest deletion first, timed by when they were deleted, and can’t drag them', async () => {
    await seedNote('a', { title: 'Gone first', pinned: true, deleted_at: NOW - 5 * DAY });
    await seedNote('b', { title: 'Gone last', deleted_at: NOW - DAY });
    await seedNote('c', { title: 'Live' });
    await setApp({ filter: { kind: 'trash' } });
    await show();
    expect(groups()).toEqual([['Deleted', ['Gone last', 'Gone first']]]);
    expect(row('Gone first').querySelector('time')!.getAttribute('datetime')).toBe(new Date(NOW - 5 * DAY).toISOString());
    expect(row('Gone first').querySelector('[aria-label="Pinned"]')).toBeNull();
    expect(row('Gone last').getAttribute('draggable')).toBe('false');
    expect(queryByRole('button', 'New note')).toBeNull();
  });

  it('empties the trash after asking', async () => {
    await seedNote('a', { title: 'Gone', deleted_at: NOW });
    await seedNote('b', { title: 'Also gone', deleted_at: NOW });
    await setApp({ filter: { kind: 'trash' } });
    await show();
    await click(byRole('button', 'Empty trash'));
    expect(pendingDialog(h.store)).toMatchObject({ title: 'Delete 2 notes forever?', danger: true });
    await answerDialog(h.store, true);
    expect(rows()).toHaveLength(0);
    expect(server.rows.size).toBe(0);
    expect(queryByText('Trash is empty')).not.toBeNull();
  });

  it('opens the drawer from the menu button, and shows the sidebar again when it’s hidden', async () => {
    await show();
    expect(queryByRole('button', 'Show sidebar')).toBeNull();
    await click(byRole('button', 'Open menu'));
    expect(state().drawerOpen).toBe(true);
    await setSettings({ sidebarCollapsed: true });
    await click(byRole('button', 'Show sidebar'));
    expect(h.settings.useSettings.getState().sidebarCollapsed).toBe(false);
  });

  it('makes a new note from its button, which shows its Alt N shortcut', async () => {
    await show();
    const button = byRole('button', 'New note', pane().querySelector('header')!);
    expect(button.dataset.tipKbd).toBe('Alt N');
    await click(button);
    await settle();
    expect(h.saver.isLocalNote(state().noteId!)).toBe(true);
  });
});

describe('opening notes', () => {
  it('opens a note on a click, marking its row', async () => {
    await seedNote('a', { title: 'Plan' });
    await seedNote('b', { title: 'Other' });
    await show();
    const r = row('Plan');
    expect(r.getAttribute('href')).toBe('/note/a');
    await click(r);
    expect(state().noteId).toBe('a');
    expect(location.pathname).toBe('/note/a');
    expect(row('Plan').getAttribute('aria-current')).toBe('page');
    expect(row('Other').getAttribute('aria-current')).toBeNull();
  });

  it('moves between notes with ↑ ↓, Home and End, and from the search box into the list and back', async () => {
    await seedNote('a', { title: 'First', updated_at: NOW - 1000 });
    await seedNote('b', { title: 'Second', updated_at: NOW - 2000 });
    await seedNote('c', { title: 'Third', updated_at: NOW - 3000 });
    await show();
    await focus(searchBox());
    const down = await press('ArrowDown');
    expect(down.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(row('First'));
    await press('ArrowDown');
    expect(document.activeElement).toBe(row('Second'));
    expect(scrolled.at(-1)).toBe(row('Second'));
    await press('End');
    expect(document.activeElement).toBe(row('Third'));
    await press('ArrowDown');
    expect(document.activeElement).toBe(row('Third'));
    await press('Home');
    expect(document.activeElement).toBe(row('First'));
    await press('ArrowUp');
    expect(document.activeElement).toBe(searchBox());
  });

  it('leaves the arrow keys alone with a modifier held', async () => {
    await seedNote('a', { title: 'First' });
    await show();
    await focus(row('First'));
    const ev = await press('ArrowDown', { altKey: true });
    expect(ev.defaultPrevented).toBe(false);
  });
});

describe('the row menu', () => {
  beforeEach(async () => {
    await seedFolder('p', 'Projects');
    await seedFolder('c', 'Clients', 'p');
    await seedNote('a', { title: 'Plan', content: 'The whole plan' });
  });

  it('offers pin, moving, duplicate, its link and trash, with every folder behind Move to folder', async () => {
    await show();
    expect(await contextMenu(row('Plan'))).toBe(true);
    expect(menuLabels()).toEqual(['Pin to top', 'Move to folder…', 'Duplicate', 'Copy link', 'Move to trash']);
    await chooseMenuItem('Move to folder…');
    expect(menuLabels()).toEqual(['Move to folder', 'No folder', 'Projects', 'Clients', 'New folder…']);
    expect(openMenu().querySelector('.menu-item.is-checked .menu-label')!.textContent).toBe('No folder');
  });

  it('says where a note went, and Undo puts it back; a folder can be made on the way', async () => {
    await show();
    await contextMenu(row('Plan'));
    await chooseMenuItem('Move to folder…');
    await chooseMenuItem('Clients');
    await settle();
    expect(state().notes.a.folder_id).toBe('c');
    expect(toasts(h.store).at(-1)).toBe('Moved 1 note to Clients');
    await act(async () => state().toasts.at(-1)!.action!.run());
    await settle();
    expect([state().notes.a.folder_id, server.rows.get('a')!.folder_id]).toEqual([null, null]);
    await contextMenu(row('Plan'));
    await chooseMenuItem('Move to folder…');
    await chooseMenuItem('New folder…');
    await answerDialog(h.store, 'Ideas');
    await settle();
    expect(state().folders.find((f) => f.id === state().notes.a.folder_id)?.name).toBe('Ideas');
    expect(toasts(h.store).at(-1)).toBe('Moved 1 note to Ideas');
  });

  it('offers opening in a new tab with a mouse, as the browser’s own menu for a link would', async () => {
    const matchMedia = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q === '(hover: hover)', media: q, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      await show();
      await contextMenu(row('Plan'));
      expect(menuLabels()).toEqual(['Pin to top', 'Move to folder…', 'Duplicate', 'Open in new tab', 'Copy link', 'Move to trash']);
      await chooseMenuItem('Open in new tab');
      expect(open).toHaveBeenCalledWith('/note/a', '_blank', 'noopener');
    } finally {
      open.mockRestore();
      window.matchMedia = matchMedia;
    }
  });

  it('copies the note’s link', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await show();
    await contextMenu(row('Plan'));
    await chooseMenuItem('Copy link');
    await settle();
    expect(writeText).toHaveBeenCalledWith(`${location.origin}/note/a`);
    expect(toasts(h.store).at(-1)).toBe('Link copied');
  });

  it('pins a note, moving it into the Pinned section', async () => {
    await seedNote('b', { title: 'Other' });
    await show();
    await contextMenu(row('Plan'));
    await chooseMenuItem('Pin to top');
    expect(groups()[0]).toEqual(['Pinned', ['Plan']]);
    expect(server.rows.get('a')!.pinned).toBe(true);
  });

  it('moves a note to a folder, which its row then names', async () => {
    await show();
    await contextMenu(row('Plan'));
    await chooseMenuItem('Move to folder…');
    await chooseMenuItem('Clients');
    expect(textOf(row('Plan').querySelector('.row-chip'))).toBe('Clients');
  });

  it('duplicates a note’s decrypted text into a new note and opens it', async () => {
    await show();
    await contextMenu(row('Plan'));
    await chooseMenuItem('Duplicate');
    await settle();
    const copy = state().notes[state().noteId!];
    expect(copy.title).toBe('Plan (copy)');
    expect(row('Plan (copy)')).toBeTruthy();
    // Sent encrypted, like the original.
    await h.saver.flushAll();
    const post = server.requests('POST', '/api/notes').at(-1)!;
    expect(post.body!.enc).toBe(true);
    expect(JSON.stringify(post.body)).not.toContain('The whole plan');
  });

  it('moves a note to the trash with Undo, and it leaves the list', async () => {
    await show();
    await contextMenu(row('Plan'));
    await chooseMenuItem('Move to trash');
    expect(rows()).toHaveLength(0);
    expect(toasts(h.store).at(-1)).toBe('Moved to trash');
    state().toasts.at(-1)!.action!.run();
    await settle();
    expect(titles()).toEqual(['Plan']);
    // Back in the list, as it was: not opened, over whatever was being read.
    expect(state().noteId).toBeNull();
  });

  it('puts a note trashed while open back, open, with Undo', async () => {
    await setApp({ noteId: 'a' });
    await show();
    await contextMenu(row('Plan'));
    await chooseMenuItem('Move to trash');
    await settle();
    expect(state().noteId).toBeNull();
    state().toasts.at(-1)!.action!.run();
    await settle();
    expect(state().noteId).toBe('a');
  });

  it('offers only Restore and Delete forever in the trash', async () => {
    await seedNote('t', { title: 'Old', deleted_at: NOW });
    await setApp({ filter: { kind: 'trash' } });
    await show();
    await contextMenu(row('Old'));
    expect(menuLabels()).toEqual(['Restore', 'Delete forever']);
    await chooseMenuItem('Restore');
    expect(rows()).toHaveLength(0);
    expect(state().notes.t.deleted_at).toBeNull();
  });

  it('closes on Escape without doing anything', async () => {
    await show();
    await contextMenu(row('Plan'));
    await press('Escape');
    expect(queryByRole('menu')).toBeNull();
    expect(state().notes.a.pinned).toBe(false);
  });

  it('opens from a long press on a touch screen (an iPhone never right-clicks), without opening the note', async () => {
    const { LONG_PRESS_MS } = await import('../../src/components/ui');
    await show();
    const title = row('Plan').querySelector('.row-title')!;
    const finger = (type: string) =>
      title.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true, clientX: 50, clientY: 70 }));
    await act(async () => void finger('pointerdown'));
    await wait(LONG_PRESS_MS + 60);
    expect(menuLabels()).toEqual(['Pin to top', 'Move to folder…', 'Duplicate', 'Copy link', 'Move to trash']);
    // The finger lifted: no click through to the note under it.
    await act(async () => {
      finger('pointerup');
      title.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(state().noteId).toBeNull();
    await chooseMenuItem('Pin to top');
    expect(groups()[0]).toEqual(['Pinned', ['Plan']]);
  });

  it('opens from a long press on a search result too', async () => {
    const { LONG_PRESS_MS } = await import('../../src/components/ui');
    await show();
    await search('whole plan');
    const title = row('Plan').querySelector('.row-title')!;
    await act(async () => void title.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', isPrimary: true })));
    await wait(LONG_PRESS_MS + 60);
    expect(menuLabels()).toContain('Move to trash');
  });
});

describe('searching', () => {
  async function library() {
    await seedFolder('p', 'Projects');
    await seedNote('a', { title: 'Budget', content: 'Plan the yearly budget', folder_id: 'p' });
    await seedNote('b', { title: 'Groceries', content: 'milk and budget beans', tags: ['home'] });
    await seedNote('c', { title: 'Trip', content: 'nothing about money' });
    await seedNote('t', { title: 'Old budget', content: 'budget from last year', deleted_at: NOW });
  }

  it('searches the decrypted text on this device, never asking the server, and marks what matched', async () => {
    await library();
    await show();
    await search('budget');
    expect(textOf(pane().querySelector('.group-label'))).toBe('2 results');
    expect(titles()).toEqual(['Budget', 'Groceries']);
    expect(textOf(row('Groceries').querySelector('.row-excerpt mark'))).toBe('budget');
    // The search went by the notes' text: its words went nowhere.
    expect(server.log.some((r) => JSON.stringify(r.body ?? '').includes('budget') || r.query.toString().includes('budget'))).toBe(false);
  });

  it('in the trash, searches the trash', async () => {
    await library();
    await setApp({ filter: { kind: 'trash' } });
    await show();
    expect(searchBox().getAttribute('placeholder')).toBe('Search trash');
    await search('budget');
    expect(titles()).toEqual(['Old budget']);
  });

  it('lists up to 500 matches, a page at a time, and says when there are more', async () => {
    await listNotes(Array.from({ length: 501 }, (_, i) => metaFor(`m${i}`, { title: `Match ${i}`, pinned: i < 120 })));
    await show();
    await search('is:pinned');
    expect(textOf(pane().querySelector('.group-label'))).toBe('120 results');
    expect(rows()).toHaveLength(40);
    await click(byRole('button', /^Show more \(80 more notes\)/));
    expect(rows()).toHaveLength(120);
    await search('-is:journal');
    expect(textOf(pane().querySelector('.group-label'))).toBe('500+ results');
  });

  it('opens what it found at the match, keeping the words out of the address', async () => {
    await library();
    await show();
    await search('beans');
    await click(row('Groceries'));
    expect(state()).toMatchObject({ noteId: 'b', anchor: '?beans' });
    expect(location.href).not.toContain('beans');
  });

  it('a tag’s list has the notes of the tags under it, as searching for it does', async () => {
    await seedNote('w', { title: 'Work', tags: ['work'] });
    await seedNote('x', { title: 'Client', tags: ['Work/clients', 'work/calls'] });
    await seedNote('y', { title: 'Shop', tags: ['workshop'] });
    await setApp({ filter: { kind: 'tag', tag: 'work' } });
    await show();
    expect(titles().sort()).toEqual(['Client', 'Work']);
    const { tagCounts } = await import('../../src/lib/titles');
    expect(Object.fromEntries(tagCounts(state().notes).map((t) => [t.tag, t.count]))).toEqual({ work: 2, 'Work/clients': 1, 'work/calls': 1, workshop: 1 });
  });

  it('waits for two characters before searching', async () => {
    await library();
    await show();
    await search('b');
    expect(pane().querySelector('.group-label')!.textContent).not.toMatch(/result/);
    expect(rows()).toHaveLength(3);
  });

  it('narrows a search with filters, and lists every match of a filter on its own', async () => {
    await library();
    await show();
    await search('budget tag:home');
    expect(titles()).toEqual(['Groceries']);
    await search('in:Projects');
    expect(titles()).toEqual(['Budget']);
    await search('budget -beans');
    expect(titles()).toEqual(['Budget']);
  });

  it('shows a search result like any row: its tags, tasks and pin', async () => {
    await library();
    await seedNote('d', { title: 'Budget chores', content: 'budget sweep', tags: ['home'], pinned: true, info: { t: [1, 2] } });
    await show();
    await search('budget');
    const r = row('Budget chores');
    expect(textOf(r.querySelector('.row-tag'))).toBe('#home');
    expect(textOf(r.querySelector('.row-badge'))).toBe('1/2');
    expect(r.querySelector('[aria-label="Pinned"]')).not.toBeNull();
  });

  it('says when nothing matches, with how to narrow a search', async () => {
    await library();
    await show();
    await search('zebra');
    expect(textOf(pane().querySelector('.group-label'))).toBe('Search results');
    expect(queryByText('Nothing matches “zebra”')).not.toBeNull();
    expect(textOf(pane().querySelector('.empty-state-body'))).toContain('across every note');
  });

  it('opens a result on a click', async () => {
    await library();
    await show();
    await search('budget');
    await click(row('Groceries'));
    expect(state().noteId).toBe('b');
  });

  it('clears the search with Escape or its clear button, and when another view is picked', async () => {
    await library();
    await show();
    await search('budget');
    await press('Escape', {}, searchBox());
    expect(searchBox().value).toBe('');
    expect(rows()).toHaveLength(3);
    await search('budget');
    await click(byRole('button', 'Clear search'));
    expect(searchBox().value).toBe('');
    await search('budget');
    await setApp({ filter: { kind: 'pinned' } });
    await settle();
    expect(searchBox().value).toBe('');
  });

  it('marks the open note among the results, as in the ordinary list', async () => {
    await library();
    await show();
    h.store.openNote('b');
    await search('budget');
    expect(row('Groceries').classList.contains('is-active')).toBe(true);
    expect(row('Groceries').getAttribute('aria-current')).toBe('page');
  });

  it('drops a result once that note is trashed from its menu', async () => {
    await library();
    await show();
    await search('budget');
    await contextMenu(row('Budget'));
    await chooseMenuItem('Move to trash');
    expect(titles()).toEqual(['Groceries']);
    expect(textOf(pane().querySelector('.group-label'))).toBe('1 result');
  });

  it('searches every note while a folder is open', async () => {
    await library();
    await setApp({ filter: { kind: 'folder', id: 'p' } });
    await show();
    expect(searchBox().getAttribute('aria-label')).toBe('Search all notes');
    await search('budget');
    expect(titles()).toEqual(['Budget', 'Groceries']);
  });

  it('drops a search cleared while it was on its way: nothing found for words no longer in the box', async () => {
    await seedNote('a', { title: 'Alpha' });
    await seedNote('b', { title: 'Beta' });
    let giveUp = () => undefined as void;
    server.intercept = (req) =>
      req.path === '/api/notes/batch'
        ? new Promise<Response>((_, reject) => {
            giveUp = () => reject(new TypeError('Failed to fetch'));
          })
        : undefined;
    await show();
    await type(searchBox(), 'al');
    // Past the typing pause: the search is fetching the notes' text (with the library's own catching up, maybe).
    await act(async () => new Promise((r) => setTimeout(r, 260)));
    expect(server.requests('POST', '/api/notes/batch').length).toBeGreaterThan(0);
    await type(searchBox(), '');
    await act(async () => giveUp());
    await settle(30);
    expect(textOf(pane())).not.toMatch(/result/);
    expect(titles().sort()).toEqual(['Alpha', 'Beta']);
    expect(pane().querySelector('[role="progressbar"]')).toBeNull();
  });

  it('falls back to matching titles and previews when the notes’ text can’t be fetched', async () => {
    await seedNote('a', { title: 'Budget plan' });
    await seedNote('b', { title: 'Other', excerpt: 'about the budget' });
    await seedNote('c', { title: 'Nothing' });
    server.intercept = (req) => (req.path === '/api/notes/batch' ? Promise.reject(new TypeError('Failed to fetch')) : undefined);
    await show();
    await search('budget');
    expect(titles().sort()).toEqual(['Budget plan', 'Other']);
  });
});

describe('choosing several notes', () => {
  async function five() {
    await seedFolder('p', 'Projects');
    for (let i = 1; i <= 5; i++) await seedNote(`n${i}`, { title: `Note ${i}`, updated_at: NOW - i * 1000, tags: i === 1 ? ['work'] : [] });
    await show();
  }
  const count = () => textOf(bulkBar()?.querySelector('.bulk-count'));

  it('chooses a note on Ctrl/⌘ click instead of opening it', async () => {
    await five();
    await click(row('Note 2'), { ctrlKey: true });
    expect(state().noteId).toBeNull();
    expect(count()).toBe('1 selected');
    expect(row('Note 2').classList.contains('is-selected')).toBe(true);
    await click(row('Note 4'), { metaKey: true });
    expect(count()).toBe('2 selected');
    // Again lets it go.
    await click(row('Note 2'), { ctrlKey: true });
    expect(count()).toBe('1 selected');
  });

  it('chooses a run with Shift click', async () => {
    await five();
    await click(row('Note 2'), { ctrlKey: true });
    await click(row('Note 4'), { shiftKey: true });
    expect(count()).toBe('3 selected');
    expect(rows().filter((r) => r.classList.contains('is-selected')).map((r) => textOf(r.querySelector('.row-title')))).toEqual(['Note 2', 'Note 3', 'Note 4']);
  });

  it('picks with a plain click while choosing, and opens nothing', async () => {
    await five();
    await click(row('Note 1'), { ctrlKey: true });
    await click(row('Note 3'));
    expect(count()).toBe('2 selected');
    expect(state().noteId).toBeNull();
  });

  it('chooses every note shown with Ctrl/⌘ A in the list, or the All button', async () => {
    await five();
    await focus(row('Note 1'));
    const ev = await press('a', { ctrlKey: true });
    expect(ev.defaultPrevented).toBe(true);
    expect(count()).toBe('5 selected');
    expect(queryByRole('button', 'All', bulkBar()!)).toBeNull();
    await click(byRole('button', 'Done choosing (Esc)'));
    await click(row('Note 1'), { ctrlKey: true });
    await click(byRole('button', 'All', bulkBar()!));
    expect(count()).toBe('5 selected');
  });

  it('lets the choice go with Esc, bringing the search box back', async () => {
    await five();
    await click(row('Note 1'), { ctrlKey: true });
    expect(searchBox()).toBeNull();
    const ev = await press('Escape', {}, document.body);
    expect(ev.defaultPrevented).toBe(true);
    expect(bulkBar()).toBeNull();
    expect(searchBox()).not.toBeNull();
    expect(rows().some((r) => r.classList.contains('is-selected'))).toBe(false);
  });

  it('chooses with taps after Select notes (for phones), starting from none', async () => {
    await five();
    await click(byRole('button', 'View options'));
    await chooseMenuItem('Select notes');
    expect(count()).toBe('Choose notes');
    expect(byRole('button', 'Move to trash', bulkBar()!).hasAttribute('disabled')).toBe(true);
    await click(row('Note 5'));
    expect(count()).toBe('1 selected');
    expect(state().noteId).toBeNull();
  });

  it('tells screen readers which notes are chosen', async () => {
    await five();
    await click(row('Note 2'), { ctrlKey: true });
    // Rows stay links (a tick box inside one would be a control inside a control): the state is in
    // what's read out, and no aria-selected, which links don't support.
    const said = (title: string) => (row(title).textContent ?? '').replace(/\s+/g, ' ');
    expect(said('Note 2')).toContain(', chosen');
    expect(said('Note 1')).toContain(', not chosen');
    expect(row('Note 2').hasAttribute('aria-selected')).toBe(false);
    expect(row('Note 2').querySelector('.sr-only')).not.toBeNull();
  });

  it('moves the chosen notes to a folder, says so, and lets them go', async () => {
    await five();
    await click(row('Note 1'), { ctrlKey: true });
    await click(row('Note 2'), { ctrlKey: true });
    await click(byRole('button', 'Move to folder'));
    expect(menuLabels()).toEqual(['No folder', 'Projects', 'New folder…']);
    await chooseMenuItem('Projects');
    expect([state().notes.n1.folder_id, state().notes.n2.folder_id]).toEqual(['p', 'p']);
    expect(toasts(h.store).at(-1)).toBe('Moved 2 notes to Projects');
    expect(bulkBar()).toBeNull();
  });

  it('pins the chosen notes together, then unpins them', async () => {
    await five();
    await click(row('Note 1'), { ctrlKey: true });
    await click(row('Note 2'), { ctrlKey: true });
    await click(byRole('button', 'Pin to top'));
    await settle();
    expect([state().notes.n1.pinned, state().notes.n2.pinned]).toEqual([true, true]);
    const unpin = byRole('button', 'Unpin', bulkBar()!);
    expect(unpin.getAttribute('aria-pressed')).toBe('true');
    await click(unpin);
    await settle();
    expect([state().notes.n1.pinned, state().notes.n2.pinned]).toEqual([false, false]);
  });

  it('moves the chosen notes to the trash with Undo', async () => {
    await five();
    await click(row('Note 1'), { ctrlKey: true });
    await click(row('Note 2'), { ctrlKey: true });
    await click(byRole('button', 'Move to trash', bulkBar()!));
    await settle();
    expect(titles()).toEqual(['Note 3', 'Note 4', 'Note 5']);
    expect(toasts(h.store).at(-1)).toBe('Moved 2 notes to the trash');
    expect(bulkBar()).toBeNull();
    state().toasts.at(-1)!.action!.run();
    await settle();
    expect(rows()).toHaveLength(5);
  });

  it('acts on every chosen note from a right-click on one of them', async () => {
    await five();
    await click(row('Note 1'), { ctrlKey: true });
    await click(row('Note 2'), { ctrlKey: true });
    await contextMenu(row('Note 2'));
    expect(textOf(openMenu().querySelector('.menu-heading'))).toBe('2 notes');
    await chooseMenuItem('Pin to top');
    expect([state().notes.n1.pinned, state().notes.n2.pinned]).toEqual([true, true]);
    // A right-click on a note that isn't chosen is about that note alone.
    await contextMenu(row('Note 5'));
    expect(menuLabels()[0]).toBe('Pin to top');
    expect(openMenu().querySelector('.menu-heading')).toBeNull();
  });

  it('drags every chosen note together, or just the one dragged otherwise', async () => {
    await five();
    let dt = dataTransfer();
    await drag('dragstart', row('Note 3'), dt);
    expect(dt.getData('application/x-kb-note')).toBe('n3');
    expect(dt.getData('text/uri-list')).toBe(`${location.origin}/note/n3`);
    await click(row('Note 1'), { ctrlKey: true });
    await click(row('Note 2'), { ctrlKey: true });
    dt = dataTransfer();
    await drag('dragstart', row('Note 2'), dt);
    expect(dt.getData('application/x-kb-note').split(',').sort()).toEqual(['n1', 'n2']);
    dt = dataTransfer();
    await drag('dragstart', row('Note 4'), dt);
    expect(dt.getData('application/x-kb-note')).toBe('n4');
  });

  it('moves the chosen notes when they’re dragged onto a folder in the sidebar', async () => {
    const { Sidebar } = await import('../../src/components/Sidebar');
    await seedFolder('p', 'Projects');
    for (let i = 1; i <= 3; i++) await seedNote(`n${i}`, { title: `Note ${i}`, updated_at: NOW - i * 1000 });
    await render(
      <>
        <Sidebar />
        <NoteList />
      </>,
    );
    await click(row('Note 1'), { ctrlKey: true });
    await click(row('Note 3'), { ctrlKey: true });
    const dt = dataTransfer();
    await drag('dragstart', row('Note 3'), dt);
    const folder = document.querySelector('nav .nav-row')!;
    expect((await drag('dragover', folder, dt)).defaultPrevented).toBe(true);
    await drag('drop', folder, dt);
    await settle();
    expect([state().notes.n1.folder_id, state().notes.n2.folder_id, state().notes.n3.folder_id]).toEqual(['p', null, 'p']);
    expect([server.rows.get('n1')!.folder_id, server.rows.get('n3')!.folder_id]).toEqual(['p', 'p']);
  });

  it('stops counting a chosen note that leaves the list', async () => {
    await five();
    await click(row('Note 1'), { ctrlKey: true });
    await click(row('Note 2'), { ctrlKey: true });
    await setApp((s: any) => ({ notes: { ...s.notes, n2: { ...s.notes.n2, deleted_at: NOW } } }));
    expect(count()).toBe('1 selected');
  });

  it('restores or deletes chosen notes in the trash, asking before deleting', async () => {
    await seedNote('t1', { title: 'Gone 1', deleted_at: NOW - 1000 });
    await seedNote('t2', { title: 'Gone 2', deleted_at: NOW - 2000 });
    await seedNote('t3', { title: 'Gone 3', deleted_at: NOW - 3000 });
    await setApp({ filter: { kind: 'trash' } });
    await show();
    await click(byRole('button', 'Select notes'));
    await click(row('Gone 1'));
    await click(byRole('button', 'Restore', bulkBar()!));
    await settle();
    expect(titles()).toEqual(['Gone 2', 'Gone 3']);
    await click(byRole('button', 'Select notes'));
    await click(row('Gone 2'));
    await click(row('Gone 3'));
    await click(byRole('button', 'Delete forever', bulkBar()!));
    expect(pendingDialog(h.store)).toMatchObject({ title: 'Delete 2 notes forever?' });
    await answerDialog(h.store, true);
    expect(rows()).toHaveLength(0);
    expect(server.rows.has('t2') || server.rows.has('t3')).toBe(false);
    expect(server.rows.has('t1')).toBe(true);
  });

  it('starts again in another view', async () => {
    await five();
    await click(row('Note 1'), { ctrlKey: true });
    await setApp({ filter: { kind: 'pinned' } });
    expect(bulkBar()).toBeNull();
  });
});

describe('accessibility basics', () => {
  it('labels the search box and every button', async () => {
    await seedNote('a', { title: 'Plan' });
    await show();
    expect(searchBox().getAttribute('aria-label')).toBe('Search all notes');
    for (const b of allByRole('button', undefined, pane())) expect(b.getAttribute('aria-label') ?? textOf(b), b.outerHTML.slice(0, 80)).not.toBe('');
    await click(row('Plan'), { ctrlKey: true });
    for (const b of allByRole('button', undefined, bulkBar()!)) expect(b.getAttribute('aria-label') ?? textOf(b)).not.toBe('');
    expect(bulkBar()!.querySelector('.bulk-count')!.getAttribute('aria-live')).toBe('polite');
  });

  it('labels each section of the list after its group', async () => {
    await seedNote('a', { title: 'Plan', pinned: true });
    await seedNote('b', { title: 'Other' });
    await show();
    // Groups, not landmarks: Home has a Pinned region of its own.
    expect(Array.from(pane().querySelectorAll('.group')).map((g) => [g.getAttribute('role'), g.getAttribute('aria-label')])).toEqual([
      ['group', 'Pinned'],
      ['group', 'Today'],
    ]);
  });

  it('gives focus to the menu it opens from the keyboard', async () => {
    await show();
    await focus(byRole('button', 'View options'));
    await click(byRole('button', 'View options'));
    await new Promise((r) => requestAnimationFrame(r));
    await settle(2);
    expect(focused()).toMatch(/Last edited/);
  });
});

describe('opening a note sooner', () => {
  const fetched = () => server.requests('GET', /^\/api\/notes\/[^/]+$/).map((r) => r.path);
  const pointer = (el: Element, type: string, pointerType: string) =>
    act(async () => void el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType, isPrimary: true, relatedTarget: document.body })));

  it('fetches a note the mouse rests on, so a click opens it at once', async () => {
    await seedNote('a', { title: 'Alpha', content: 'alpha text' });
    await show();
    await pointer(row('Alpha'), 'pointerover', 'mouse');
    await wait(150);
    await settle(30);
    expect(fetched()).toEqual(['/api/notes/a']);
    expect(h.store.noteCache.get('a')?.content).toBe('alpha text');
    // Pressed next: already here, not asked for again.
    await pointer(row('Alpha'), 'pointerdown', 'mouse');
    await settle(30);
    expect(fetched()).toEqual(['/api/notes/a']);
  });

  it('asks the server nothing for a row a finger lands on: it may be the start of a scroll', async () => {
    await seedNote('b', { title: 'Beta', content: 'beta text' });
    await show();
    await pointer(row('Beta'), 'pointerdown', 'touch');
    await wait(150);
    await settle(30);
    expect(fetched()).toEqual([]);
  });

  it('leaves a row the mouse only passes over', async () => {
    await seedNote('c', { title: 'Gamma' });
    await show();
    await pointer(row('Gamma'), 'pointerover', 'mouse');
    await pointer(row('Gamma'), 'pointerout', 'mouse');
    await wait(150);
    await settle(30);
    expect(fetched()).toEqual([]);
  });
});

describe('in a folder', () => {
  beforeEach(async () => {
    await seedFolder('w', 'Work');
    await seedFolder('c', 'Clients', 'w');
    await seedFolder('p', 'Projects', 'w');
    await seedFolder('a', 'Acme', 'c');
    await seedNote('n', { title: 'Renewal', folder_id: 'c' });
  });
  const nearby = () => document.querySelector<HTMLElement>('nav[aria-label="Folders nearby"]');
  const chips = () => Array.from(nearby()?.querySelectorAll('button') ?? []).map((b) => textOf(b));

  it('shows the folder it’s in and those in it, to go on to without the sidebar', async () => {
    await setApp({ filter: { kind: 'folder', id: 'c' } });
    await show();
    expect(chips()).toEqual(['Up to Work', 'Acme']);
    await focus(byRole('button', 'Acme'));
    await click(byRole('button', 'Acme'));
    expect(state().filter).toEqual({ kind: 'folder', id: 'a' });
    expect(chips()).toEqual(['Up to Clients']);
    // The one pressed is gone from the row: the keyboard is still in it.
    await vi.waitFor(() => expect(document.activeElement).toBe(byRole('button', 'Up to Clients')), { timeout: 10_000 });
    await click(byRole('button', 'Up to Clients'));
    await click(byRole('button', 'Up to Work'));
    expect(chips()).toEqual(['Clients', 'Projects']);
  });

  it('shows none in a folder by itself, in other views, or while searching or choosing', async () => {
    await seedFolder('r', 'Reading');
    await setApp({ filter: { kind: 'folder', id: 'r' } });
    await show();
    expect(nearby()).toBeNull();
    await setApp({ filter: { kind: 'all' } });
    expect(nearby()).toBeNull();
    await setApp({ filter: { kind: 'folder', id: 'w' } });
    expect(nearby()).not.toBeNull();
    await type(searchBox(), 'ren');
    expect(nearby()).toBeNull();
    await type(searchBox(), '');
    await click(row('Renewal'), { ctrlKey: true });
    expect(nearby()).toBeNull();
  });

  it('can move a note to any folder: however deep, and one whose own folder is missing', async () => {
    let parent = 'a';
    for (let i = 1; i <= 8; i++) {
      await seedFolder(`d${i}`, `Deep ${i}`, parent);
      parent = `d${i}`;
    }
    await seedFolder('o', 'Orphan', 'gone');
    await show();
    await contextMenu(row('Renewal'));
    await chooseMenuItem('Move to folder…');
    expect(menuLabels()).toContain('Deep 8');
    expect(menuLabels()).toContain('Orphan');
  });

  it('has the folder’s own menu in its header, as a tag and a saved search have', async () => {
    await setApp({ filter: { kind: 'folder', id: 'c' } });
    await show();
    await click(byRole('button', 'Folder options'));
    expect(menuLabels()).toEqual(['New note here', 'New subfolder', 'Rename', 'Move folder to…', 'Delete folder']);
    await chooseMenuItem('Move folder to…');
    // Not into itself, or the folder in it.
    expect(menuLabels()).toEqual(['Move folder to', 'Top level', 'Work', 'Projects']);
    await chooseMenuItem('Top level');
    expect(state().folders.find((f) => f.id === 'c')?.parent_id).toBeNull();
  });
});

describe('Delete in the list', () => {
  it('puts the note in the trash, with Undo, and the keyboard goes on to the next', async () => {
    for (const n of [1, 2, 3]) await seedNote(`n${n}`, { title: `Note ${n}`, updated_at: NOW - n * 1000 });
    await show();
    await focus(row('Note 2'));
    await press('Delete');
    await settle();
    expect(titles()).toEqual(['Note 1', 'Note 3']);
    expect(document.activeElement).toBe(row('Note 3'));
    expect(toasts(h.store).at(-1)).toBe('Moved to trash');
    // From the last one, to the one before.
    await press('Delete');
    await settle();
    expect(titles()).toEqual(['Note 1']);
    expect(document.activeElement).toBe(row('Note 1'));
  });

  it('held down is the one note, not each the keyboard moves on to', async () => {
    for (const n of [1, 2, 3]) await seedNote(`n${n}`, { title: `Note ${n}`, updated_at: NOW - n * 1000 });
    await show();
    await focus(row('Note 1'));
    await press('Delete');
    for (let i = 0; i < 5; i++) {
      const held = new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true, repeat: true });
      await act(async () => void document.activeElement!.dispatchEvent(held));
      expect(held.defaultPrevented).toBe(true);
    }
    await settle();
    expect(titles()).toEqual(['Note 2', 'Note 3']);
  });

  it('puts every chosen note there', async () => {
    for (const n of [1, 2, 3]) await seedNote(`n${n}`, { title: `Note ${n}`, updated_at: NOW - n * 1000 });
    await show();
    await click(row('Note 1'), { ctrlKey: true });
    await click(row('Note 3'), { ctrlKey: true });
    await focus(row('Note 3'));
    await press('Delete');
    await settle();
    expect(titles()).toEqual(['Note 2']);
    expect(bulkBar()).toBeNull();
  });

  it('is left alone in the trash, with a modifier, and in the search box', async () => {
    await seedNote('a', { title: 'Plan' });
    await seedNote('t', { title: 'Gone', deleted_at: NOW });
    await show();
    await focus(row('Plan'));
    await press('Delete', { ctrlKey: true });
    await focus(searchBox());
    await press('Delete');
    expect(titles()).toEqual(['Plan']);
    await setApp({ filter: { kind: 'trash' } });
    await focus(row('Gone'));
    await press('Delete');
    expect(titles()).toEqual(['Gone']);
    expect(pendingDialog(h.store)).toBeNull();
  });
});
