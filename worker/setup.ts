/**
 * Which Cloudflare Access application this Lumen trusts: valid ACCESS_TEAM_DOMAIN and ACCESS_AUD variables
 * win without reading the database; otherwise what was recorded when the owner first signed in (claim).
 * Anyone can get a validly signed token from a Zero Trust team of their own, and a new Lumen is reachable
 * before Access is in front of it. So the token isn't asked which application to trust: Cloudflare is (guardingTeam).
 */
import type { Env } from './env';
import { audiencesOf, isAudTag, isPlainEmail, normalizeTeamDomain, parseList, verifyAccessJwt } from './auth';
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
/** A claimed setting is read again this often, so starting setup over takes effect within a minute. */
const CACHE_MS = 60_000;
/** Access applications trusted at once: one for each address, and the ones they replaced. */
const MAX_AUDIENCES = 5;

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

/** The variables' answer, which wins; null unless both required ones are set. */
function fromVariables(env: Env): { team: string; audiences: string[] } | null {
  const team = normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN);
  const audiences = parseList(env.ACCESS_AUD);
  return team && audiences.length ? { team, audiences } : null;
}

/** Throws only if the database is needed and can't be read, which the gate turns into "try again". */
export async function accessConfig(env: Env): Promise<AccessConfig | null> {
  const allowedVar = lower(parseList(env.ACCESS_ALLOWED_EMAILS));
  const vars = fromVariables(env);
  if (vars) return { ...vars, allowed: allowedVar };
  const claimed = await readClaimed(env.DB);
  if (!claimed) return null;
  return { team: claimed.team, audiences: claimed.aud, allowed: allowedVar.length ? allowedVar : claimed.emails };
}

/** Where Cloudflare says, to anyone, whether Access guards an address and whose it is. Lumen has nothing there itself. */
const GUARD_PATH = '/.well-known/cloudflare-access-protected-resource/';

/**
 * The Zero Trust team whose Access guards this address, from Cloudflare itself; null if none does. Only the
 * owner's account can put Access in front of its own Worker, so that team is the owner's.
 * The request must go in by the front door, which takes global_fetch_strictly_public (wrangler.jsonc).
 */
async function guardingTeam(url: string): Promise<string | null> {
  try {
    const res = await fetch(new URL(GUARD_PATH, url), { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const about = (await res.json()) as { protected?: unknown; team_domain?: unknown };
    return about.protected === true && typeof about.team_domain === 'string' ? normalizeTeamDomain(about.team_domain) : null;
  } catch (err) {
    console.warn('No answer about who guards this address:', (err as Error).message);
    return null;
  }
}

/**
 * The first account Access lets in to a new Lumen becomes its owner. For the owner, it also takes on an
 * application that is new since: Access turned off and on again, or guarding a second address.
 * Someone else gets the owner's settings back, for the gate to refuse them by. Null if the sign-in isn't
 * one through the application guarding this address. Throws only if the database can't be used.
 */
export async function claim(env: Env, url: string, token: string): Promise<AccessConfig | null> {
  if (fromVariables(env)) return null;
  const team = await guardingTeam(url);
  if (!team) return null;
  let email: string;
  let aud: string[];
  try {
    const payload = await verifyAccessJwt(token, team, null);
    // A service token has no email, and can't own a Lumen.
    if (typeof payload.email !== 'string' || !isPlainEmail(payload.email)) return null;
    email = payload.email.toLowerCase();
    aud = audiencesOf(payload).filter(isAudTag);
  } catch (err) {
    console.warn('Setup sign-in rejected:', (err as Error).message);
    return null;
  }
  const before = await readClaimed(env.DB);
  if (!aud.length || (before && before.team !== team)) return null;
  if (before && !before.emails.includes(email)) return { team, audiences: aud, allowed: before.emails };
  const value: Claimed = { team, aud: [...new Set([...(before?.aud ?? []), ...aud])].slice(-MAX_AUDIENCES), emails: [email] };
  // Only the first claim counts: one that lands meanwhile stays.
  await env.DB.prepare(before ? `UPDATE kb_meta SET value = ?2 WHERE key = ?1` : `INSERT INTO kb_meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO NOTHING`)
    .bind(CONFIG_KEY, JSON.stringify(value))
    .run();
  forgetAccessConfig();
  return accessConfig(env);
}
