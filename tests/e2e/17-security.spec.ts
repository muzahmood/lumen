/**
 * What leaves the device, and what stays on it, with personal information in the notes: every byte of the
 * app's traffic is read (through a proxy the app is opened by), and everything the browser keeps is too
 * (storage, databases, caches). None of it may hold a word that was written, named, searched for or
 * attached, nor the passphrase.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';
import { createNote, currentNoteId, expectSaved, focusEnd, newFolder, noteText, openEncrypted, saveState, secrets, typeText, unlock, rawNote, listSearch, openApp, listRow } from './app';
import { expect, test } from './fixtures';

const OFFLINE_ERRORS = [/ERR_INTERNET_DISCONNECTED/, /ERR_FAILED/, /Failed to load resource/];

/** Words that appear nowhere but in what's written here. */
const WORDS = ['Zanzibarpassport', 'Quetzaldiagnosis', 'Wombattag', 'Narwhalfolder', 'Platypusfile', 'Axolotlcontents', 'Ocelotcapture', 'Capybarasearch', 'Pangolinoffline'];

interface Wire {
  url: string;
  /** Everything sent and received: request lines, headers and bodies, both ways. */
  seen: () => string;
  requests: () => number;
  headersOf: (path: RegExp) => http.IncomingHttpHeaders | undefined;
  close: () => Promise<void>;
}

/** A proxy in front of the server that keeps a copy of every byte that passes, uncompressed. */
async function tap(target: string): Promise<Wire> {
  const parts: Buffer[] = [];
  const answers: Array<{ path: string; headers: http.IncomingHttpHeaders }> = [];
  let count = 0;
  const to = new URL(target);
  const server = http.createServer((req, res) => {
    count++;
    const headers = { ...req.headers };
    delete headers['accept-encoding'];
    parts.push(Buffer.from(`${req.method} ${req.url}\n${JSON.stringify(headers)}\n${decodeURIComponent((req.url ?? '').replace(/%(?![0-9a-f]{2})/gi, '%25'))}\n`));
    const out = http.request({ hostname: '127.0.0.1', port: to.port, method: req.method, path: req.url, headers: { ...headers, host: to.host } }, (reply) => {
      answers.push({ path: req.url ?? '', headers: reply.headers });
      parts.push(Buffer.from(`${reply.statusCode} ${JSON.stringify(reply.headers)}\n`));
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      // Of the app's own built files nothing is written by the person: not kept.
      const own = /^\/(assets|excalidraw-assets)\//.test(req.url ?? '');
      reply.on('data', (d: Buffer) => {
        if (!own) parts.push(d);
        res.write(d);
      });
      reply.on('end', () => res.end());
      reply.on('error', () => res.destroy());
    });
    req.on('data', (d: Buffer) => {
      parts.push(d);
      out.write(d);
    });
    req.on('end', () => out.end());
    out.on('error', () => res.destroy());
    res.on('close', () => out.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    seen: () => Buffer.concat(parts).toString('utf8'),
    requests: () => count,
    headersOf: (path) => answers.findLast((a) => path.test(a.path))?.headers,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Everything this browser keeps for Lumen, as text: storage, every database's rows, every cached answer. */
function everythingKept(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const out: string[] = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), location.href, document.cookie];
    const bytes = (v: unknown): unknown => {
      if (v instanceof CryptoKey) return `CryptoKey extractable=${v.extractable}`;
      if (v instanceof Uint8Array) return new TextDecoder().decode(v);
      if (v instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(v));
      return v;
    };
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(name!);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      for (const store of [...db.objectStoreNames]) {
        const rows = await new Promise<unknown[]>((resolve, reject) => {
          const req = db.transaction(store, 'readonly').objectStore(store).getAll();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        out.push(`${name}/${store}`, ...rows.map((r) => JSON.stringify(r, (_k, v) => bytes(v)) ?? String(r)));
      }
      db.close();
    }
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const req of await cache.keys()) {
        if (/\/(assets|excalidraw-assets)\//.test(req.url)) continue;
        out.push(req.url, await (await cache.match(req))!.clone().text());
      }
    }
    return out.join('\n');
  });
}

