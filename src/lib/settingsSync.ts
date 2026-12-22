/**
 * Settings that follow you to every device: one record on the server, encrypted like the notes,
 * read with each refresh of the note list and saved a moment after a change.
 *
 * - Only SYNCED settings travel. Text size, pane widths, which folders are open and how the device locks
 *   stay with the device. Keys an older version saved that this one no longer has are ignored (see RULES).
 * - The whole record is sent on each change, and the last save wins: a record newer than the one this
 *   device last had replaces this device's synced settings.
 * - Nothing is sent while the library is locked; changes wait until it's unlocked.
 */
import { api, ApiError, currentCodec, NetworkError } from './api';
import { settingsFromStorage, useSettings, validSettings, type Settings } from './settings';
import type { StoredSettings } from './types';

export const SYNCED_SETTINGS = [
  'theme',
  'noteFont',
  'livePreview',
  'spellcheck',
  'sort',
  'listPreviews',
  'remoteImages',
] as const satisfies ReadonlyArray<keyof Settings>;

type SyncedKey = (typeof SYNCED_SETTINGS)[number];
type Synced = Pick<Settings, SyncedKey>;

/** What this device has: the server's time of the record it last had, and whether a change here is still to be sent. */
interface Stamp {
  at: number;
  unsent: boolean;
}

const STAMP_KEY = 'kb.settings.sync';

function readStamp(): Stamp {
  try {
    const v = JSON.parse(localStorage.getItem(STAMP_KEY) || 'null') as { at?: unknown; unsent?: unknown; dirty?: unknown } | null;
    // `dirty`: the settings an older version had left to send.
    if (v && typeof v.at === 'number') return { at: v.at, unsent: v.unsent === true || (Array.isArray(v.dirty) && v.dirty.length > 0) };
  } catch {
    /* unreadable: start over */
  }
  return { at: 0, unsent: false };
}

function writeStamp(stamp: Stamp) {
  try {
    localStorage.setItem(STAMP_KEY, JSON.stringify(stamp));
  } catch {
    /* no storage: syncing still works for this session */
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function current(): Synced {
  const s = useSettings.getState();
  return Object.fromEntries(SYNCED_SETTINGS.map((k) => [k, s[k]])) as Synced;
}

/**
 * The values another device saved that this version can use (see RULES in settings.ts: an unknown
 * theme, say, is left out), that differ from what's here.
 */
export function usable(values: unknown): Partial<Synced> {
  const here = current();
  const valid = validSettings(values);
  const out: Record<string, unknown> = {};
  for (const k of SYNCED_SETTINGS) {
    if (Object.hasOwn(valid, k) && !same(valid[k], here[k])) out[k] = valid[k];
  }
  return out as Partial<Synced>;
}

let applying = false;

function apply(values: Partial<Synced>) {
  if (!Object.keys(values).length) return;
  applying = true;
  try {
    useSettings.getState().update(values);
  } finally {
    applying = false;
  }
}

/** Takes another device's settings (as stored); false if unreadable. */
async function take(stored: StoredSettings): Promise<boolean> {
  const json = await api.openSettings(stored).catch(() => null);
  if (json === null) return false;
  let values: Record<string, unknown>;
  try {
    values = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return false;
  }
  // A save from here finished while this was being read: what's stored is older than what this device
  // has now, so it's not taken (that would undo the change just sent).
  if (stored.at <= readStamp().at) return true;
  apply(usable(values));
  writeStamp({ at: stored.at, unsent: false });
  return true;
}

let pushing: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Saves this device's synced settings over whatever is stored. */
function push(): Promise<void> {
  clearTimeout(timer);
  pushing ??= (async () => {
    // Locked: what's sent has to be encrypted, so it waits.
    if (!currentCodec()) return;
    const sent = current();
    const { at } = await api.saveSettings(JSON.stringify(sent));
    // A change made while this was on its way is still to be sent.
    const unsent = !same(current(), sent);
    writeStamp({ at, unsent });
    if (unsent) schedule();
  })()
    .catch((err) => {
      // Offline, or the key changed: the change stays marked and goes with the next refresh.
      if (!(err instanceof NetworkError) && !(err instanceof ApiError)) console.warn('Settings not synced', err);
    })
    .finally(() => (pushing = null));
  return pushing;
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => void push(), 1500);
}

/**
 * With each refresh of the note list: takes a newer record saved by another device, sends this device's
 * change, and re-saves what's stored if it isn't encrypted.
 */
export async function receiveSettings(stored: StoredSettings | null | undefined): Promise<void> {
  if (stored === undefined) return; // an older server
  // None saved yet: this device's become everyone's.
  let resave = !stored || !stored.enc;
  // Nothing readable there (under a key this device doesn't have, say): this device's replaces it.
  if (stored && stored.at > readStamp().at && !(await take(stored))) resave = true;
  if (resave || readStamp().unsent) await push();
}

/**
 * Every change to a synced setting on this device is marked, and sent shortly. Not settings read back
 * from storage (changed in another tab, which sends them).
 */
useSettings.subscribe((next, prev) => {
  if (applying || settingsFromStorage) return;
  if (SYNCED_SETTINGS.every((k) => same(next[k], prev[k]))) return;
  writeStamp({ ...readStamp(), unsent: true });
  schedule();
});
