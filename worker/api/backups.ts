/** The export a backup is made from, and when one was last made. */
import { type NoteRow, textPage, toMeta } from '../util';
import { api } from './context';

api.get('/export/notes', async (c) => {
  const after = Number(c.req.query('after') ?? 0) || 0;
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100) || 100, 1), 200);
  const page = await textPage<NoteRow>(c.env.DB, 'seq', 'SELECT * FROM notes WHERE seq > ?', [after], limit);
  return c.json({ notes: page.rows.map((r) => ({ ...toMeta(r), content: r.content })), next: page.next });
});

/** A whole-library backup was downloaded: remembered for every device, so Home can remind when it's been a while. */
api.post('/backups/made', async (c) => {
  const at = Date.now();
  await c.env.DB.prepare("INSERT INTO kb_meta (key, value) VALUES ('last_backup', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(at)).run();
  return c.json({ ok: true, at });
});
