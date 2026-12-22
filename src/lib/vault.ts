/**
 * Whether this device has the library's key (or there's none yet: the set-up comes first). Unlocked, the key is a
 * non-extractable CryptoKey in memory and in IndexedDB. Note text in browser storage is sealed too (localText.ts).
 */
import { create } from 'zustand';
import { api, ApiError, setCodec } from './api';
import {
  PBKDF2_ITERATIONS,
  decryptBytes,
  decryptText,
  encryptText,
  formatRecoveryKey,
  fromBase64Url,
  isCiphertext,
  newMasterKey,
  parseRecoveryKey,
  passkeyWrappingKey,
  passphraseKey,
  randomBytes,
  recoveryWrappingKey,
  toBase64Url,
  unwrapKey,
  wrapKey,
} from './crypto';
import { createCodec } from './e2ee';
import { CAPTURE_KEYS, sealCapture } from './capture';
import { isLocalSealed, isLockSealed, localKey, LOCK_SEALED, seal, sealKeptText, setLocalKeys, writeLocalText } from './localText';
import { holdRemoteImages, useSettings } from './settings';
import { keepStorage } from './utils';
import type { Keyring, KeyringData, Passkey } from './types';

/** 'off': the server has no keyring yet, so the library is set up (a passphrase and recovery key) before anything else. */
export type VaultState = 'checking' | 'off' | 'locked' | 'unlocked';

const PASS_LABEL = 'lumen/1/keyring/pass';
const RECOVERY_LABEL = 'lumen/1/keyring/recovery';
const KEYRING_CACHE = 'kb.keyring';
const ACTIVE_KEY = 'kb.vault.active';
const IDB_NAME = 'lumen-vault';
const OFFLINE = 'Connect to the internet to unlock your notes on this device for the first time.';

export const useVault = create<{ state: VaultState }>(() => ({ state: 'checking' }));

// Known to be encrypted: no picture from another website loads before this person's own choice is known.
useVault.subscribe(({ state }) => {
  if (state === 'locked') holdRemoteImages();
});

let masterKey: CryptoKey | null = null;

export function vaultKey(): CryptoKey | null {
  return masterKey;
}

/** The current key, then earlier ones (from before a key replacement). */
export function deviceKeys(): CryptoKey[] {
  return masterKey ? [masterKey, ...olderKeys] : [];
}

export async function currentKeyring(): Promise<Keyring | null> {
  return (await fetchKeyring()).keyring;
}

/** For backups, which carry the keyring from when they were made: its key, then earlier ones; null if the secret opens neither. */
export async function keysFromSecret(data: KeyringData, secret: string): Promise<CryptoKey[] | null> {
  // The recovery key first: it costs nothing to try, where a passphrase takes a second of PBKDF2.
  const bytes = parseRecoveryKey(secret);
  let master = bytes ? await recoveryWrappingKey(bytes).then((k) => unwrapKey(data.recovery, k, RECOVERY_LABEL)).catch(() => null) : null;
  master ??= await tryPassphrase(data, secret);
  if (!master) return null;
  const older = await openOlderKeys(data, master).catch(() => []);
  return [master, ...older];
}

