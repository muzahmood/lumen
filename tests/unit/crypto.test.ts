/** End-to-end encryption primitives (src/lib/crypto.ts), on Node's Web Crypto. */
import { describe, expect, it, vi } from 'vitest';
import {
  decryptBytes,
  decryptText,
  encryptBytes,
  encryptParts,
  encryptText,
  formatRecoveryKey,
  fromBase64Url,
  isCiphertext,
  newMasterKey,
  parseRecoveryKey,
  passphraseKey,
  randomBytes,
  recoveryWrappingKey,
  toBase64Url,
  unwrapKey,
  wrapKey,
} from '../../src/lib/crypto';
import { isCipher } from '../../worker/util';

describe('text encryption', () => {
  it('round-trips, with a fresh IV every time, in the format the Worker accepts', async () => {
    const key = await newMasterKey();
    const a = await encryptText(key, 'héllo 🌍', 'lumen/1/note/abc/content');
    const b = await encryptText(key, 'héllo 🌍', 'lumen/1/note/abc/content');
    expect(a).not.toBe(b);
    expect(isCiphertext(a)).toBe(true);
    expect(isCipher(a)).toBe(true);
    expect(await decryptText(key, a, 'lumen/1/note/abc/content')).toBe('héllo 🌍');
    // An empty body is exactly 41 characters (the Worker relies on this to skip empty snapshots).
    expect(await encryptText(key, '', 'ctx')).toHaveLength(41);
  });

  it('binds ciphertext to its note and field', async () => {
    const key = await newMasterKey();
    const c = await encryptText(key, 'secret', 'lumen/1/note/abc/content');
    await expect(decryptText(key, c, 'lumen/1/note/xyz/content')).rejects.toThrow();
    await expect(decryptText(key, c, 'lumen/1/note/abc/title')).rejects.toThrow();
  });

  it('refuses tampered ciphertext and the wrong key', async () => {
    const key = await newMasterKey();
    const c = await encryptText(key, 'secret', 'ctx');
    const bytes = fromBase64Url(c.slice(3));
    bytes[bytes.length - 1] ^= 1;
    await expect(decryptText(key, `e1:${toBase64Url(bytes)}`, 'ctx')).rejects.toThrow();
    await expect(decryptText(await newMasterKey(), c, 'ctx')).rejects.toThrow();
  });
});

describe('bytes', () => {
  // A whole backup goes through here: copying it first would hold it in memory once more for nothing.
  it('hands Web Crypto the bytes it was given, a part of a larger buffer included, rather than a copy', async () => {
    const key = await newMasterKey();
    const big = randomBytes(64);
    const encrypt = vi.spyOn(crypto.subtle, 'encrypt');
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
    try {
      const sealed = await encryptBytes(key, big, 'ctx');
      expect(encrypt.mock.calls[0][2]).toBe(big);
      // The ciphertext after the 12-byte IV, read in place.
      const framed = new Uint8Array(sealed.length + 7);
      framed.set(sealed, 7);
      const view = framed.subarray(7);
      expect(await decryptBytes(key, view, 'ctx')).toEqual(big);
      expect((decrypt.mock.calls[0][2] as Uint8Array).buffer).toBe(framed.buffer);
    } finally {
      encrypt.mockRestore();
      decrypt.mockRestore();
    }
  });

  it('gives the same bytes as two parts as joined, which decrypt as one', async () => {
    const key = await newMasterKey();
    const data = new TextEncoder().encode('a backup, give or take');
    const [iv, body] = await encryptParts(key, data, 'lumen/1/backup/body');
    expect(iv).toHaveLength(12);
    const joined = new Uint8Array(await new Blob([iv as BlobPart, body as BlobPart]).arrayBuffer());
    expect(new TextDecoder().decode(await decryptBytes(key, joined, 'lumen/1/backup/body'))).toBe('a backup, give or take');
    // And encryptBytes is the same thing joined: what earlier versions wrote opens as before.
    const old = await encryptBytes(key, data, 'lumen/1/backup/body');
    expect(old).toHaveLength(joined.length);
    expect(new TextDecoder().decode(await decryptBytes(key, old, 'lumen/1/backup/body'))).toBe('a backup, give or take');
  });
});

