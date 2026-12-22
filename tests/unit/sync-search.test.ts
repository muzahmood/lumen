// @vitest-environment jsdom
/**
 * Searching (src/lib/search.ts) runs on this device, from the decrypted copy of every note (library.ts),
 * filters and all, and the server never sees the words. Without the text (locked, or the search failed)
 * it falls back to what the note list knows. A search can be cancelled while it waits.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { newMasterKey } from '../../src/lib/crypto';
import { NOW, plainRow, polyfillMatchMedia, sealedRow, standInServer, type Req, type Row } from './cov-helpers';

polyfillMatchMedia();

let apiMod: typeof import('../../src/lib/api');
let store: typeof import('../../src/lib/store');
let search: typeof import('../../src/lib/search');
let e2ee: typeof import('../../src/lib/e2ee');
let key: CryptoKey;

/* --------------------------------------------------- stand-in server --- */

/** Encrypted rows as the server keeps them (for the on-device search). */
let sealedRows: Map<string, Row>;
let log: Req[];

/** A note in this device's list; with encryption on, also its ciphertext on the server. */
async function note(id: string, init: Partial<Row> = {}) {
  const { enc: _e, ...n } = plainRow(id, { title: id, ...init });
  const { content, ...meta } = n;
  store.upsertMeta({ ...meta, excerpt: n.excerpt || content.slice(0, 60) });
  if (apiMod.currentCodec()) sealedRows.set(id, await sealedRow(key, id, n));
  return n;
}

const ids = (hits: Array<{ id: string }>) => hits.map((h) => h.id);

function unlock() {
  apiMod.setCodec(e2ee.createCodec(key));
}

beforeAll(async () => {
  key = await newMasterKey();
});

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('BroadcastChannel', undefined);
  const server = standInServer();
  ({ rows: sealedRows, log } = server);
  localStorage.clear();
  vi.resetModules();
  apiMod = await import('../../src/lib/api');
  store = await import('../../src/lib/store');
  search = await import('../../src/lib/search');
  e2ee = await import('../../src/lib/e2ee');
  store.useApp.setState({
    status: 'ready',
    folders: [
      { id: 'proj', parent_id: null, name: 'Projects', sort: 0, created_at: NOW, updated_at: NOW },
      { id: 'clients', parent_id: 'proj', name: 'Clients', sort: 0, created_at: NOW, updated_at: NOW },
      { id: 'home', parent_id: null, name: 'Home stuff', sort: 0, created_at: NOW, updated_at: NOW },
    ],
  });
});