/* ------------------------------------------------------------ storage --- */

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('keys');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbRun<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await idb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = fn(db.transaction('keys', mode).objectStore('keys'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

const storedKey = () => idbRun<CryptoKey | undefined>('readonly', (s) => s.get('master') as IDBRequest<CryptoKey | undefined>).catch(() => undefined);
/** Earlier master keys (from before a key replacement). */
const storedOlder = () =>
  idbRun<{ older: CryptoKey[] } | undefined>('readonly', (s) => s.get('older') as IDBRequest<{ older: CryptoKey[] } | undefined>).catch(() => undefined);
const storeKey = async (key: CryptoKey, older: CryptoKey[]) => {
  await idbRun('readwrite', (s) => s.put(key, 'master'));
  await idbRun('readwrite', (s) => s.put({ older }, 'older'));
};
const dropStoredKey = async () => {
  await idbRun('readwrite', (s) => s.delete('master')).catch(() => undefined);
  await idbRun('readwrite', (s) => s.delete('older')).catch(() => undefined);
};

let olderKeys: CryptoKey[] = [];

// After a key replacement (Lumen no longer makes them) the keyring also holds the earlier master keys (`prev`,
// newest first), encrypted with the new key, so older text (drafts sealed with the old key, say) still opens.
const PREV_LABEL = 'lumen/1/keyring/prev';

async function openOlderKeys(data: KeyringData, master: CryptoKey): Promise<CryptoKey[]> {
  const out: CryptoKey[] = [];
  for (const w of data.prev ?? []) {
    const iv = fromBase64Url(w.iv);
    const body = fromBase64Url(w.key);
    const joined = new Uint8Array(iv.length + body.length);
    joined.set(iv);
    joined.set(body, iv.length);
    const raw = await decryptBytes(master, joined, PREV_LABEL);
    out.push(await crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']));
  }
  return out;
}

async function sealWith(key: CryptoKey, older: CryptoKey[]) {
  setLocalKeys(await Promise.all([key, ...older].map(localKey)));
}

/** Used when signing out. */
export function forgetDeviceKey(): Promise<void> {
  masterKey = null;
  setCodec(null);
  setLocalKeys([]);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(IDB_NAME);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    } catch {
      // No IndexedDB here (some private windows): there's no stored key to remove.
      resolve();
    }
  });
}

function cacheKeyring(k: Keyring | null) {
  try {
    if (k) localStorage.setItem(KEYRING_CACHE, JSON.stringify(k));
    else localStorage.removeItem(KEYRING_CACHE);
  } catch {
    /* ignore */
  }
}

function cachedKeyring(): Keyring | null {
  try {
    return JSON.parse(localStorage.getItem(KEYRING_CACHE) || 'null') as Keyring | null;
  } catch {
    return null;
  }
}

async function fetchKeyring(): Promise<{ keyring: Keyring | null; fromCache: boolean }> {
  let keyring: Keyring | null;
  try {
    ({ keyring } = await api.keyring());
  } catch {
    return { keyring: cachedKeyring(), fromCache: true };
  }
  const cached = cachedKeyring();
  if (!keyring && cached) {
    // The server lost its keyring: put this device's copy back, never set up a new key (the notes would be unreadable).
    try {
      ({ keyring } = await api.saveKeyring(cached.data, null));
    } catch {
      return { keyring: cached, fromCache: true };
    }
  }
  // A server answering with no keyring, or one older than a key replacement this device has seen, isn't believed:
  // this device would offer to set up a new key, or go back to a key that was replaced.
  if (cached && (!keyring || (keyring.data.gen ?? 0) < (cached.data.gen ?? 0))) return { keyring: cached, fromCache: true };
  cacheKeyring(keyring);
  return { keyring, fromCache: false };
}

const CHECK_LABEL = 'lumen/1/keyring/check';
const CHECK_TEXT = 'lumen-key-check';

/** False when `key` isn't the keyring's master key (the library was set up again with a new one). */
async function keyMatches(key: CryptoKey, data: KeyringData): Promise<boolean> {
  if (!data.check) return true;
  try {
    return (await decryptText(key, data.check, CHECK_LABEL)) === CHECK_TEXT;
  } catch {
    return false;
  }
}

/* ------------------------------------------------- device-local text --- */

/** Drawings' crash copies: one per drawing, or the single one older versions kept. */
const DRAWING_BACKUP = 'kb.drawing-backup';
const isDrawingBackup = (k: string) => k === DRAWING_BACKUP || k.startsWith(`${DRAWING_BACKUP}.`);

/** Storage keys that can hold note text (sealingOrder puts them in order for when storage can't hold all of it sealed). */
function localTextKeys(): string[] {
  const keys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.startsWith('kb.draft.') || CAPTURE_KEYS.includes(k) || k === 'kb.mermaid-backup' || isDrawingBackup(k))) keys.push(k);
    }
  } catch {
    /* ignore */
  }
  return keys;
}

