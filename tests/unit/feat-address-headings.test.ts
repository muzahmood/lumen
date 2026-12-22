// @vitest-environment jsdom
/**
 * A link to a heading ([[Note#Heading]], or the outline) goes to "#h-…", made from the heading's words. It
 * stays out of the address and the history entry, as tag names and searches do (src/lib/store.ts), and the
 * note still opens at that heading, Back included.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { polyfillMatchMedia, settle, standInServer } from './cov-helpers';

polyfillMatchMedia();

let store: typeof import('../../src/lib/store');

async function load(address = '/') {
  history.replaceState(null, '', address);
  vi.resetModules();
  store = await import('../../src/lib/store');
}

const app = () => store.useApp.getState();
const where = () => location.pathname + location.search + location.hash;

beforeEach(async () => {
  vi.stubGlobal('BroadcastChannel', undefined);
  localStorage.clear();
  sessionStorage.clear();
  standInServer();
  await load();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await settle(5);
});

describe('headings in the address', () => {
  it('stay out of the address and history, and the note still opens there, Back included', async () => {
    store.openNote('n1', { hash: '#h-biopsy-results' });
    expect(where()).toBe('/note/n1');
    expect(JSON.stringify(history.state)).not.toMatch(/biopsy/);
    expect(app().anchor).toBe('h-biopsy-results');

    store.openNote('n2');
    expect(where()).toBe('/note/n2');
    history.back();
    await vi.waitFor(() => expect(app().noteId).toBe('n1'));
    expect(where()).toBe('/note/n1');
    expect(app().anchor).toBe('h-biopsy-results');
  });
});

describe('line numbers in the address', () => {
  it('are kept (from the Tasks view): they say nothing of the note', () => {
    store.openNote('n1', { hash: '#L12' });
    expect(where()).toBe('/note/n1#L12');
  });
});
