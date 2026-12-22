/** What the app loads first and on every return (note list, folders, settings), and Settings' counts. */
import { activeStorage } from '../storage';
import { META_COLUMNS, type NoteRow, toMeta } from '../util';
import { api, meInfo } from './context';
import { folderOut } from './folders';
import { storedSettings } from './settings';

api.get('/me', async (c) => c.json(await meInfo(c)));

/** Changes when what /bootstrap answers changes shape, so a tag from before never matches after. */
const LIST_FORMAT = 'b4';

api.get('/bootstrap', async (c) => {
  const db = c.env.DB;
  // The small parts in one round trip: list token (migration 9), settings, last backup.
  const { results: kept } = await db
    .prepare("SELECT key, value FROM kb_meta WHERE key IN ('list_rev', 'last_backup', 'settings')")
    .all<{ key: string; value: string }>();
  const value = (key: string) => kept.find((r) => r.key === key)?.value;
  const head = {
    me: await meInfo(c),
    // When a backup of the whole library was last downloaded (from any device), for the reminder on Home.
    lastBackup: Number(value('last_backup')) || null,
    // The settings that follow the person to every device (encrypted with the notes).
    settings: storedSettings(value('settings')),
  };
  // Tagged by the list token and the head, before the list is read, so an unchanged copy gets a 304 without reading
  // notes. A change between the two reads can only cost one more full answer, never a false "nothing changed".
  const rev = value('list_rev');
  const early = rev ? await contentTag(`${LIST_FORMAT}|${rev}|${JSON.stringify(head)}`) : null;
  if (early && matchesTag(c.req.header('if-none-match'), early)) return c.body(null, 304, { ETag: early });
  const [folders, notes] = await db.batch([
    db.prepare('SELECT id, parent_id, name, sort, created_at, updated_at, enc, sealed FROM folders ORDER BY sort, name COLLATE NOCASE'),
    db.prepare(`SELECT ${META_COLUMNS} FROM notes`),
  ]);
  const body = JSON.stringify({
    me: head.me,
    folders: (folders.results as Array<Record<string, unknown>>).map(folderOut),
    notes: (notes.results as unknown as NoteRow[]).map(toMeta),
    lastBackup: head.lastBackup,
    settings: head.settings,
  });
  // Without a token (a database the migration hasn't reached yet): tagged by the whole answer instead.
  const etag = early ?? (await contentTag(body));
  if (!early && matchesTag(c.req.header('if-none-match'), etag)) return c.body(null, 304, { ETag: etag });
  return c.body(body, 200, { 'Content-Type': 'application/json; charset=utf-8', ETag: etag });
});

/** A strong ETag for a response body: its SHA-256, shortened (128 bits). */
async function contentTag(body: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)));
  let hex = '';
  for (const b of digest.subarray(0, 16)) hex += b.toString(16).padStart(2, '0');
  return `"${hex}"`;
}

/** Weak If-None-Match match (RFC 9110): Cloudflare marks a tag weak (W/"…") when it compresses, and browsers send it back so. */
function matchesTag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const bare = (t: string) => t.trim().replace(/^W\//, '');
  return header.split(',').some((t) => t.trim() === '*' || bare(t) === bare(etag));
}

api.get('/stats', async (c) => {
  const db = c.env.DB;
  const [notes, files, drawings] = await db.batch([
    db.prepare(
      `SELECT SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS trashed,
              COALESCE(SUM(length(content)), 0) AS chars
       FROM notes`,
    ),
    db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM files'),
    db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM drawings'),
  ]);
  return c.json({
    notes: notes.results[0],
    files: files.results[0],
    drawings: drawings.results[0],
    storage: activeStorage(c.env),
  });
});
