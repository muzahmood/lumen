/**
 * Setting up a new Lumen (worker/setup.ts and the setup page in worker/gate.ts): deployed without Access
 * variables, it shows only the setup page until Access guards its address, and belongs to the first
 * account Access lets in. These run the real Worker with the Access variables taken away, as on a fresh
 * deploy; `front` plays what Cloudflare answers someone signed out who asks for Lumen's address.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index';
import { ensureSchema } from '../../worker/schema';
import { forgetAccessConfig } from '../../worker/setup';
import { accessToken, AUD, OWNER, PUBLIC, read, TEAM } from './helpers';

const OTHER = 'someone-else@example.com';
const STRANGER_TEAM = 'https://stranger-team.cloudflareaccess.com';
const NEW_AUD = 'b'.repeat(64);
/** As first deployed: no Access variables. */
const FRESH: Partial<Cloudflare.Env> = { ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '', ACCESS_ALLOWED_EMAILS: '' };

const guardedBy = (team = TEAM) => () => Response.json({ resource: PUBLIC, protected: true, team_domain: new URL(team).hostname });
/** Access is off: the question comes round to Lumen itself, which shows its setup page. */
const unguarded = () => new Response('Finish setting up your Lumen', { status: 503 });
let front: () => Response;
let asked: string[];

async function visit(path: string, headers: Record<string, string> = {}, overrides: Partial<Cloudflare.Env> = FRESH) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(new URL(path, PUBLIC), { headers, redirect: 'manual' }), { ...env, ...overrides }, ctx);
  await waitOnExecutionContext(ctx);
  return read(res);
}

const signedIn = async (claims: Record<string, unknown> = {}) => ({ 'cf-access-jwt-assertion': await accessToken(claims) });

async function stored() {
  const row = await env.DB.prepare(`SELECT value FROM kb_meta WHERE key = 'access_config'`).first<{ value: string }>();
  return row ? JSON.parse(row.value) : null;
}

beforeEach(async () => {
  await ensureSchema(env.DB);
  await env.DB.prepare(`DELETE FROM kb_meta WHERE key = 'access_config'`).run();
  forgetAccessConfig();
  front = guardedBy();
  asked = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname.endsWith('.cloudflareaccess.com')) return real(input, init);
    // Followed, some other address could answer for this one.
    expect(init?.redirect).toBe('manual');
    asked.push(url.href);
    return front();
  });
});
afterEach(() => vi.restoreAllMocks());

describe('the setup page', () => {
  it('says how to turn on Access, and asks for nothing', async () => {
    const page = await visit('/');
    expect(page.status).toBe(503);
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.body).toContain('Finish setting up your Lumen');
    expect(page.body).toContain('isn’t connected to Cloudflare Access');
    expect(page.body).toContain('Enable access');
    expect(page.body).toContain('Change the scope to All traffic.');
    // Links to Cloudflare open in a tab of their own, and only to pages whose address holds (those inside Zero Trust move).
    for (const href of ['https://one.dash.cloudflare.com/', 'https://dash.cloudflare.com/?to=/:account/workers-and-pages']) {
      expect(page.body).toContain(`<a href="${href}" target="_blank" rel="noopener noreferrer">`);
    }
    expect(page.body).toContain('<code>kb.example.test</code>');
    expect(page.body).not.toContain('<form');
    // The API stays closed and says so in JSON.
    const api = await visit('/api/bootstrap');
    expect(api.status).toBe(503);
    expect(api.body.error).toBe('access_not_configured');
    // Nobody signed in, so nothing to ask Cloudflare (nor to go round in circles about).
    expect(asked).toEqual([]);
  });

  it('on workers.dev, links straight to this Worker’s access form', async () => {
    const page = await visit('https://my-lumen.someone.workers.dev/');
    expect(page.body).toContain('<a href="https://dash.cloudflare.com/?to=/:account/workers/services/view/my-lumen/production/security?add_policy"');
  });
});

