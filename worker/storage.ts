import type { Env } from './env';

/**
 * Files live in KV (FILES_KV). Keys are never overwritten (each drawing save writes a new revision): KV's edge
 * cache can serve a stale value for a minute after an overwrite.
 */
export type StorageKind = 'kv';

export const KV_MAX_BYTES = 25 * 1024 * 1024;

export function activeStorage(env: Env): StorageKind | null {
  return env.FILES_KV ? 'kv' : null;
}

export async function putBlob(env: Env, key: string, body: ReadableStream | ArrayBuffer | string): Promise<void> {
  if (!env.FILES_KV) throw new Error('KV binding FILES_KV is missing');
  await env.FILES_KV.put(key, body);
}

export async function getBlob(env: Env, key: string): Promise<ReadableStream | null> {
  if (!env.FILES_KV) return null;
  return env.FILES_KV.get(key, 'stream');
}

/** A failed delete is only logged: the bytes stay in storage, with nothing pointing at them. */
export async function deleteBlob(env: Env, key: string): Promise<void> {
  try {
    await env.FILES_KV?.delete(key);
  } catch (err) {
    console.warn('deleteBlob failed', key, err);
  }
}

/** Where a file's bytes are: its own key (`blob`), or `files/<id>` for one uploaded before they had one. */
export const fileKey = (id: string, blob?: string | null) => (blob ? blob : `files/${id}`);
export const sealedFileKey = (id: string, suffix: string) => `files/${id}.e${suffix}`;
export const drawingKey = (id: string, rev: string, part: 'scene' | 'svg') =>
  `drawings/${id}/${rev}.${part === 'scene' ? 'excalidraw' : 'svg'}`;
