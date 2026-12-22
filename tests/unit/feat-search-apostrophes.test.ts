// @vitest-environment jsdom
/**
 * Apostrophes in an encrypted library's search (fold in src/lib/e2ee.ts): phones and word processors
 * type ’ for ', so "don't" has to find "don’t" (and the other way round), as the server's search does
 * for a library that isn't encrypted. Run on this device, from the decrypted copy of every note.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptText, newMasterKey } from '../../src/lib/crypto';

window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;

const NOW = 1_700_000_000_000;

let apiMod: typeof import('../../src/lib/api');
let store: typeof import('../../src/lib/store');
let search: typeof import('../../src/lib/search');
let e2ee: typeof import('../../src/lib/e2ee');
let key: CryptoKey;

/** Encrypted rows as the server keeps them. */
const rows = new Map<string, Record<string, unknown>>();
const at = (id: string, f: string) => `lumen/1/note/${id}/${f}`;

async function fakeFetch(input: string, init: RequestInit = {}) {
  const url = new URL(input, 'http://localhost');
  if (url.pathname === '/api/notes/batch') {
    const ids = (JSON.parse(String(init.body)) as { ids: string[] }).ids;
    return new Response(JSON.stringify({ notes: ids.filter((id) => rows.has(id)).map((id) => rows.get(id)) }), { headers: { 'content-type': 'application/json' } });
  }
  return new Response(JSON.stringify({ error: 'no_route', message: 'No such route.' }), { status: 404, headers: { 'content-type': 'application/json' } });
}

/** A note in this device's list, encrypted on the server. */
async function note(id: string, title: string, content: string) {
  const meta = { id, folder_id: null, title, excerpt: content.slice(0, 60), info: {}, tags: [], pinned: false, version: 1, created_at: NOW, updated_at: NOW, deleted_at: null };
  store.upsertMeta(meta);
  rows.set(id, {
    ...meta,
    title: '',
    enc: true,
    kgen: 0,
    content: await encryptText(key, content, at(id, 'content')),
    sealed: {
      t: await encryptText(key, title, at(id, 'title')),
      g: await encryptText(key, '[]', at(id, 'tags')),
      p: await encryptText(key, JSON.stringify({ v: 6, e: meta.excerpt, i: {}, l: { n: [], w: [] } }), at(id, 'preview')),
    },
  });
}

const ids = (hits: Array<{ id: string }>) => hits.map((h) => h.id).sort();

beforeAll(async () => {
  key = await newMasterKey();
});

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('fetch', fakeFetch);
  localStorage.clear();
  rows.clear();
  vi.resetModules();
  apiMod = await import('../../src/lib/api');
  store = await import('../../src/lib/store');
  search = await import('../../src/lib/search');
  e2ee = await import('../../src/lib/e2ee');
  store.useApp.setState({ status: 'ready', folders: [] });
  apiMod.setCodec(e2ee.createCodec(key));
});

afterEach(() => {
  apiMod.setCodec(null);
  store.useApp.setState({ status: 'loading', notes: {} });
  vi.unstubAllGlobals();
});

describe('folding text for search', () => {
  it('reads curly apostrophes and the modifier letter as the plain one, one character for one', () => {
    const text = 'Don’t ‘quote’ me ‛here’ or Hawaiʼi';
    const folded = e2ee.fold(text);
    expect(folded).toBe("don't 'quote' me 'here' or hawai'i");
    // Positions stay where they were, so matches are marked in the right place.
    expect(folded).toHaveLength(text.length);
  });
});

describe('searching an encrypted library', () => {
  it('finds “don’t” typed with either apostrophe, in the text and in titles', async () => {
    await note('curly', 'Plans', 'I don’t know yet');
    await note('plain', "Don't forget", 'the milk');
    await note('other', 'Unrelated', 'do not disturb');
    expect(ids(await search.searchNotes("don't"))).toEqual(['curly', 'plain']);
    expect(ids(await search.searchNotes('don’t'))).toEqual(['curly', 'plain']);
    expect(ids(await search.searchNotes('"I don\'t know"'))).toEqual(['curly']);
    // Marked where it is in the text as written.
    const [hit] = await search.searchNotes("don't know");
    expect(hit.snippet).toContain('\u0001don’t\u0002 \u0001know\u0002');
  });
});