/**
 * From locking until the next unlock nothing may write note text to storage in the clear (the drawing
 * editor's crash copy, written as the page hides, would land over the sealed one).
 */
let localSealed = false;
export function localTextSealed(): boolean {
  return localSealed;
}

/** Run just before sealing, to store what's only in memory (a drawing's latest strokes). */
const beforeSealListeners = new Set<() => void>();
export function onBeforeLocalSeal(fn: () => void): () => void {
  beforeSealListeners.add(fn);
  return () => beforeSealListeners.delete(fn);
}

function closeLocalText() {
  for (const fn of beforeSealListeners) {
    try {
      fn();
    } catch {
      /* what it kept before is sealed all the same */
    }
  }
  localSealed = true;
}

/**
 * Seals note text in storage that isn't yet; returns how many items couldn't be kept. Sealed can take more
 * room (up to 1.6 times for Chinese), so notes only this device has go first, room is made by dropping crash
 * copies and drafts' merge-only copies (slimDraft), and what still doesn't fit is removed, never left readable.
 */
async function sealLocalText(key: CryptoKey): Promise<number> {
  if (!localSealed) closeLocalText();
  const { draftMakesNote, slimDraft } = await import('./saver');
  const sealKey = await localKey(key).catch(() => null);
  // No key worked out (never seen): nothing is sealed, and what's readable is removed below.
  const sealed = (k: string, value: string) => (sealKey ? seal(k, value, sealKey) : null);
  let lost = 0;
  for (const k of sealingOrder(localTextKeys(), draftMakesNote)) {
    const value = readLocal(k);
    if (!value || value.startsWith(LOCK_SEALED)) continue;
    const whole = sealed(k, value);
    if (whole !== null && storeSealed(k, whole, () => lost++, slimDraft)) continue;
    const slim = isDraftKey(k) ? slimDraft(value) : null;
    const sealedSlim = slim === null ? null : sealed(k, slim);
    if (sealedSlim !== null && storeSealed(k, sealedSlim, () => lost++, slimDraft)) continue;
    try {
      localStorage.removeItem(k);
    } catch {
      /* storage itself is unavailable */
    }
    lost++;
  }
  return lost;
}

const isDraftKey = (k: string) => k.startsWith('kb.draft.');

function readLocal(k: string): string | null {
  try {
    return localStorage.getItem(k);
  } catch {
    return null; // unreadable: nothing to encrypt
  }
}

/** The first get what room there is: notes only this device has, other drafts and capture, the rest, crash copies. */
function sealingOrder(keys: string[], makesNote: (raw: string | null) => boolean): string[] {
  const rank = (k: string) => (isDraftKey(k) ? (makesNote(readLocal(k)) ? 0 : 1) : CAPTURE_KEYS.includes(k) ? 1 : isDrawingBackup(k) ? 3 : 2);
  return keys
    .map((k) => ({ k, r: rank(k) }))
    .sort((a, b) => a.r - b.r)
    .map((x) => x.k);
}

/**
 * Makes room until it fits: drawings' crash copies go first (drawings are saved to the server as drawn),
 * then unsealed drafts lose their merge-only copies (slim), keeping their edits.
 */
function storeSealed(k: string, sealed: string, dropped: () => void, slim: (raw: string) => string | null): boolean {
  const put = (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch {
      return false; // full
    }
  };
  if (put(k, sealed)) return true;
  if (isDrawingBackup(k)) return false;
  for (const other of localTextKeys().filter(isDrawingBackup)) {
    try {
      localStorage.removeItem(other);
    } catch {
      continue;
    }
    dropped();
    if (put(k, sealed)) return true;
  }
  for (const other of localTextKeys()) {
    if (other === k || !isDraftKey(other)) continue;
    const value = readLocal(other);
    const slimmer = value && !value.startsWith(LOCK_SEALED) ? slim(value) : null;
    if (slimmer === null || !put(other, slimmer)) continue;
    if (put(k, sealed)) return true;
  }
  return false;
}

