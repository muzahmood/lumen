// @vitest-environment jsdom
/**
 * Note text in browser storage (src/lib/localText.ts): sealed whenever the library is encrypted and
 * unlocked, under a key worked out from the library's, tied to where it's kept, and never lost because it
 * couldn't be opened or didn't fit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptText, newMasterKey } from '../../src/lib/crypto';
import { localKey, packBytes, unpackBytes } from '../../src/lib/localText';

/** A page load: this module afresh, as a page that hasn't unlocked has it. */
let { isLocalSealed, isLockSealed, readLocalText, sealingLocalText, sealKeptText, setLocalKeys, writeLocalText } = await import('../../src/lib/localText');
async function pageLoad() {
  vi.resetModules();
  ({ isLocalSealed, isLockSealed, readLocalText, sealingLocalText, sealKeptText, setLocalKeys, writeLocalText } = await import('../../src/lib/localText'));
}

const SECRET = 'Passport 123456789, پاسپورٹ نمبر, 護照號碼 🙂';

beforeEach(async () => {
  localStorage.clear();
  await pageLoad();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const stored = () => Object.values({ ...localStorage }).join('\n');

describe('packing', () => {
  it('gives back exactly the bytes of every length, in whole characters only', () => {
    for (let n = 0; n <= 300; n++) {
      const bytes = crypto.getRandomValues(new Uint8Array(n));
      const text = packBytes(bytes);
      expect([...unpackBytes(text)]).toEqual([...bytes]);
      for (const ch of text.slice(1)) {
        const code = ch.charCodeAt(0);
        expect(code >= 0x4000 && code <= 0xbfff).toBe(true);
      }
    }
  });

  it('keeps the edges: all zeros, all ones, and a large text', () => {
    for (const fill of [0, 255]) {
      const bytes = new Uint8Array(1000).fill(fill);
      expect([...unpackBytes(packBytes(bytes))]).toEqual([...bytes]);
    }
    const big = crypto.getRandomValues(new Uint8Array(60_000));
    expect(unpackBytes(packBytes(big))).toEqual(big);
  });

  it('takes no more room than the text itself, for scripts base64 would make several times larger', () => {
    const urdu = 'میرے نوٹس '.repeat(200);
    const chinese = '我的筆記'.repeat(200);
    const english = 'my notes '.repeat(200);
    const room = (s: string) => packBytes(new TextEncoder().encode(s)).length / s.length;
    expect(room(english)).toBeLessThan(0.6);
    expect(room(urdu)).toBeLessThan(1.1);
    expect(room(chinese)).toBeLessThan(1.7);
  });

  it('refuses what isn’t packed bytes', () => {
    for (const bad of ['', 'x', '0abc', '2䀀']) expect(() => unpackBytes(bad)).toThrow();
  });
});

describe('the key', () => {
  it('is the same for a library key on every unlock, different for another, and needs nothing stored', async () => {
    const a = await newMasterKey();
    const b = await newMasterKey();
    const [a1, a2, b1] = [await localKey(a), await localKey(a), await localKey(b)];
    expect(a1).toHaveLength(32);
    expect([...a1]).toEqual([...a2]);
    expect([...a1]).not.toEqual([...b1]);
    expect(localStorage.length).toBe(0);
  });

  it('comes from a key that can’t be read out', async () => {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const locked = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    const open = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
    expect([...(await localKey(locked))]).toEqual([...(await localKey(open))]);
  });
});

describe('keeping text', () => {
  it('in an unlocked encrypted library, it’s never in storage readable', async () => {
    setLocalKeys([await localKey(await newMasterKey())]);
    expect(sealingLocalText()).toBe(true);
    writeLocalText('kb.draft.a~t', SECRET);
    expect(isLocalSealed(localStorage.getItem('kb.draft.a~t')!)).toBe(true);
    for (const part of ['Passport', '123456789', 'پاسپورٹ', '護照']) expect(stored()).not.toContain(part);
    expect(readLocalText('kb.draft.a~t')).toBe(SECRET);
    // The same text twice never looks the same.
    const first = localStorage.getItem('kb.draft.a~t');
    writeLocalText('kb.draft.a~t', SECRET);
    expect(localStorage.getItem('kb.draft.a~t')).not.toBe(first);
  });

  it('in a library that isn’t encrypted, it’s kept as it is', () => {
    writeLocalText('kb.draft.a~t', SECRET);
    expect(localStorage.getItem('kb.draft.a~t')).toBe(SECRET);
    expect(readLocalText('kb.draft.a~t')).toBe(SECRET);
    expect(readLocalText('kb.draft.none')).toBeNull();
  });

  it('opens nothing once the device is locked, and nothing with another library’s key', async () => {
    setLocalKeys([await localKey(await newMasterKey())]);
    writeLocalText('kb.capture', SECRET);
    setLocalKeys([]);
    expect(readLocalText('kb.capture')).toBeNull();
    setLocalKeys([await localKey(await newMasterKey())]);
    expect(readLocalText('kb.capture')).toBeNull();
    // Unreadable, not gone.
    expect(isLocalSealed(localStorage.getItem('kb.capture')!)).toBe(true);
  });

  it('opens nothing that was changed, cut short, or moved to another name', async () => {
    setLocalKeys([await localKey(await newMasterKey())]);
    writeLocalText('kb.draft.a~t', SECRET);
    const value = localStorage.getItem('kb.draft.a~t')!;
    localStorage.setItem('kb.draft.b~t', value);
    expect(readLocalText('kb.draft.b~t')).toBeNull();
    const at = value.length - 5;
    localStorage.setItem('kb.draft.a~t', value.slice(0, at) + String.fromCharCode(value.charCodeAt(at) ^ 1) + value.slice(at + 1));
    expect(readLocalText('kb.draft.a~t')).toBeNull();
    localStorage.setItem('kb.draft.a~t', value.slice(0, 20));
    expect(readLocalText('kb.draft.a~t')).toBeNull();
    localStorage.setItem('kb.draft.a~t', value);
    expect(readLocalText('kb.draft.a~t')).toBe(SECRET);
  });

  it('lets a full storage be told, keeping what was there', async () => {
    setLocalKeys([await localKey(await newMasterKey())]);
    writeLocalText('kb.draft.a~t', 'before');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    expect(() => writeLocalText('kb.draft.a~t', SECRET)).toThrow();
    expect(readLocalText('kb.draft.a~t')).toBe('before');
  });
});

describe('a page that has locked or signed out', () => {
  it('keeps nothing more, rather than keep it readable', async () => {
    setLocalKeys([await localKey(await newMasterKey())]);
    writeLocalText('kb.draft.a~t', 'before');
    const kept = localStorage.getItem('kb.draft.a~t');
    setLocalKeys([]);
    writeLocalText('kb.draft.a~t', SECRET);
    writeLocalText('kb.drawing-backup.d', SECRET);
    expect(localStorage.getItem('kb.draft.a~t')).toBe(kept);
    expect(localStorage.getItem('kb.drawing-backup.d')).toBeNull();
  });
});

describe('a tab still on a version of Lumen from before', () => {
  it('takes sealed text for what the vault seals, so it leaves it alone', async () => {
    setLocalKeys([await localKey(await newMasterKey())]);
    writeLocalText('kb.draft.a~t', '[]');
    const value = localStorage.getItem('kb.draft.a~t')!;
    // What that version looks for, before sealing as it locks.
    expect(value.startsWith('\u0001sealed:')).toBe(true);
    expect([isLocalSealed(value), isLockSealed(value)]).toEqual([true, false]);
    expect([isLocalSealed('\u0001sealed:e1:abc'), isLockSealed('\u0001sealed:e1:abc')]).toEqual([false, true]);
  });
});

describe('the capture box', () => {
  it('sealed, is kept under a name of its own, which a tab from before doesn’t show', async () => {
    const capture = await import('../../src/lib/capture');
    capture.writeCapture('buy a ring');
    expect(localStorage.getItem('kb.capture')).toBe('buy a ring');
    setLocalKeys([await localKey(await newMasterKey())]);
    capture.sealCapture();
    expect(localStorage.getItem('kb.capture')).toBeNull();
    expect(stored()).not.toContain('ring');
    expect(capture.readCapture()).toBe('buy a ring');
    // That tab types something of its own meanwhile: both are kept.
    localStorage.setItem('kb.capture', 'and a cake');
    expect(capture.readCapture()).toBe('buy a ring\nand a cake');
    capture.writeCapture(capture.readCapture());
    expect(localStorage.getItem('kb.capture')).toBeNull();
    expect(capture.readCapture()).toBe('buy a ring\nand a cake');
    capture.writeCapture('');
    expect(Object.keys(localStorage).filter((k) => k.startsWith('kb.capture'))).toEqual([]);
  });

  it('is never emptied for being unreadable now', async () => {
    const capture = await import('../../src/lib/capture');
    setLocalKeys([await localKey(await newMasterKey())]);
    capture.writeCapture('kept');
    const sealed = localStorage.getItem('kb.capture-sealed');
    localStorage.setItem('kb.capture', '\u0001sealed:e1:from-locking');
    setLocalKeys([await localKey(await newMasterKey())]);
    expect(capture.readCapture()).toBe('');
    capture.writeCapture('');
    expect(localStorage.getItem('kb.capture-sealed')).toBe(sealed);
    expect(localStorage.getItem('kb.capture')).toBe('\u0001sealed:e1:from-locking');
  });
});

describe('what was kept before', () => {
  it('readable text left there is sealed, and text under an earlier key moves to the current one', async () => {
    const older = await localKey(await newMasterKey());
    const now = await localKey(await newMasterKey());
    setLocalKeys([older]);
    writeLocalText('kb.draft.old~t', SECRET);
    localStorage.setItem('kb.draft.plain~t', SECRET);
    setLocalKeys([now, older]);
    sealKeptText(['kb.draft.old~t', 'kb.draft.plain~t', 'kb.capture']);
    expect(stored()).not.toContain('Passport');
    setLocalKeys([now]);
    expect(readLocalText('kb.draft.old~t')).toBe(SECRET);
    expect(readLocalText('kb.draft.plain~t')).toBe(SECRET);
    expect(localStorage.getItem('kb.capture')).toBeNull();
  });

  it('leaves alone what it can’t open, what was sealed for locking, and everything while locked', async () => {
    const master = await newMasterKey();
    const forLock = `\u0001sealed:${await encryptText(master, SECRET, 'lumen/1/local/kb.capture')}`;
    localStorage.setItem('kb.capture', forLock);
    setLocalKeys([await localKey(await newMasterKey())]);
    writeLocalText('kb.draft.other~t', SECRET);
    const other = localStorage.getItem('kb.draft.other~t');
    setLocalKeys([await localKey(master)]);
    sealKeptText(['kb.capture', 'kb.draft.other~t']);
    expect(localStorage.getItem('kb.capture')).toBe(forLock);
    expect(localStorage.getItem('kb.draft.other~t')).toBe(other);
    await pageLoad();
    localStorage.setItem('kb.draft.x~t', 'readable');
    sealKeptText(['kb.draft.x~t']);
    expect(localStorage.getItem('kb.draft.x~t')).toBe('readable');
  });

  it('keeps an item that doesn’t fit sealed, rather than losing it', async () => {
    localStorage.setItem('kb.draft.x~t', SECRET);
    setLocalKeys([await localKey(await newMasterKey())]);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    sealKeptText(['kb.draft.x~t']);
    expect(localStorage.getItem('kb.draft.x~t')).toBe(SECRET);
  });
});
