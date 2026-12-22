// @vitest-environment jsdom
/**
 * Links to uploads in an encrypted library (src/lib/markdown.ts, Preview.tsx). The app
 * asks the server for a file by its id alone, so no request carries the file's decrypted name: a link's
 * own address has the id alone too (a middle-click, "Open in new tab" or "Save link as" go round the
 * app), and a click or a middle-click opens the file through the app, which decrypts it here.
 */
import { mount, settle, unmountAll } from './ui-note-helpers';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ decrypt: true, opened: [] as string[] }));
vi.mock('../../src/lib/assets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/assets')>()),
  decryptingAssets: () => h.decrypt,
  openAsset: (href: string) => void h.opened.push(href),
}));

import { openEncryptedFile, Preview } from '../../src/components/Preview';
import { renderMarkdown } from '../../src/lib/markdown';

const NOTE = '[Tax return 2026.pdf](/api/files/abcdef12/Tax%20return%202026.pdf) and <a href="/api/files/abcdef12/secret.docx?x=1">the letter</a>';

afterEach(async () => {
  h.decrypt = true;
  h.opened.length = 0;
  await unmountAll();
});

function rendered(src: string, assets: 'load' | 'decrypt') {
  const div = document.createElement('div');
  div.innerHTML = renderMarkdown(src, {}, { assets });
  return [...div.querySelectorAll('a')];
}

describe('a link to an upload, rendered', () => {
  it('has the file’s id alone in its address when the library is encrypted, the rest kept for the app', () => {
    expect(rendered(NOTE, 'decrypt').map((a) => [a.getAttribute('href'), a.getAttribute('data-kb-file')])).toEqual([
      ['/api/files/abcdef12', '/api/files/abcdef12/Tax%20return%202026.pdf'],
      ['/api/files/abcdef12', '/api/files/abcdef12/secret.docx?x=1'],
    ]);
    // Unencrypted, the server serves it by its name as before.
    expect(rendered(NOTE, 'load').map((a) => [a.getAttribute('href'), a.getAttribute('data-kb-file')])).toEqual([
      ['/api/files/abcdef12/Tax%20return%202026.pdf', null],
      ['/api/files/abcdef12/secret.docx?x=1', null],
    ]);
  });

  it('can’t be pointed somewhere else by HTML written into the note', () => {
    for (const assets of ['load', 'decrypt'] as const) {
      const [link] = rendered('<a href="https://example.com/" data-kb-file="/api/files/evil1234/x.pdf">x</a>', assets);
      expect(link.hasAttribute('data-kb-file'), assets).toBe(false);
    }
  });
});

describe('opening it in reading view', () => {
  async function shown() {
    const { container } = await mount(<Preview source={NOTE} />);
    await settle();
    return [...container.querySelectorAll('a')];
  }

  async function send(el: Element, type: 'click' | 'auxclick', button = 0) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button });
    await act(async () => void el.dispatchEvent(event));
    return event.defaultPrevented;
  }

  it('decrypts it here on a click or a middle-click, rather than following its address', async () => {
    const [pdf, letter] = await shown();
    expect(await send(pdf, 'click')).toBe(true);
    expect(await send(letter, 'auxclick', 1)).toBe(true);
    expect(h.opened).toEqual(['/api/files/abcdef12/Tax%20return%202026.pdf', '/api/files/abcdef12/secret.docx?x=1']);
    // A right-click is the browser's own (its menu then has only the id to offer).
    expect(await send(pdf, 'auxclick', 2)).toBe(false);
    expect(h.opened).toHaveLength(2);
  });

  it('is left to the browser in a library that isn’t encrypted', async () => {
    h.decrypt = false;
    const [pdf] = await shown();
    const link = document.createElement('a');
    link.href = '/api/files/abcdef12/x.pdf';
    expect(openEncryptedFile(link, { preventDefault: () => undefined })).toBe(false);
    expect(await send(pdf, 'auxclick', 1)).toBe(false);
    expect(h.opened).toEqual([]);
  });
});