const NOT_KEPT_KEY = 'kb.vault.not-kept';

function noteNotKept(lost: number) {
  if (!lost) return;
  try {
    sessionStorage.setItem(NOT_KEPT_KEY, String(lost));
  } catch {
    /* no session storage: nothing to say it with */
  }
}

/** At unlock: reseals what older versions sealed with the library's key (AES-GCM) as the device locked. */
async function openLocalText(keys: CryptoKey[]) {
  for (const k of localTextKeys()) {
    const value = localStorage.getItem(k);
    if (!value) continue;
    // From before the marker: plain "e1:" ciphertext (typed text that only looks like it opens with no key, so stays).
    const sealed = isLockSealed(value) ? value.slice(LOCK_SEALED.length) : isCiphertext(value) ? value : null;
    if (sealed === null) continue;
    for (const key of keys) {
      try {
        const text = await decryptText(key, sealed, `lumen/1/local/${k}`);
        // Resealed, never readable; text that was already sealed before lock-sealing goes back as it was.
        if (isLocalSealed(text)) localStorage.setItem(k, text);
        else writeLocalText(k, text);
        break;
      } catch {
        /* not this key (or no room: it stays as it is) */
      }
    }
  }
  sealCapture();
  sealKeptText(localTextKeys().filter((k) => k !== CAPTURE_KEYS[0]));
}

/** The note list's tag filter is kept for the tab's session, readable: a tag name says something. */
function forgetSessionText() {
  try {
    sessionStorage.removeItem('kb.filter');
  } catch {
    /* no session storage */
  }
}

/* --------------------------------------------------------------- state --- */

/** Call once at startup. */
export async function initVault(): Promise<VaultState> {
  const local = await storedKey();
  if (local && autoLockDue()) {
    // Locked while Lumen was closed: what it left in browser storage is encrypted first.
    noteNotKept(await sealLocalText(local).catch(() => 0));
    forgetSessionText();
    await dropStoredKey();
    // Other Lumen tabs in this browser may still hold the key in memory: they lock too, as with Lock now.
    tabs?.postMessage('lock');
  } else if (local) {
    masterKey = local;
    olderKeys = (await storedOlder())?.older ?? [];
    setCodec(createCodec(local, olderKeys));
    await sealWith(local, olderKeys);
    // Reseals what an older Lumen left readable or lock-sealed.
    await openLocalText([local, ...olderKeys]).catch(() => undefined);
    localSealed = false;
    useVault.setState({ state: 'unlocked' });
    startAutoLock();
    // Encryption set up again elsewhere with a new key? Then this device would encrypt notes no other can read:
    // lock without sending, keeping unsent edits sealed with this key.
    void fetchKeyring().then(async ({ keyring }) => {
      if (keyring && !(await keyMatches(local, keyring.data))) await lockOldKey();
    });
    return 'unlocked';
  }
  const { keyring } = await fetchKeyring();
  const state: VaultState = keyring ? 'locked' : 'off';
  useVault.setState({ state });
  return state;
}

const KEYRING_MISSING =
  'Lumen can’t find your encryption keyring on the server. Open Lumen on a device that’s still unlocked: it puts the keyring back.';

/** Up to version 1.1.0 encryption was optional. */
const NEVER_ENCRYPTED =
  'The notes in this Lumen were saved without encryption by version 1.1.0 or earlier, and this version can’t open them. Nothing is lost: deploy version 1.1.0 again, download a backup there, and restore it into a new Lumen. The README’s “Updating” section has the steps.';

async function becomeUnlocked(key: CryptoKey, older: CryptoKey[] = []) {
  await storeKey(key, older).catch(() => undefined);
  masterKey = key;
  olderKeys = older;
  setCodec(createCodec(key, older));
  await sealWith(key, older);
  await openLocalText([key, ...older]);
  localSealed = false;
  markActive(true);
  startAutoLock();
  // What this device keeps (the key, the encrypted copy of every note, unsent edits) is kept for good.
  keepStorage();
  useVault.setState({ state: 'unlocked' });
  tabs?.postMessage('unlock');
}

