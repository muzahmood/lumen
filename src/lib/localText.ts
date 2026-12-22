/**
 * Note text in this browser's storage (drafts, capture box, crash copies). In an encrypted
 * library it's only ever written sealed, locked or not, so a stolen disk reads no more than the server.
 * Drafts must be written synchronously as the page hides, too late for Web Crypto, hence XChaCha20-Poly1305
 * under an in-memory key (localKey); each piece is bound to its storage name so one can't pass for another.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { randomBytes } from './crypto';

/** Starts all sealed text; alone, it marks what older vaults sealed with the library's key as the device locked. */
const SEALED = '\u0001sealed:';
/** Starts as the vault's mark does, so a tab on an older Lumen leaves it alone rather than resealing it or taking it for damaged. */
const MARK = `${SEALED}2:`;
export const LOCK_SEALED = SEALED;

export const isLocalSealed = (value: string) => value.startsWith(MARK);
/** Sealed by an older vault as the device locked; only the vault opens it. */
export const isLockSealed = (value: string) => value.startsWith(SEALED) && !isLocalSealed(value);

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** The current key first, then those of earlier library keys (after a replacement). */
let keys: Uint8Array[] = [];

/** Once this page has sealed, it never writes text readable again: not after locking, nor signing out. */
let sealedHere = false;

/** Set by the vault as the device unlocks; empty when it has no key. */
export function setLocalKeys(list: Uint8Array[]): void {
  keys = list;
  if (list.length) sealedHere = true;
}

export const sealingLocalText = (): boolean => keys.length > 0;

const KEY_CONTEXT = 'lumen/1/local/key';

/**
 * The non-extractable library key's encryption of a fixed message, hashed: same every unlock, so nothing is
 * stored. The fixed IV is safe: this output is never stored or sent; all else the key encrypts has a random IV.
 */
export async function localKey(libraryKey: CryptoKey): Promise<Uint8Array> {
  const made = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: new Uint8Array(12), additionalData: encoder.encode(KEY_CONTEXT) },
    libraryKey,
    new Uint8Array(32),
  );
  return new Uint8Array(await crypto.subtle.digest('SHA-256', made));
}

/*
 * Ciphertext packed 15 bits to a character (U+4000 to U+BFFF, all whole characters): storage counts characters,
 * and base64 would take up to four times the room for Urdu, Arabic or Chinese. The first character says
 * whether the last one's bits hold one byte fewer.
 */
const BASE = 0x4000;

export function packBytes(bytes: Uint8Array): string {
  const out: string[] = [];
  let chunk: number[] = [];
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    if (bits >= 15) {
      bits -= 15;
      chunk.push(BASE + ((value >>> bits) & 0x7fff));
      value &= (1 << bits) - 1;
      if (chunk.length === 8192) {
        out.push(String.fromCharCode(...chunk));
        chunk = [];
      }
    }
  }
  // Left over: `bits` of them, so 15 - bits of filling; a whole byte of it or more isn't a byte of the text.
  const filled = bits > 0 && 15 - bits >= 8;
  if (bits > 0) chunk.push(BASE + ((value << (15 - bits)) & 0x7fff));
  out.push(String.fromCharCode(...chunk));
  return (filled ? '1' : '0') + out.join('');
}

export function unpackBytes(text: string): Uint8Array {
  if (text[0] !== '0' && text[0] !== '1') throw new Error('Not packed bytes');
  const size = Math.floor(((text.length - 1) * 15) / 8) - (text[0] === '1' ? 1 : 0);
  const out = new Uint8Array(Math.max(0, size));
  let bits = 0;
  let value = 0;
  let at = 0;
  for (let i = 1; i < text.length; i++) {
    const part = text.charCodeAt(i) - BASE;
    if (part < 0 || part > 0x7fff) throw new Error('Not packed bytes');
    value = (value << 15) | part;
    bits += 15;
    while (bits >= 8) {
      bits -= 8;
      if (at < out.length) out[at++] = (value >>> bits) & 255;
      value &= (1 << bits) - 1;
    }
  }
  return out;
}

const context = (name: string) => encoder.encode(`lumen/1/local/${name}`);

/** Under the current key, or `key`: the vault's, as the device locks. */
export function seal(name: string, text: string, key = keys[0]): string {
  const nonce = randomBytes(24);
  const sealed = xchacha20poly1305(key, nonce, context(name)).encrypt(encoder.encode(text));
  const bytes = new Uint8Array(24 + sealed.length);
  bytes.set(nonce);
  bytes.set(sealed, 24);
  return MARK + packBytes(bytes);
}

/** Sealed text opened, and by which key; null when none of them opens it (or it was changed). */
function open(name: string, value: string): { text: string; by: number } | null {
  let bytes: Uint8Array;
  try {
    bytes = unpackBytes(value.slice(MARK.length));
  } catch {
    return null;
  }
  for (let by = 0; by < keys.length; by++) {
    try {
      const text = decoder.decode(xchacha20poly1305(keys[by], bytes.subarray(0, 24), context(name)).decrypt(bytes.subarray(24)));
      return { text, by };
    } catch {
      /* not this key */
    }
  }
  return null;
}

/**
 * Null when there's none or it can't be opened now (locked, or a library key this device no longer has).
 * Text an older vault sealed as the device locked comes back as it is.
 */
export function readLocalText(name: string): string | null {
  const value = localStorage.getItem(name);
  if (value === null || !isLocalSealed(value)) return value;
  return open(name, value)?.text ?? null;
}

/**
 * Throws as localStorage.setItem does, leaving the old value. A page that has locked or signed out writes
 * nothing more (it could only write it readable).
 */
export function writeLocalText(name: string, text: string): void {
  if (!keys.length && sealedHere) return;
  localStorage.setItem(name, sealingLocalText() ? seal(name, text) : text);
}

/**
 * Reseals text left readable (older Lumen, or before encryption) or under an earlier library key. What can't
 * be opened, old lock-sealed text, and what doesn't fit (retried later) stay as they are.
 */
export function sealKeptText(names: string[]): void {
  if (!sealingLocalText()) return;
  for (const name of names) {
    try {
      const value = localStorage.getItem(name);
      if (value === null || value === '' || isLockSealed(value)) continue;
      if (!isLocalSealed(value)) {
        localStorage.setItem(name, seal(name, value));
        continue;
      }
      const opened = open(name, value);
      if (opened && opened.by > 0) localStorage.setItem(name, seal(name, opened.text));
    } catch {
      /* storage full or unavailable: as it was */
    }
  }
}
