/**
 * Helpers for the cov-*.test.ts files: a database that answers chosen queries differently, to play out races and failures the real one
 * can't be made to produce on demand.
 */
import { env } from 'cloudflare:workers';
import { withEnv } from './api-helpers';
import { LOCAL } from './helpers';

/**
 * The real database, except that a statement whose SQL passes `match` gets `answer` in place of its
 * result (`first()`, `all()` or `run()`): a value, or an Error to throw. `times` limits how often.
 */
export function divertedDb(match: (sql: string) => boolean, answer: unknown, times = Infinity): D1Database {
  let left = times;
  const real = env.DB;
  const diverted = (sql: string) => {
    const reply = async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const stmt = { bind: () => stmt, first: reply, all: reply, run: reply, raw: reply };
    return stmt;
  };
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          if (left > 0 && match(sql)) {
            left--;
            return diverted(sql);
          }
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as D1Database;
}

/**
 * The real database, except that statements whose SQL passes `match` fail when they're run, on their
 * own or in a batch (which then fails whole, as D1's does): a write that doesn't get through.
 */
export function failingDb(match: (sql: string) => boolean, error = new Error('D1_ERROR: Network connection lost.')): D1Database {
  const failing = new WeakSet<object>();
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const out = new Proxy(stmt, {
      get(target, prop) {
        if (prop === 'bind') return (...values: unknown[]) => wrap(target.bind(...values));
        if (prop === 'first' || prop === 'run' || prop === 'all' || prop === 'raw') return () => Promise.reject(error);
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    failing.add(out);
    return out;
  };
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => (match(sql) ? wrap(target.prepare(sql)) : target.prepare(sql));
      if (prop === 'batch') {
        return (stmts: D1PreparedStatement[]) => (stmts.some((s) => failing.has(s)) ? Promise.reject(error) : target.batch(stmts));
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as D1Database;
}

/** Calls /api<path> with changed bindings, the way the app does (client header, JSON or raw body). */
export function callWith(overrides: Record<string, unknown>, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { 'x-kb-client': '1', ...headers };
  let payload: BodyInit | undefined;
  if (body instanceof Uint8Array || typeof body === 'string') {
    payload = body as BodyInit;
    // A Request made here (unlike one through the Worker's own fetch) doesn't get a length by itself.
    h['content-length'] ??= String(typeof body === 'string' ? new TextEncoder().encode(body).length : body.length);
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    h['content-type'] ??= 'application/json';
  }
  return withEnv(overrides, `${LOCAL}/api${path}`, { method, headers: h, body: payload });
}