export async function unlockWithPassphrase(passphrase: string): Promise<void> {
  const { keyring, fromCache } = await fetchKeyring();
  if (!keyring) throw new Error(fromCache ? OFFLINE : KEYRING_MISSING);
  const key = await tryPassphrase(keyring.data, passphrase);
  if (!key) throw new Error('That passphrase didn’t unlock your notes. Check it and try again, or use your recovery key.');
  await becomeUnlocked(key, await openOlderKeys(keyring.data, key));
}

async function tryPassphrase(data: KeyringData, passphrase: string, extractable = false): Promise<CryptoKey | null> {
  try {
    const wrapping = await passphraseKey(passphrase, fromBase64Url(data.kdf.salt), data.kdf.iterations);
    return await unwrapKey(data.pass, wrapping, PASS_LABEL, extractable);
  } catch {
    return null;
  }
}

async function passWrap(master: CryptoKey, passphrase: string) {
  const salt = randomBytes(16);
  const wrapping = await passphraseKey(passphrase, salt, PBKDF2_ITERATIONS);
  return {
    kdf: { name: 'PBKDF2' as const, hash: 'SHA-256' as const, iterations: PBKDF2_ITERATIONS, salt: toBase64Url(salt) },
    pass: await wrapKey(master, wrapping, PASS_LABEL),
  };
}

async function saveKeyring(data: KeyringData, replaces: number | null) {
  const { keyring } = await api.saveKeyring(data, replaces);
  cacheKeyring(keyring);
}

export interface PreparedSetup {
  /** The recovery key, to show once. */
  recoveryKey: string;
  /** Run once the recovery key is saved: stores the keyring. */
  commit: () => Promise<void>;
}

/** Nothing is stored until `commit`, so closing before saving the recovery key leaves the library as it was. */
export async function prepareSetup(passphrase: string): Promise<PreparedSetup> {
  const master = await newMasterKey();
  const recoveryBytes = randomBytes(32);
  const data: KeyringData = {
    v: 1,
    ...(await passWrap(master, passphrase)),
    recovery: await wrapKey(master, await recoveryWrappingKey(recoveryBytes), RECOVERY_LABEL),
    check: await encryptText(master, CHECK_TEXT, CHECK_LABEL),
  };
  return {
    recoveryKey: formatRecoveryKey(recoveryBytes),
    commit: async () => {
      const { keyring } = await fetchKeyring();
      if (keyring) throw new Error('Encryption was set up from another device. Reload to unlock with that passphrase.');
      // Refused too if there are notes or folders (keyring lost): a second key would leave them unreadable.
      // Fresh, since the service worker's copy may be from before.
      const { notes, folders } = await api.bootstrap({ fresh: true });
      const kept = [...notes, ...folders];
      if (kept.length) throw new Error(kept.some((x) => x.enc) ? KEYRING_MISSING : NEVER_ENCRYPTED);
      await saveKeyring(data, null);
      // Kept from here on in non-extractable form: unwrap it again from what was just stored.
      const wrapping = await passphraseKey(passphrase, fromBase64Url(data.kdf.salt), data.kdf.iterations);
      await becomeUnlocked(await unwrapKey(data.pass, wrapping, PASS_LABEL));
    },
  };
}

export async function recoverWithKey(recoveryText: string, newPassphrase: string): Promise<void> {
  const bytes = parseRecoveryKey(recoveryText);
  if (!bytes) throw new Error('That isn’t a recovery key. It’s 52 letters and digits in groups of four.');
  const { keyring, fromCache } = await fetchKeyring();
  if (fromCache) throw new Error('Connect to the internet to use your recovery key.');
  if (!keyring) throw new Error(KEYRING_MISSING);
  let master: CryptoKey;
  try {
    master = await unwrapKey(keyring.data.recovery, await recoveryWrappingKey(bytes), RECOVERY_LABEL, true);
  } catch {
    throw new Error('That recovery key didn’t unlock your notes. Check it and try again.');
  }
  await saveKeyring({ ...keyring.data, ...(await passWrap(master, newPassphrase)) }, keyring.id);
  await becomeUnlocked(await reimport(master), await openOlderKeys(keyring.data, master));
}

