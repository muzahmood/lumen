/**
 * Which Cloudflare Access application this Lumen trusts: valid ACCESS_TEAM_DOMAIN and ACCESS_AUD variables
 * win without reading the database; otherwise what the owner claimed on the setup page (gate.ts).
 * A new Lumen is reachable before Access is in front of it, and anyone can get a validly signed token from
 * a Zero Trust team of their own, so a claim also needs SETUP_PASSWORD, a secret only the deployer knows.
 */
import type { Env } from './env';
import { isAudTag, normalizeTeamDomain, parseList } from './auth';
import { ensureSchema } from './schema';

export interface AccessConfig {
  team: string;
  audiences: string[];
  /** Lowercased. Empty: anyone the Access policy lets in. */
  allowed: string[];
}

interface Claimed {
  team: string;
  aud: string[];
  emails: string[];
}

const CONFIG_KEY = 'access_config';
const FAILURES_KEY = 'setup_failures';
/** A claimed setting is read again this often, so starting setup over takes effect within a minute. */
const CACHE_MS = 60_000;
/** Shorter setup passwords are refused: the form is reachable by anyone until it's used. */
export const MIN_SETUP_PASSWORD = 12;
export const MAX_SETUP_FAILURES = 10;
export const SETUP_FAILURE_WINDOW_MS = 60 * 60 * 1000;

let cache: { at: number; value: Claimed } | null = null;

/** Drops this instance's copy of the claimed setting (after a claim, and in tests). */
export function forgetAccessConfig() {
  cache = null;
}

const lower = (list: string[]) => list.map((e) => e.toLowerCase());

function parseClaimed(raw: string): Claimed | null {
  try {
    const v = JSON.parse(raw) as Partial<Claimed>;
    const team = normalizeTeamDomain(v.team);
    const aud = Array.isArray(v.aud) ? v.aud.filter((a): a is string => typeof a === 'string' && isAudTag(a)) : [];
    const emails = Array.isArray(v.emails) ? lower(v.emails.filter((e): e is string => typeof e === 'string' && e.includes('@'))) : [];
    if (!team || !aud.length) return null;
    return { team, aud, emails };
  } catch {
    return null;
  }
}

/** A claimed setting goes on being used this long when reading it again fails (D1 busy, a blip). */
const STALE_OK_MS = 24 * 60 * 60 * 1000;

/** Not finding a claim is never cached; a found one is, and is kept if reading it again fails. */
async function readClaimed(db: D1Database): Promise<Claimed | null> {
  const age = cache ? Date.now() - cache.at : Infinity;
  if (cache && age < CACHE_MS) return cache.value;
  try {
    await ensureSchema(db);
    const row = await db.prepare(`SELECT value FROM kb_meta WHERE key = ?`).bind(CONFIG_KEY).first<{ value: string }>();
    const value = row ? parseClaimed(row.value) : null;
    cache = value ? { at: Date.now(), value } : null;
    return value;
  } catch (err) {
    if (cache && age < STALE_OK_MS) {
      console.warn('Access settings could not be read again; using the ones held', err);
      return cache.value;
    }
    throw err;
  }
}

/** Throws only if the database is needed and can't be read, which the gate turns into "try again". */
export async function accessConfig(env: Env): Promise<AccessConfig | null> {
  const allowedVar = lower(parseList(env.ACCESS_ALLOWED_EMAILS));
  const team = normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN);
  const audiences = parseList(env.ACCESS_AUD);
  if (team && audiences.length) return { team, audiences, allowed: allowedVar };
  const claimed = await readClaimed(env.DB);
  if (!claimed) return null;
  return { team: claimed.team, audiences: claimed.aud, allowed: allowedVar.length ? allowedVar : claimed.emails };
}

/** Records the owner's claim. False if someone else's got there first (only the first one counts). */
export async function saveClaim(db: D1Database, claim: { team: string; aud: string[]; email: string }): Promise<boolean> {
  const value: Claimed = { team: claim.team, aud: claim.aud, emails: [claim.email.toLowerCase()] };
  const res = await db
    .prepare(`INSERT INTO kb_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`)
    .bind(CONFIG_KEY, JSON.stringify(value))
    .run();
  forgetAccessConfig();
  if (!res.meta.changes) return false;
  // Every team's count, and the one count older versions kept for all.
  await db.prepare(`DELETE FROM kb_meta WHERE key = ?1 OR key LIKE ?1 || ':%'`).bind(FAILURES_KEY).run();
  return true;
}

/**
 * Counts an attempt before it's checked, in one statement, so attempts sent at once can't all see the
 * old count and get through. A right password then clears the count (saveClaim). Counted per Access
 * team: anyone can sign in through a team of their own, and their guesses mustn't lock out the owner.
 */
export async function reserveSetupAttempt(db: D1Database, team: string): Promise<number> {
  const now = Date.now();
  const row = await db
    .prepare(
      `INSERT INTO kb_meta (key, value) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = CASE
         WHEN json_valid(value) AND ?3 - COALESCE(json_extract(value, '$.since'), 0) < ?4
           THEN json_set(value, '$.count', COALESCE(json_extract(value, '$.count'), 0) + 1)
         ELSE ?2
       END
       RETURNING json_extract(value, '$.count') AS count`,
    )
    .bind(`${FAILURES_KEY}:${team}`, JSON.stringify({ count: 1, since: now }), now, SETUP_FAILURE_WINDOW_MS)
    .first<{ count: number }>();
  return Number(row?.count ?? 1);
}

export function setupPasswordState(env: Env): 'ok' | 'missing' | 'short' {
  const p = env.SETUP_PASSWORD ?? '';
  if (!p.trim()) return 'missing';
  return p.length < MIN_SETUP_PASSWORD ? 'short' : 'ok';
}

/** Compares in constant time (by their SHA-256 digests, so the lengths don't show either). */
export async function setupPasswordMatches(given: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(given)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}
