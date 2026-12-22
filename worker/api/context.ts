/** The API (mounted at /api by index.ts): guard against other sites' writes, schema check, and shared route helpers. */
import { type Context, Hono } from 'hono';
import { type AppEnv } from '../env';
import { ensureSchema } from '../schema';
import { activeStorage, KV_MAX_BYTES } from '../storage';
import { assert, HttpError, isDailyQuota, isId, QUOTA_MESSAGE, quotaReset } from '../util';

export type Ctx = Context<AppEnv>;

export const api = new Hono<AppEnv>();

// The gate in front (gate.ts, index.ts) has already signed the visitor in through Access.
api.use('*', async (c, next) => {
  // CSRF guard: browsers can't add custom headers cross-origin without a CORS preflight, which this API never grants.
  const method = c.req.method;
  if (method !== 'GET' && method !== 'HEAD' && c.req.header('x-kb-client') !== '1') {
    return c.json({ error: 'forbidden', message: 'Missing client header.' }, 403);
  }

  await ensureSchema(c.env.DB);
  await next();
  // Note data must never sit in a shared cache or the browser's disk cache.
  if (!c.res.headers.has('Cache-Control')) c.res.headers.set('Cache-Control', 'private, no-store');
});

/** The request's JSON body, which every route expects to be an object (null, a list or a number is a 400). */
export async function readJson<T = Record<string, unknown>>(c: Ctx): Promise<T> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new HttpError(400, 'bad_json', 'Request body must be JSON.');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, 'bad_json', 'Request body must be a JSON object.');
  return body as T;
}

export function idParam(c: Ctx, name = 'id'): string {
  const id = c.req.param(name);
  assert(isId(id), 400, 'bad_id', 'Invalid id.');
  return id;
}

export async function meInfo(c: Ctx) {
  const user = c.get('user');
  return {
    email: user.email,
    verified: user.verified,
    via: user.via,
    storage: activeStorage(c.env),
    maxUploadBytes: KV_MAX_BYTES,
  };
}

/** One item of a list sent in a request: an object, or the request is refused (400) rather than failing (500). */
export function objectItem(raw: unknown): Record<string, unknown> {
  assert(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 400, 'bad_request', 'Each item in the list must be an object.');
  return raw as Record<string, unknown>;
}

export function handleError(err: Error, c: Ctx) {
  if (err instanceof HttpError) {
    return c.json({ error: err.code, message: err.message }, err.status as 400);
  }
  // A daily allowance used up: the app is told when it resets, and doesn't try again before then.
  if (isDailyQuota(err)) {
    console.error(err);
    const { resetAt, retryAfter } = quotaReset();
    return c.json({ error: 'quota_exceeded', message: QUOTA_MESSAGE, resetAt }, 429, { 'Retry-After': String(retryAfter) });
  }
  // Details go to the Worker logs, not to the browser.
  console.error(err);
  return c.json({ error: 'server_error', message: 'Something went wrong on the server. Try again in a moment.' }, 500);
}

api.onError(handleError);