/** A non-extractable copy of an extractable key. */
async function reimport(key: CryptoKey): Promise<CryptoKey> {
  const raw = await crypto.subtle.exportKey('raw', key);
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** The notes don't change; only the wrapped key does. */
export async function changePassphrase(current: string, next: string): Promise<void> {
  const { keyring, fromCache } = await fetchKeyring();
  if (!keyring || fromCache) throw new Error('Connect to the internet to change your passphrase.');
  const master = await tryPassphrase(keyring.data, current, true);
  if (!master) throw new Error('Your current passphrase isn’t right.');
  await saveKeyring({ ...keyring.data, ...(await passWrap(master, next)) }, keyring.id);
}

const RECOVERY_CHANGED =
  'Your encryption settings were changed on another device meanwhile, so this recovery key wasn’t saved. Your current one still works: make a new one again.';

/** As prepareSetup: the current key works until `commit`, so closing before saving the new one loses neither. */
export async function prepareRecoveryKey(passphrase: string): Promise<PreparedSetup> {
  const { keyring, fromCache } = await fetchKeyring();
  if (!keyring || fromCache) throw new Error('Connect to the internet to make a new recovery key.');
  const master = await tryPassphrase(keyring.data, passphrase, true);
  if (!master) throw new Error('That passphrase isn’t right.');
  const bytes = randomBytes(32);
  const recovery = await wrapKey(master, await recoveryWrappingKey(bytes), RECOVERY_LABEL);
  return {
    recoveryKey: formatRecoveryKey(bytes),
    commit: async () => {
      try {
        // Only on top of the keyring it was made from: changed since, the server refuses rather than mix them.
        await saveKeyring({ ...keyring.data, recovery }, keyring.id);
      } catch (err) {
        if (err instanceof ApiError && err.code === 'keyring_changed') throw new Error(RECOVERY_CHANGED);
        throw err;
      }
    },
  };
}

/* ------------------------------------------------------------ passkeys --- */

const PASSKEY_LABEL = 'lumen/1/keyring/passkey';
export const MAX_PASSKEYS = 10;
const NO_PRF =
  'This passkey can’t unlock Lumen: this device or password manager doesn’t support what Lumen needs, so nothing was saved. You can delete the passkey in your password manager. Google Password Manager (in Chrome, or on Android) and iCloud Keychain can; Windows Hello on Windows 10 can’t.';

const cancelled = (err: unknown): never => {
  throw err instanceof DOMException && err.name === 'NotAllowedError' ? new Error('No passkey was used: it was cancelled, or it timed out.') : err;
};

/** Asks for one of these passkeys (fingerprint, face or PIN) and its PRF output for that passkey's salt; null when none comes. */
async function evaluatePasskey(passkeys: Array<Pick<Passkey, 'id' | 'salt'>>): Promise<{ id: string; first: BufferSource } | null> {
  const cred = (await navigator.credentials
    .get({
      publicKey: {
        challenge: randomBytes(32),
        allowCredentials: passkeys.map((p) => ({ type: 'public-key', id: fromBase64Url(p.id) })),
        userVerification: 'required',
        extensions: { prf: { evalByCredential: Object.fromEntries(passkeys.map((p) => [p.id, { first: fromBase64Url(p.salt) }])) } },
      },
    })
    .catch(cancelled)) as PublicKeyCredential | null;
  const first = cred?.getClientExtensionResults().prf?.results?.first;
  return cred && first ? { id: cred.id, first } : null;
}

/** With the keyring the unlock screen read: asking for the passkey comes first, so Safari still counts the click. */
export async function unlockWithPasskey(data: KeyringData): Promise<void> {
  const passkeys = data.passkeys ?? [];
  const got = await evaluatePasskey(passkeys);
  const passkey = got && passkeys.find((p) => p.id === got.id);
  if (!got || !passkey) throw new Error('This device couldn’t get your key from that passkey. Use your passphrase here.');
  let key: CryptoKey;
  try {
    key = await unwrapKey(passkey, await passkeyWrappingKey(got.first), PASSKEY_LABEL);
  } catch {
    throw new Error('That passkey didn’t unlock your notes. Use your passphrase.');
  }
  await becomeUnlocked(key, await openOlderKeys(data, key));
}

/**
 * As prepareRecoveryKey, the passphrase first: wrapping needs an extractable copy of the key. The step it returns,
 * run straight from a click (Safari allows passkeys only then), makes the passkey and saves it; nothing is saved without PRF output.
 */
export async function preparePasskey(passphrase: string): Promise<() => Promise<Passkey[]>> {
  const { keyring, fromCache } = await fetchKeyring();
  if (!keyring || fromCache) throw new Error('Connect to the internet to add a passkey.');
  if ((keyring.data.passkeys?.length ?? 0) >= MAX_PASSKEYS) throw new Error(`Lumen keeps up to ${MAX_PASSKEYS} passkeys. Remove one first.`);
  const master = await tryPassphrase(keyring.data, passphrase, true);
  if (!master) throw new Error('That passphrase isn’t right.');
  return async () => {
    const salt = randomBytes(32);
    const cred = (await navigator.credentials
      .create({
        publicKey: {
          rp: { name: 'Lumen' },
          // A new user id each time: reusing one would replace a passkey already in that password manager, leaving its entry here dead.
          user: { id: randomBytes(16), name: 'Lumen encryption', displayName: 'Lumen encryption' },
          challenge: randomBytes(32),
          pubKeyCredParams: [
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -257 },
          ],
          authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
          extensions: { prf: { eval: { first: salt } } },
        },
      })
      .catch(cancelled)) as PublicKeyCredential | null;
    const prf = cred?.getClientExtensionResults().prf;
    // Some authenticators give PRF output only when the passkey is used, not as it's made.
    const first = prf?.results?.first ?? (cred && prf?.enabled ? (await evaluatePasskey([{ id: cred.id, salt: toBase64Url(salt) }]))?.first : undefined);
    if (!cred || !first) throw new Error(NO_PRF);
    const wrapped = await wrapKey(master, await passkeyWrappingKey(first), PASSKEY_LABEL);
    const passkeys = [...(keyring.data.passkeys ?? []), { id: cred.id, salt: toBase64Url(salt), ...wrapped, created: Date.now() }];
    await saveKeyring({ ...keyring.data, passkeys }, keyring.id);
    return passkeys;
  };
}