describe('keys', () => {
  it('wraps the master key under a passphrase and unwraps it as non-extractable', async () => {
    const master = await newMasterKey();
    const salt = randomBytes(16);
    // Few iterations to keep the test fast; the app uses PBKDF2_ITERATIONS.
    const wrapping = await passphraseKey('correct horse battery staple', salt, 1000);
    const wrapped = await wrapKey(master, wrapping, 'pass');
    const back = await unwrapKey(wrapped, await passphraseKey('correct horse battery staple', salt, 1000), 'pass');
    expect(back.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', back)).rejects.toThrow();
    const c = await encryptText(master, 'x', 'ctx');
    expect(await decryptText(back, c, 'ctx')).toBe('x');
    await expect(unwrapKey(wrapped, await passphraseKey('wrong passphrase', salt, 1000), 'pass')).rejects.toThrow();
    await expect(unwrapKey(wrapped, wrapping, 'recovery')).rejects.toThrow();
  });

  it('formats and parses recovery keys, forgiving case, spaces and look-alike letters', async () => {
    for (let i = 0; i < 200; i++) {
      const bytes = randomBytes(32);
      const text = formatRecoveryKey(bytes);
      expect(parseRecoveryKey(text)).toEqual(bytes);
      expect(parseRecoveryKey(` ${text.toLowerCase().replace(/-/g, ' ')} `)).toEqual(bytes);
    }
    expect(parseRecoveryKey('not a key')).toBeNull();
    const wrapping = await recoveryWrappingKey(randomBytes(32));
    expect(wrapping.extractable).toBe(false);
  });
});

describe('base64url, with and without the browser’s own', () => {
  type Native = { fromBase64?: unknown };
  type NativeTo = { toBase64?: unknown };

  /** crypto.ts loaded afresh with Uint8Array.fromBase64 and toBase64 in place (browsers from 2025 on), as Buffer does them. */
  async function withNative() {
    const from = vi.fn((text: string, opts: { alphabet: string }) => {
      if (opts.alphabet !== 'base64url' || /[^A-Za-z0-9_-]/.test(text)) throw new SyntaxError('not base64url');
      return new Uint8Array(Buffer.from(text, 'base64url'));
    });
    const to = vi.fn(function (this: Uint8Array, opts: { alphabet: string; omitPadding: boolean }) {
      expect(opts).toEqual({ alphabet: 'base64url', omitPadding: true });
      return Buffer.from(this).toString('base64url');
    });
    (Uint8Array as unknown as Native).fromBase64 = from;
    (Uint8Array.prototype as unknown as NativeTo).toBase64 = to;
    vi.resetModules();
    const mod = await import('../../src/lib/crypto');
    return { mod, from, to };
  }

  it('reads and writes the same text either way, falling back for what isn’t strict base64url', async () => {
    try {
      const { mod, from, to } = await withNative();
      for (const n of [0, 1, 2, 3, 31, 32, 33, 1000]) {
        const bytes = randomBytes(n);
        const text = mod.toBase64Url(bytes);
        expect(text).toBe(toBase64Url(bytes));
        expect([...mod.fromBase64Url(text)]).toEqual([...bytes]);
        expect([...fromBase64Url(text)]).toEqual([...bytes]);
      }
      expect(from).toHaveBeenCalled();
      expect(to).toHaveBeenCalled();
      // "+" and "/" (base64, not base64url) were always read: still read, the old way.
      const plain = Buffer.from([251, 255, 191]).toString('base64');
      expect(plain).toMatch(/[+/]/);
      expect([...mod.fromBase64Url(plain)]).toEqual([251, 255, 191]);
      // And what the browser's own writes, Lumen's own encryption reads back.
      const key = await mod.newMasterKey();
      expect(await mod.decryptText(key, await mod.encryptText(key, 'héllo 🌍', 'ctx'), 'ctx')).toBe('héllo 🌍');
    } finally {
      delete (Uint8Array as unknown as Native).fromBase64;
      delete (Uint8Array.prototype as unknown as NativeTo).toBase64;
      vi.resetModules();
    }
  });
});
