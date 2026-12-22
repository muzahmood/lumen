/** The keyring: the library key wrapped by the passphrase, the recovery key and any passkeys (by their PRF output). */
import { assert } from '../util';
import { api, readJson } from './context';
import { currentGen } from '../encryption';

/** Master key wrapped by passphrase, recovery key and passkeys, plus KDF settings: useless without those, which never reach the server. */
api.get('/keyring', async (c) => {
  const row = await c.env.DB.prepare('SELECT id, data, created_at FROM keyring ORDER BY id DESC LIMIT 1').first<{
    id: number;
    data: string;
    created_at: number;
  }>();
  return c.json({ keyring: row ? { id: row.id, created_at: row.created_at, data: JSON.parse(row.data) as unknown } : null });
});

/**
 * Stores a keyring only on top of the one the app read (`replaces`), so two devices can't overwrite each other.
 * Older ones are deleted: the old passphrase or recovery key must stop working once replaced.
 */
api.post('/keyring', async (c) => {
  const body = await readJson<{ data?: unknown; replaces?: unknown }>(c);
  const data = body.data;
  assert(data && typeof data === 'object' && !Array.isArray(data), 400, 'bad_keyring', 'Missing keyring.');
  const text = JSON.stringify(data);
  assert(text.length <= 16_000, 400, 'bad_keyring', 'Keyring is too large.');
  const k = data as { v?: unknown; kdf?: { salt?: unknown }; pass?: { key?: unknown }; recovery?: { key?: unknown } };
  assert(
    k.v === 1 && typeof k.kdf?.salt === 'string' && typeof k.pass?.key === 'string' && typeof k.recovery?.key === 'string',
    400,
    'bad_keyring',
    'Keyring is incomplete.',
  );
  const replaces = typeof body.replaces === 'number' ? body.replaces : null;
  const db = c.env.DB;
  // The generation stays as it is: a keyring from before a key replacement (when Lumen still had them)
  // can't come back, nor an older copy of the app start one. Earlier keys travel in it, wrapped by the current one.
  const extra = data as { gen?: unknown; prev?: unknown };
  const gen = extra.gen === undefined ? 0 : extra.gen;
  const stored = await db.prepare('SELECT 1 AS ok FROM keyring LIMIT 1').first();
  if (stored) {
    const before = await currentGen(db);
    assert(gen === before, 400, 'bad_keyring', 'Keyring generation is out of step. Reload and try again.');
  } else {
    // None stored: encryption turned on, or a device restoring a lost keyring (vault.fetchKeyring). Any generation
    // the stored items aren't ahead of, so an older keyring can't come back over newer ciphertext.
    const newest = await db
      .prepare(
        `SELECT MAX(g) AS g FROM (SELECT MAX(kgen) AS g FROM notes UNION ALL SELECT MAX(kgen) FROM note_versions
           UNION ALL SELECT MAX(kgen) FROM folders UNION ALL SELECT MAX(kgen) FROM files UNION ALL SELECT MAX(kgen) FROM drawings)`,
      )
      .first<{ g: number | null }>();
    assert(Number.isInteger(gen) && (gen as number) >= (newest?.g ?? 0), 400, 'bad_keyring', 'Keyring generation is out of step. Reload and try again.');
  }
  assert(
    extra.prev === undefined ||
      (Array.isArray(extra.prev) &&
        extra.prev.length <= 20 &&
        extra.prev.every((w) => w && typeof (w as { iv?: unknown }).iv === 'string' && typeof (w as { key?: unknown }).key === 'string')),
    400,
    'bad_keyring',
    'Keyring is incomplete.',
  );
  const passkeys = (data as { passkeys?: unknown }).passkeys;
  assert(
    passkeys === undefined ||
      (Array.isArray(passkeys) &&
        passkeys.length <= 10 &&
        passkeys.every(
          (p) => p && ['id', 'salt', 'iv', 'key'].every((f) => typeof (p as Record<string, unknown>)[f] === 'string') && typeof (p as { created?: unknown }).created === 'number',
        )),
    400,
    'bad_keyring',
    'Keyring is incomplete.',
  );
  // One transaction: insert only on top of the keyring the app read, and the older one goes with it.
  const [inserted] = await db.batch([
    db
      .prepare('INSERT INTO keyring (data, created_at) SELECT ?1, ?2 WHERE (SELECT MAX(id) FROM keyring) IS ?3 RETURNING id, created_at')
      .bind(text, Date.now(), replaces),
    db.prepare('DELETE FROM keyring WHERE id < (SELECT MAX(id) FROM keyring)'),
  ]);
  const row = (inserted.results as Array<{ id: number; created_at: number }>)[0];
  assert(row, 409, 'keyring_changed', 'Encryption settings were changed on another device. Reload and try again.');
  return c.json({ keyring: { ...row, data } }, 201);
});