export async function removePasskey(id: string): Promise<Passkey[]> {
  const { keyring, fromCache } = await fetchKeyring();
  if (!keyring || fromCache) throw new Error('Connect to the internet to remove a passkey.');
  const passkeys = (keyring.data.passkeys ?? []).filter((p) => p.id !== id);
  await saveKeyring({ ...keyring.data, passkeys }, keyring.id);
  return passkeys;
}

/** The library's key changed (encryption set up again): lock without sending, sealing unsent edits with the held key. */
async function lockOldKey() {
  const key = masterKey;
  // Not sent: no other device could read them. Kept, encrypted, on this device.
  try {
    (await import('./saver')).freezeDrafts();
  } catch {
    /* ignore */
  }
  if (key) noteNotKept(await sealLocalText(key).catch(() => 0));
  forgetSessionText();
  await dropStoredKey();
  masterKey = null;
  location.reload();
}

/** Said once on the unlock screen: when some text couldn't be kept. */
export function takeLockNotice(): string | null {
  try {
    const notKept = sessionStorage.getItem(NOT_KEPT_KEY);
    sessionStorage.removeItem(NOT_KEPT_KEY);
    return notKept ? 'This browser’s storage was full when Lumen locked, so some edits that hadn’t been saved yet couldn’t be kept.' : null;
  } catch {
    return null;
  }
}

/** Edits not sent by then stay on the device, sealed. */
const LOCK_FLUSH_WAIT = 2000;

let locking = false;

export const isLocking = () => locking;

