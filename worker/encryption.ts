/** End-to-end encryption on the server: the check every write of text goes through, and the key generation it's stamped with. */
import { assert } from './util';

export const ENCRYPTED_ONLY =
  'Your notes are end-to-end encrypted, and this copy of Lumen is out of date and can’t encrypt. Reload the page to update it; your edits are kept on this device.';

/** Note text, titles, tags, folder names, versions, files, drawings and settings are only ever stored encrypted. */
export function refusePlaintext(encrypted: unknown) {
  assert(encrypted, 409, 'encryption_required', ENCRYPTED_ONLY);
}

/**
 * The keyring's key generation, stamped on each encrypted write: 0 unless the key was replaced when Lumen
 * still could (see migration 4). Earlier keys travel in the keyring, so rows under them still open.
 */
export async function currentGen(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT COALESCE(json_extract(data, '$.gen'), 0) AS gen FROM keyring ORDER BY id DESC LIMIT 1`)
    .first<{ gen: number }>();
  return Number(row?.gen ?? 0);
}
