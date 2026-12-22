// @vitest-environment jsdom
/**
 * Above a journal entry (src/components/JournalNav.tsx), as the README describes it: the entries before
 * and after it, and any day picked from a date box, which opens or starts that day's entry.
 * Entries are notes titled with their date and tagged #journal (or kept in the journal's folder).
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  answerDialog,
  boot,
  byRole,
  click,
  NOW,
  pendingDialog,
  render,
  seedFolder,
  seedNote,
  server,
  settle,
  teardown,
  textOf,
  type Booted,
} from './ui-shell-helpers';

let h: Booted;
let JournalNav: typeof import('../../src/components/JournalNav').JournalNav;

beforeEach(async () => {
  // Today is Tuesday 2026-11-17.
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  h = await boot();
  ({ JournalNav } = await import('../../src/components/JournalNav'));
});
afterEach(teardown);

const state = () => h.store.useApp.getState();
const day = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
};
/** Dates as the bar writes them, in this computer's language. */
const long = (iso: string) => day(iso).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const short = (iso: string) => day(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const bar = () => document.querySelector('.journal-nav');

async function journal() {
  await seedFolder('j', 'Journal');
  await seedNote('e10', { title: '2026-11-10', tags: ['journal'], folder_id: 'j' });
  await seedNote('e12', { title: '2026-11-12', tags: ['journal'], folder_id: 'j' });
  await seedNote('e15', { title: '2026-11-15', tags: ['journal'], folder_id: 'j' });
  h.store.useApp.setState({ lastSync: Date.now() });
}
async function showFor(id: string) {
  const note = state().notes[id];
  return render(<JournalNav note={note} />);
}

describe('the bar above an entry', () => {
  it('isn’t there for a note that isn’t a journal entry', async () => {
    await journal();
    await seedNote('plain', { title: 'Shopping', tags: ['journal'] });
    await seedNote('dated', { title: '2026-11-11' });
    await showFor('plain');
    await showFor('dated');
    expect(bar()).toBeNull();
  });

  it('counts a dated note in the journal’s folder as an entry, tag or not', async () => {
    await journal();
    await seedNote('e13', { title: '2026-11-13', folder_id: 'j' });
    await showFor('e12');
    expect(byRole('button', `${short('2026-11-13')}: next entry, ${long('2026-11-13')}`)).toBeTruthy();
  });

  it('shows the entry’s date and steps to the entries before and after it', async () => {
    await journal();
    await showFor('e12');
    expect(textOf(byRole('button', `${long('2026-11-12')}: pick a date`))).toBe(long('2026-11-12'));
    const prev = byRole('button', `${short('2026-11-10')}: previous entry, ${long('2026-11-10')}`);
    const next = byRole('button', `${short('2026-11-15')}: next entry, ${long('2026-11-15')}`);
    expect(textOf(prev)).toBe(short('2026-11-10'));
    expect(textOf(next)).toBe(short('2026-11-15'));
    await click(prev);
    await settle();
    expect(state().noteId).toBe('e10');
    await click(next);
    await settle();
    expect(state().noteId).toBe('e15');
    expect(server.requests('POST', '/api/notes')).toHaveLength(0);
  });

  it('has nothing earlier before the first entry', async () => {
    await journal();
    await showFor('e10');
    const prev = byRole('button', 'No earlier entry');
    expect(prev.hasAttribute('disabled')).toBe(true);
  });

  it('goes on to today, starting its entry beside the others, past the last entry', async () => {
    await journal();
    await showFor('e15');
    const forward = byRole('button', `Today, ${long('2026-11-17')}`);
    expect(textOf(forward)).toBe('Today');
    await click(forward);
    await settle(40);
    const made = state().notes[state().noteId!];
    expect(made).toMatchObject({ title: '2026-11-17', tags: ['journal'], folder_id: 'j' });
  });

  it('has nothing later on today’s entry', async () => {
    await journal();
    await seedNote('e17', { title: '2026-11-17', tags: ['journal'], folder_id: 'j' });
    await showFor('e17');
    expect(byRole('button', 'No later entry').hasAttribute('disabled')).toBe(true);
  });

  it('follows entries added or trashed elsewhere', async () => {
    await journal();
    await showFor('e12');
    await seedNote('e14', { title: '2026-11-14', tags: ['journal'], folder_id: 'j' });
    expect(byRole('button', `${short('2026-11-14')}: next entry, ${long('2026-11-14')}`)).toBeTruthy();
    await seedNote('e10', { title: '2026-11-10', tags: ['journal'], folder_id: 'j', deleted_at: NOW });
    expect(byRole('button', 'No earlier entry')).toBeTruthy();
  });
});

describe('picking a date', () => {
  async function pick(iso: string | null) {
    await journal();
    await showFor('e12');
    await click(byRole('button', `${long('2026-11-12')}: pick a date`));
    expect(pendingDialog(h.store)).toMatchObject({ kind: 'prompt', date: true, initial: '2026-11-12' });
    await answerDialog(h.store, iso);
    await settle(40);
  }

  it('opens the entry of a day that has one', async () => {
    await pick('2026-11-15');
    expect(state().noteId).toBe('e15');
    expect(server.requests('POST', '/api/notes')).toHaveLength(0);
  });

  it('starts an entry for a day without one', async () => {
    await pick('2026-11-03');
    expect(state().notes[state().noteId!]).toMatchObject({ title: '2026-11-03', tags: ['journal'], folder_id: 'j' });
  });

  it('does nothing when cancelled', async () => {
    await pick(null);
    expect(state().noteId).not.toBe('e15');
    expect(server.requests('POST', '/api/notes')).toHaveLength(0);
  });
});