/** Seals note text in storage, drops the key and reloads to the unlock screen; unsent edits go first where possible. */
export async function lock(everywhere = true): Promise<void> {
  const key = masterKey;
  if (!key || locking) return;
  locking = true;
  // Stores a drawing's latest strokes while its editor is open; then notes leave the screen at once, not after sending.
  closeLocalText();
  useVault.setState({ state: 'checking' });
  // Other Lumen tabs in this browser still hold the key in memory: they lock too, starting now.
  if (everywhere) tabs?.postMessage('lock');
  // Off the disk now, not after the flush below: a tab opened meanwhile never hears 'lock', and would take it.
  // Sealing needs only `key`, in memory.
  await dropStoredKey();
  try {
    try {
      const { flushAll, freezeDrafts } = await import('./saver');
      // A moment for edits on their way; on a slow connection they stay as drafts, sealed below.
      let waited: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([flushAll().catch(() => undefined), new Promise((resolve) => (waited = setTimeout(resolve, LOCK_FLUSH_WAIT)))]);
      clearTimeout(waited);
      freezeDrafts();
    } catch {
      /* offline: they stay on the device, encrypted below */
    }
    noteNotKept(await sealLocalText(key));
  } finally {
    // Whatever failed above, the key goes and the page reloads: a device asked to lock never carries on unlocked.
    await dropStoredKey();
    masterKey = null;
    setLocalKeys([]);
    forgetSessionText();
    locking = false;
    location.reload();
  }
}

/** Keeps every Lumen tab in this browser locked or unlocked together. */
const tabs = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('lumen-vault');
tabs?.addEventListener('message', (e: MessageEvent) => {
  if (e.data === 'lock' && masterKey) void lock(false);
  // Unlocked in another tab: the key is in IndexedDB now, so pick it up.
  else if (e.data === 'unlock' && !masterKey && useVault.getState().state === 'locked') void initVault();
  else if (e.data && typeof e.data === 'object' && SIGN_OUT_DESTINATIONS.has((e.data as { signout?: string }).signout ?? '')) {
    void signedOutElsewhere((e.data as { signout: string }).signout);
  }
});

const SIGN_OUT_DESTINATIONS = new Set(['/', '/cdn-cgi/access/logout']);

/** Other tabs leave too, or they'd keep showing notes and write drafts and the keyring back into cleared storage. */
export function announceSignOut(destination: string) {
  tabs?.postMessage({ signout: destination });
}

async function signedOutElsewhere(destination: string) {
  // The other tab is clearing storage: nothing more goes there (a crash copy written as this page goes).
  localSealed = true;
  // Deleted from here too: this page can reload before the other tab gets to it, and would open unlocked.
  await forgetDeviceKey();
  const { discardAll } = await import('./saver');
  discardAll();
  location.replace(destination);
}

/* ------------------------------------------------------------ auto-lock --- */

let autoLockStarted = false;
let lastWrite = 0;

function markActive(force = false) {
  const now = Date.now();
  if (!force && now - lastWrite < 30_000) return;
  lastWrite = now;
  try {
    localStorage.setItem(ACTIVE_KEY, String(now));
  } catch {
    /* ignore */
  }
}

function autoLockDue(): boolean {
  const minutes = useSettings.getState().autoLockMinutes;
  if (!minutes) return false;
  try {
    const last = Number(localStorage.getItem(ACTIVE_KEY) || 0);
    return last > 0 && Date.now() - last > minutes * 60_000;
  } catch {
    return false;
  }
}

/** Locks after the chosen time without use (Settings → Security). Also checked when Lumen next opens. */
function startAutoLock() {
  if (autoLockStarted) return;
  autoLockStarted = true;
  markActive(true);
  // Timers don't run while the device sleeps, so the first touch on waking can come before the check below.
  const used = () => (masterKey && autoLockDue() ? void lock() : markActive());
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
    window.addEventListener(type, used, { passive: true, capture: true });
  }
  setInterval(() => {
    if (masterKey && autoLockDue()) void lock();
  }, 30_000);
}
