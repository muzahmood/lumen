/** Settings that follow the person to every device, and signing out (emptying the browser's cache). */
import { assert, isCipher } from '../util';
import { api, readJson } from './context';
import { currentGen, refusePlaintext } from '../encryption';

/** One record, encrypted like a folder name and stamped with server time. The last save wins. */
interface StoredSettings {
  at: number;
  enc: boolean;
  data: string;
  kgen: number;
}

/** Room for every synced setting, encrypted, and for older versions' saved searches (50, with long queries). */
const MAX_SETTINGS = 128_000;

export function storedSettings(value: string | undefined): StoredSettings | null {
  if (!value) return null;
  try {
    const v = JSON.parse(value) as Partial<StoredSettings>;
    if (typeof v.at !== 'number' || typeof v.data !== 'string') return null;
    return { at: v.at, enc: !!v.enc, data: v.data, kgen: Number(v.kgen) || 0 };
  } catch {
    return null;
  }
}

api.put('/settings', async (c) => {
  const body = await readJson<{ enc?: unknown; data?: unknown }>(c);
  const db = c.env.DB;
  refusePlaintext(body.enc === true);
  assert(isCipher(body.data, MAX_SETTINGS), 400, 'bad_cipher', 'Those settings aren’t encrypted the way Lumen expects.');
  const kgen = await currentGen(db);
  // Strictly later than anything stored, even within the same millisecond, so other devices see it's newer.
  const current = storedSettings((await db.prepare("SELECT value FROM kb_meta WHERE key = 'settings'").first<{ value: string }>())?.value);
  const at = Math.max(Date.now(), (current?.at ?? 0) + 1);
  const record: StoredSettings = { at, enc: true, data: body.data, kgen };
  await db
    .prepare("INSERT INTO kb_meta (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(record))
    .run();
  return c.json({ ok: true, at });
});

/**
 * Clear-Site-Data empties the HTTP cache, where files otherwise stay a year (served immutable). Sign-out calls it
 * before ending the Access session; /cache/clear when it couldn't (offline), the next time Lumen opens.
 */
api.on('POST', ['/signout', '/cache/clear'], (c) => c.json({ ok: true }, 200, { 'Clear-Site-Data': '"cache"' }));