describe('claiming a new Lumen', () => {
  it('opens it for the first account Access lets in, and for that account alone', async () => {
    const me = await visit('/api/me', await signedIn());
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ email: OWNER, verified: true, via: 'access' });
    expect(asked).toEqual([`${PUBLIC}/.well-known/cloudflare-access-protected-resource/`]);
    expect(await stored()).toEqual({ team: TEAM, aud: [AUD], emails: [OWNER] });

    const other = await visit('/api/me', await signedIn({ email: OTHER }));
    expect(other.status).toBe(403);
    expect(other.body.error).toBe('not_allowed');
    // Signed out (no token): the address isn't open to anyone.
    expect((await visit('/api/me')).status).toBe(403);
    expect(await stored()).toMatchObject({ emails: [OWNER] });
    // Asked once: from then on it knows.
    expect(asked).toHaveLength(1);
  });

  it('isn’t claimed before Access guards the address, however real the sign-in', async () => {
    front = unguarded;
    for (const headers of [await signedIn(), await signedIn({ iss: STRANGER_TEAM, email: OTHER })]) {
      const page = await visit('/', headers);
      expect(page.status).toBe(503);
      expect(page.body).toContain('Access isn’t guarding this address yet');
    }
    front = () => {
      throw new Error('network');
    };
    expect((await visit('/api/me', await signedIn())).status).toBe(503);
    expect(await stored()).toBeNull();
  });

  it('refuses a stranger’s sign-in from a team of their own', async () => {
    expect((await visit('/api/me', await signedIn({ iss: STRANGER_TEAM, email: OTHER }))).status).toBe(503);
    expect(await stored()).toBeNull();
    expect((await visit('/api/me', await signedIn())).status).toBe(200);
  });

  it('refuses a forged or expired sign-in, and one without an email', async () => {
    const [head, , sig] = (await accessToken()).split('.');
    const body = btoa(JSON.stringify({ aud: [AUD], iss: TEAM, email: 'attacker@example.com', exp: Math.floor(Date.now() / 1000) + 600 }))
      .replace(/=+$/, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    const bad = [
      { 'cf-access-jwt-assertion': `${head}.${body}.${sig}` },
      { 'cf-access-jwt-assertion': 'not.a.token' },
      await signedIn({ exp: 1000 }),
      await signedIn({ email: undefined, common_name: 'a-service-token' }),
      await signedIn({ email: '"><img src=x>@example.com' }),
      await signedIn({ aud: ['<img src=x>'] }),
    ];
    for (const headers of bad) {
      const page = await visit('/', headers);
      expect(page.status).toBe(503);
      expect(page.body).not.toContain('<img');
    }
    expect(await stored()).toBeNull();
  });

  it('takes only a plain yes from Cloudflare as the answer', async () => {
    const team_domain = new URL(TEAM).hostname;
    for (const answer of [
      { team_domain },
      { protected: false, team_domain },
      { protected: 'true', team_domain },
      { protected: true },
      { protected: true, team_domain: 'evil.example' },
      { protected: true, team_domain: `${team_domain}.evil.example` },
      { protected: true, team_domain: `http://${team_domain}` },
      null,
    ]) {
      front = () => Response.json(answer);
      expect((await visit('/api/me', await signedIn())).status, JSON.stringify(answer)).toBe(503);
    }
    front = () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } });
    expect((await visit('/api/me', await signedIn())).status).toBe(503);
    expect(await stored()).toBeNull();
  });

  it('keeps the first owner when another claim lands between looking and writing', async () => {
    const first = JSON.stringify({ team: TEAM, aud: [AUD], emails: [OWNER] });
    const DB = new Proxy(env.DB, {
      get(db, key) {
        if (key !== 'prepare') return Reflect.get(db, key).bind(db);
        return (sql: string) => {
          if (!sql.startsWith('INSERT INTO kb_meta')) return db.prepare(sql);
          const run = async (...values: unknown[]) => {
            await db.prepare(`INSERT INTO kb_meta (key, value) VALUES ('access_config', ?)`).bind(first).run();
            return db.prepare(sql).bind(...values).run();
          };
          return { bind: (...values: unknown[]) => ({ run: () => run(...values) }) };
        };
      },
    });
    const late = await visit('/api/me', await signedIn({ email: OTHER }), { ...FRESH, DB });
    expect([late.status, late.body.error]).toEqual([403, 'not_allowed']);
    expect(await stored()).toEqual(JSON.parse(first));
  });

  it('lets the variables have the last word: they replace a claimed setup, and the allow list alone overrides its account', async () => {
    await visit('/api/me', await signedIn());
    const vars = { ...FRESH, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ACCESS_ALLOWED_EMAILS: OTHER };
    expect((await visit('/api/me', await signedIn(), vars)).status).toBe(403);
    expect((await visit('/api/me', await signedIn({ email: OTHER }), vars)).status).toBe(200);
    const listOnly = { ...FRESH, ACCESS_ALLOWED_EMAILS: `${OTHER}, ${OWNER}` };
    expect((await visit('/api/me', await signedIn({ email: OTHER }), listOnly)).status).toBe(200);
  });
});

describe('a new Access application (turned off and on again, or on a second address)', () => {
  beforeEach(async () => {
    expect((await visit('/api/me', await signedIn())).status).toBe(200);
  });

  it('is taken on when the owner signs in, and the old one still counts', async () => {
    expect((await visit('/api/me', await signedIn({ aud: [NEW_AUD] }))).status).toBe(200);
    expect(await stored()).toEqual({ team: TEAM, aud: [AUD, NEW_AUD], emails: [OWNER] });
    expect((await visit('/api/me', await signedIn())).status).toBe(200);
  });

  it('isn’t for anyone else, nor for one that doesn’t guard this address', async () => {
    const other = await visit('/api/me', await signedIn({ aud: [NEW_AUD], email: OTHER }));
    expect([other.status, other.body.error]).toEqual([403, 'not_allowed']);
    // Another team in front of the address: not the one it was set up with.
    front = guardedBy(STRANGER_TEAM);
    expect((await visit('/api/me', await signedIn({ aud: [NEW_AUD], iss: STRANGER_TEAM }))).status).toBe(401);
    front = unguarded;
    expect((await visit('/api/me', await signedIn({ aud: [NEW_AUD] }))).status).toBe(401);
    // An expired sign-in is just that: no reason to ask Cloudflare again.
    asked = [];
    expect((await visit('/api/me', await signedIn({ aud: [NEW_AUD], exp: 1000 }))).status).toBe(401);
    expect(asked).toEqual([]);
    expect(await stored()).toEqual({ team: TEAM, aud: [AUD], emails: [OWNER] });
  });

  it('changes nothing when the variables are set', async () => {
    const vars = { ...FRESH, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ACCESS_ALLOWED_EMAILS: OWNER };
    asked = [];
    expect((await visit('/api/me', await signedIn({ aud: [NEW_AUD] }), vars)).status).toBe(401);
    expect(asked).toEqual([]);
  });
});