test('no word written, named, searched for or attached leaves the device readable, or stays on it readable', async ({ browser, baseURL, guard }) => {
  test.setTimeout(150_000);
  guard.allow(...OFFLINE_ERRORS);
  const wire = await tap(baseURL!);
  // Through the proxy: an address of its own, so a device of its own.
  const context = await browser.newContext({ baseURL: wire.url, viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  guard.watch(context, 'tapped device');
  try {
    const page = await context.newPage();
    // Encrypted first where it isn't yet (this file run on its own), on another device of the same library.
    const first = await browser.newContext({ baseURL });
    await openEncrypted(await first.newPage());
    await first.close();
    expect(await openApp(page)).toBe('locked');
    await unlock(page, secrets()!.passphrase);
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 15_000 }).toBe(true);

    await newFolder(page, 'Narwhalfolder');
    await createNote(page, 'Zanzibarpassport', 'My Quetzaldiagnosis, kept #Wombattag');
    const id = currentNoteId(page);
    await expectSaved(page);
    // A file: its name, type and contents.
    const chooser = page.waitForEvent('filechooser');
    await focusEnd(page);
    await page.keyboard.type('\n/file');
    await page.getByRole('option', { name: /file/i }).first().click();
    await (await chooser).setFiles({ name: 'Platypusfile.txt', mimeType: 'text/plain', buffer: Buffer.from('Axolotlcontents '.repeat(20)) });
    await expect(noteText(page)).toContainText('Platypusfile', { timeout: 15_000 });
    await expectSaved(page);
    // A search, and a capture box left with something in it.
    await page.getByRole('navigation', { name: 'Library' }).getByRole('button', { name: /^All notes/ }).click();
    await listSearch(page).fill('Capybarasearch');
    await page.waitForTimeout(800);
    await listSearch(page).fill('Quetzaldiagnosis');
    await expect(listRow(page, 'Zanzibarpassport')).toBeVisible({ timeout: 15_000 });
    await listSearch(page).fill('');
    // Unsent words, with no connection: they wait on the device.
    await openApp(page, `/note/${id}`);
    await expect(noteText(page)).toContainText('Quetzaldiagnosis');
    await context.setOffline(true);
    await focusEnd(page);
    await typeText(page, '\nPangolinoffline');
    await expect(saveState(page)).toHaveClass(/is-offline/, { timeout: 15_000 });
    expect(await page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('kb.draft.')))).toBe(true);
    // Unlocked, with edits unsent: still nothing readable in this browser.
    const kept = await everythingKept(page);
    for (const word of WORDS) expect(kept.includes(word), `kept here: ${word}`).toBe(false);
    expect(kept).not.toContain(secrets()!.passphrase);
    expect(kept).not.toContain('extractable=true');
    await context.setOffline(false);
    await expectSaved(page, 30_000);

    // The note really is there, and the words never were, on the way there or back.
    expect((await rawNote(page, id)).title).toBe('');
    const seen = wire.seen();
    expect(wire.requests()).toBeGreaterThan(20);
    expect(seen).toContain(id);
    for (const word of [...WORDS, secrets()!.passphrase, secrets()!.recoveryKey, secrets()!.recoveryKey.replaceAll('-', '')]) {
      expect(seen.includes(word), `sent or received: ${word}`).toBe(false);
    }

    // Every kind of answer came with the headers that keep it to the app.
    for (const path of [/^\/(\?.*)?$/, /^\/sw\.js/, /^\/api\/bootstrap/, /^\/assets\/.*\.js/]) {
      const h = wire.headersOf(path);
      expect(h, String(path)).toBeTruthy();
      expect(h!['content-security-policy'], String(path)).toContain("frame-ancestors 'none'");
      expect(h!['strict-transport-security']).toBe('max-age=63072000');
      expect(h!['x-content-type-options']).toBe('nosniff');
      expect(h!['cross-origin-resource-policy']).toBe('same-origin');
      expect(h!['referrer-policy']).toBe('no-referrer');
    }
    expect(wire.headersOf(/^\/sw\.js/)!['content-security-policy']).toContain("connect-src 'self'");
  } finally {
    await context.close();
    await wire.close();
  }
});
