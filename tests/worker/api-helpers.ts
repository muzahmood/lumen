/**
 * Helpers shared by the api-*.test.ts files: uploads and drawings, a key replaced long ago, calling the
 * Worker with changed bindings, and finding a word anywhere D1 could keep it.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import worker from '../../worker/index';
import { call, cipher, get, keyringData, read, type CallOptions } from './helpers';

export const put = (path: string, body: unknown, opts?: CallOptions) => call('PUT', path, body, opts);

/** A request body that is valid JSON but not an object (`null`, `"text"`, `[1]`, `5`). */
export const rawJson = (method: string, path: string, json: string) =>
  call(method, path, json, { headers: { 'content-type': 'application/json' } });

/**
 * The keyring as "Replace key" left it when Lumen had it: one generation on, the earlier key in `prev`.
 * Written straight to D1, since the route takes no new generation now. Returns the new generation.
 */
export async function replaceKey(): Promise<number> {
  const current = (await get('/keyring')).body.keyring;
  const gen = (current.data.gen ?? 0) + 1;
  const prev = [{ iv: cipher(4), key: cipher(32) }, ...(current.data.prev ?? [])];
  await env.DB.batch([
    env.DB.prepare('INSERT INTO keyring (data, created_at) VALUES (?, ?)').bind(JSON.stringify({ ...keyringData(), gen, prev }), Date.now()),
    env.DB.prepare('DELETE FROM keyring WHERE id < (SELECT MAX(id) FROM keyring)'),
  ]);
  return gen;
}

export const bytes = (text: string) => new TextEncoder().encode(text);

/** An unencrypted upload. */
export const uploadPlain = (body: Uint8Array, name = 'file.txt', type = 'text/plain', extra: Record<string, string> = {}) =>
  call('POST', '/files', body, { headers: { 'content-type': type, 'x-file-name': encodeURIComponent(name), ...extra } });

/** An encrypted upload, with its wrapped key. */
export const uploadSealed = (id: string, extra: Record<string, string> = {}, body = bytes('x'.repeat(40))) =>
  call('POST', '/files', body, {
    headers: {
      'content-type': 'application/octet-stream',
      'x-kb-enc': '1',
      'x-file-id': id,
      'x-kb-sealed': cipher(48),
      ...extra,
    },
  });

/** Uploads a drawing's two parts for `rev` (as the app sends ciphertext: octet-stream), then points the drawing at them. */
export async function saveDrawing(id: string, rev: string, fields: Record<string, unknown> = {}, svg = '<svg/>', scene = '{"elements":[]}') {
  const type = { headers: { 'content-type': 'application/octet-stream' } };
  const a = await call('PUT', `/drawings/${id}/blob/scene?rev=${rev}`, bytes(scene), type);
  const b = await call('PUT', `/drawings/${id}/blob/svg?rev=${rev}`, bytes(svg), type);
  if (a.status !== 200 || b.status !== 200) throw new Error(`drawing parts failed: ${a.status} ${b.status}`);
  return call('PUT', `/drawings/${id}`, { rev, size: scene.length + svg.length, enc: true, sealed: cipher(32), ...fields });
}

/** Calls the Worker directly with changed bindings (the test config can't vary per test). */
export async function withEnv(overrides: Record<string, unknown>, url: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url, init), { ...env, ...overrides } as Cloudflare.Env, ctx);
  await waitOnExecutionContext(ctx);
  return read(res);
}

/** Every text column D1 keeps, by table. */
const TEXT_COLUMNS: Record<string, string[]> = {
  notes: ['title', 'content', 'excerpt', 'info', 'tags', 'sealed'],
  note_versions: ['title', 'content', 'sealed'],
  folders: ['name', 'sealed'],
  files: ['name', 'mime', 'sealed', 'blob'],
  drawings: ['text', 'sealed'],
  kb_meta: ['value'],
};

/** Where D1 still holds `word` (lowercase letters only): every text column of every table. */
export async function whereStored(word: string): Promise<string[]> {
  const found: string[] = [];
  for (const [table, columns] of Object.entries(TEXT_COLUMNS)) {
    for (const column of columns) {
      const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE instr(lower(${column}), ?) > 0`).bind(word).first<{ n: number }>();
      if (row?.n) found.push(`${table}.${column}`);
    }
  }
  return found;
}

/** A D1 row as stored. */
export const row = <T = Record<string, unknown>>(sql: string, ...params: unknown[]) => env.DB.prepare(sql).bind(...params).first<T>();
export const count = async (sql: string, ...params: unknown[]) => (await row<{ n: number }>(sql, ...params))?.n ?? 0;
