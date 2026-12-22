const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function newId(length = 14): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (const b of bytes) out += ALPHABET[b % 62];
  return out;
}

export const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

/** Ids key plain objects on the device, so "__proto__" (would replace the prototype) and the like are refused. */
export function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value) && !Object.hasOwn(Object.prototype, value);
}

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

export function assert(condition: unknown, status: number, code: string, message?: string): asserts condition {
  if (!condition) throw new HttpError(status, code, message);
}

// A Cloudflare free-tier daily allowance used up (D1 rows, KV writes) resets at 00:00 UTC, so a retry
// before then only fails again: the app is told when to come back.
const DAILY_LIMIT = /\b(?:daily|for the day|per day|free tier)\b/i;
const OVER = /exceed|limit/i;

export const QUOTA_MESSAGE = 'Lumen has used up one of Cloudflare’s free daily allowances. It resets at midnight UTC.';

export function isDailyQuota(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return DAILY_LIMIT.test(text) && OVER.test(text);
}

/** The next 00:00 UTC, and the seconds until then for Retry-After. */
export function quotaReset(now = Date.now()): { resetAt: number; retryAfter: number } {
  const d = new Date(now);
  const resetAt = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return { resetAt, retryAfter: Math.max(1, Math.ceil((resetAt - now) / 1000)) };
}

/** D1 rows are limited to ~2 MB; keep note bodies well below that. */
export const MAX_CONTENT_BYTES = 1_800_000;

/** Text a page of notes or versions carries at most (but always one row): 50 snapshots of a large note would pass the Worker's 128 MB. */
export const PAGE_TEXT = 8_000_000;

/**
 * A page of what `select` finds (ordered by `key`, which it selects along with `content`), at most `limit` rows
 * and cut once their text passes PAGE_TEXT. `next` is the `key` to carry on after, null at the end.
 */
export async function textPage<T extends { content: string }>(
  db: D1Database,
  key: 'id' | 'seq',
  select: string,
  binds: unknown[],
  limit: number,
): Promise<{ rows: T[]; next: number | null }> {
  const { results } = await db
    .prepare(
      `SELECT * FROM (SELECT *, SUM(length(content)) OVER (ORDER BY ${key} ROWS UNBOUNDED PRECEDING) AS page_text
       FROM (${select} ORDER BY ${key} LIMIT ?)) WHERE page_text - length(content) < ${PAGE_TEXT} ORDER BY ${key}`,
    )
    .bind(...binds, limit)
    .all<T & { page_text: number }>();
  const last = results.at(-1) as (T & { page_text: number } & Record<string, number>) | undefined;
  const more = !!last && (results.length === limit || last.page_text >= PAGE_TEXT);
  return { rows: results.map(({ page_text: _p, ...row }) => row as unknown as T), next: more ? last[key] : null };
}

export interface NoteRow {
  seq: number;
  id: string;
  folder_id: string | null;
  title: string;
  content: string;
  excerpt: string;
  info: string;
  tags: string;
  pinned: number;
  version: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  /** 1 when end-to-end encrypted: the text lives only in `content` (ciphertext) and `sealed`. */
  enc: number;
  /** JSON object of ciphertexts: t (title), g (tags), p (preview: excerpt and info). */
  sealed: string;
  /** The key generation its ciphertext was written under (see the keyring). */
  kgen?: number;
}

export type NoteMeta = Omit<NoteRow, 'seq' | 'content' | 'tags' | 'pinned' | 'info' | 'enc' | 'sealed'> & {
  tags: string[];
  pinned: boolean;
  info: Record<string, unknown>;
  enc: boolean;
  sealed: Sealed;
};

function parseJson<T>(value: string | undefined, fallback: T): T {
  try {
    return value ? (JSON.parse(value) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function toMeta(row: Omit<NoteRow, 'seq' | 'content'> & { content?: string }): NoteMeta {
  return {
    id: row.id,
    folder_id: row.folder_id,
    title: row.title,
    excerpt: row.excerpt,
    info: parseJson<Record<string, unknown>>(row.info, {}),
    tags: parseJson<string[]>(row.tags, []),
    pinned: !!row.pinned,
    version: row.version,
    created_at: row.created_at,
    updated_at: row.updated_at,
    deleted_at: row.deleted_at,
    enc: !!row.enc,
    sealed: parseJson<Sealed>(row.sealed, {}),
  };
}

export const META_COLUMNS =
  'id, folder_id, title, excerpt, info, tags, pinned, version, created_at, updated_at, deleted_at, enc, sealed';

/* ------------------------------------------------- end-to-end encryption --- */

/**
 * "e1:" + base64url(12-byte IV, AES-GCM output). The Worker never decrypts; it checks the shape so
 * plaintext can't be stored by mistake where ciphertext belongs.
 */
const CIPHER_RE = /^e1:[A-Za-z0-9_-]{38,}$/;

export function isCipher(value: unknown, maxLength = 2_500_000): value is string {
  return typeof value === 'string' && value.length <= maxLength && CIPHER_RE.test(value);
}

/** The encrypted fields of a note: title, tags, and preview (excerpt and list summary). */
export interface Sealed {
  t?: string;
  g?: string;
  p?: string;
}

/** The sealed fields present in a request, each checked to be ciphertext; null if any isn't. */
export function cleanSealed(value: unknown, allowed: Array<keyof Sealed> = ['t', 'g', 'p']): Sealed | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Sealed = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (!allowed.includes(key as keyof Sealed) || !isCipher(v, 200_000)) return null;
    out[key as keyof Sealed] = v;
  }
  return out;
}

/** A stored `sealed` column (JSON of ciphertexts), tolerant of anything malformed. */
export function parseSealed(value: string | null | undefined): Sealed {
  try {
    const parsed = value ? (JSON.parse(value) as unknown) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Sealed) : {};
  } catch {
    return {};
  }
}