afterEach(() => {
  apiMod.setCodec(null);
  store.useApp.setState({ status: 'loading', notes: {} });
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------------ tests --- */

describe('without the notes’ text (locked)', () => {
  it('asks nothing for an empty query, or one of punctuation alone', async () => {
    expect(await search.searchNotes('')).toEqual([]);
    expect(await search.searchNotes('  - & ')).toEqual([]);
    expect(log).toEqual([]);
  });

  it('answers a query of filters alone from the note list, newest first', async () => {
    await note('old', { folder_id: 'proj', pinned: true, updated_at: NOW - 10 });
    await note('new', { folder_id: 'clients', pinned: true, updated_at: NOW });
    await note('loose', { pinned: true });
    await note('trashed', { folder_id: 'proj', pinned: true, deleted_at: NOW });
    await note('unpinned', { folder_id: 'proj' });
    expect(ids(await search.searchNotes('in:Projects is:pinned'))).toEqual(['new', 'old']);
    expect(ids(await search.searchNotes('in:Projects/Clients'))).toEqual(['new']);
    expect(ids(await search.searchNotes('in:"Home stuff"'))).toEqual([]);
    expect(ids(await search.searchNotes('is:pinned -in:Projects'))).toEqual(['loose']);
  });

  it('leaves words out from the titles, tags and previews it knows', async () => {
    await note('a', { title: 'Draft budget', tags: ['work'] });
    await note('b', { title: 'Budget', tags: ['work'], excerpt: 'final' });
    await note('c', { title: 'Plan', tags: ['work', 'draft'] });
    expect(ids(await search.searchNotes('tag:work -draft'))).toEqual(['b']);
  });

  it('leaves out with - only notes with a word starting with it, as a search for that word would find', async () => {
    await note('a', { title: 'Start here', tags: ['work'] });
    await note('b', { title: 'Art supplies', tags: ['work'] });
    expect(ids(await search.searchNotes('tag:work -art'))).toEqual(['a']);
  });

  it('searches words only where the filters let it', async () => {
    await note('in', { title: 'Budget plan', folder_id: 'clients', tags: ['money'], updated_at: NOW - 2 });
    await note('other', { title: 'Other', folder_id: 'clients', tags: ['money'], excerpt: 'about the budget', updated_at: NOW - 1 });
    await note('out', { title: 'Budget too', folder_id: 'home', tags: ['money'] });
    await note('untagged', { title: 'Budget again', folder_id: 'clients', updated_at: NOW - 3 });
    await note('unrelated', { title: 'Plan', folder_id: 'clients', tags: ['money'] });
    expect(ids(await search.searchNotes('budget in:Clients'))).toEqual(['other', 'in', 'untagged']);
    expect(ids(await search.searchNotes('tag:money budget in:Clients'))).toEqual(['other', 'in']);
    expect(ids(await search.searchNotes('tag:money "budget plan" in:Clients'))).toEqual(['in']);
  });

  it('finds notes with open or done tasks, images, drawings and diagrams from what the list knows', async () => {
    await note('open', { info: { t: [1, 3] } });
    await note('done', { info: { t: [2, 2] } });
    await note('pic', { info: { th: '/api/files/abcdef/x.png' } });
    await note('drawn', { info: { dr: 1 } });
    await note('chart', { info: { d: 2 } });
    expect(ids(await search.searchNotes('has:task')).sort()).toEqual(['open']);
    expect(ids(await search.searchNotes('has:done')).sort()).toEqual(['done', 'open']);
    expect(ids(await search.searchNotes('has:image'))).toEqual(['pic']);
    expect(ids(await search.searchNotes('has:drawing'))).toEqual(['drawn']);
    expect(ids(await search.searchNotes('has:diagrams'))).toEqual(['chart']);
  });
});

describe('unlocked', () => {
  it('is searched on this device: the server never sees the words', async () => {
    unlock();
    await note('a', { title: 'Groceries', content: 'buy oat milk and bread' });
    await note('b', { title: 'Work', content: 'quarterly budget review' });
    const hits = await search.searchNotes('milk');
    expect(ids(hits)).toEqual(['a']);
    expect(hits[0].snippet).toContain('\u0001milk\u0002');
    expect(JSON.stringify(log)).not.toContain('milk');
  });

  it('falls back to titles and previews when the search itself fails (the day’s allowance used up, say)', async () => {
    unlock();
    await note('a', { title: 'Budget plan' });
    await note('b', { title: 'Other' });
    vi.spyOn(apiMod.currentCodec()!, 'search').mockRejectedValue(Object.assign(new Error('Daily limit reached'), { status: 429 }));
    expect(ids(await search.searchNotes('budget'))).toEqual(['a']);
  });

  it('finds words at the start of words in the text, every word, ranking title matches first', async () => {
    unlock();
    await note('body', { title: 'Notes', content: 'the budget for next year' });
    await note('title', { title: 'Budget', content: 'numbers for next year' });
    await note('half', { title: 'Other', content: 'budget only' });
    expect(ids(await search.searchNotes('budg year'))).toEqual(['title', 'body']);
    expect(ids(await search.searchNotes('udget'))).toEqual([]);
  });

  it('matches "exact words" as whole words in order, across line breaks', async () => {
    unlock();
    await note('a', { content: 'plans for next\nquarter here' });
    await note('b', { content: 'next quarterly report' });
    expect(ids(await search.searchNotes('"next quarter"'))).toEqual(['a']);
  });

  it('leaves out notes with a word after -, read from their full text, as the start of a word', async () => {
    unlock();
    await note('a', { content: 'budget, still a draft in the body' });
    await note('b', { content: 'budget, final' });
    await note('c', { content: 'budget for the redraft' });
    expect(ids(await search.searchNotes('budget -draft')).sort()).toEqual(['b', 'c']);
    expect(ids(await search.searchNotes('budget -"still a draft"')).sort()).toEqual(['b', 'c']);
  });

  it('applies filters on this device, and leaves out the trash', async () => {
    unlock();
    await note('w', { tags: ['work'], content: 'budget', folder_id: 'clients' });
    await note('h', { tags: ['home'], content: 'budget', folder_id: 'clients' });
    await note('t', { tags: ['work'], content: 'budget', deleted_at: NOW });
    await note('x', { tags: ['work'], content: 'budget', folder_id: 'home' });
    expect(ids(await search.searchNotes('budget tag:work')).sort()).toEqual(['w', 'x']);
    expect(ids(await search.searchNotes('budget tag:work in:Clients'))).toEqual(['w']);
  });

  it('lists a query of filters alone from the note list without reading any note’s text', async () => {
    unlock();
    await note('a', { pinned: true, updated_at: NOW - 5 });
    await note('b', { pinned: true, updated_at: NOW });
    await note('c');
    expect(ids(await search.searchNotes('is:pinned'))).toEqual(['b', 'a']);
    expect(log).toEqual([]);
  });

  it('falls back to the preview of a note whose text can’t be read', async () => {
    unlock();
    await note('a', { content: 'ok' });
    await note('bad', { excerpt: 'preview mentions zebra' });
    sealedRows.get('bad')!.content = 'e1:not-really-ciphertext';
    expect(ids(await search.searchNotes('zebra'))).toEqual(['bad']);
  });

  it('can be cancelled: a cancelled search gives no results', async () => {
    unlock();
    await note('a', { content: 'budget' });
    const ctl = new AbortController();
    const pending = search.searchNotes('budget', { signal: ctl.signal });
    ctl.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('keeps to the limit', async () => {
    unlock();
    for (let i = 0; i < 5; i++) await note(`n${i}`, { content: 'common word', updated_at: NOW + i });
    expect(ids(await search.searchNotes('common', { limit: 2 }))).toEqual(['n4', 'n3']);
  });
});
