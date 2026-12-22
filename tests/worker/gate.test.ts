/**
 * The front door (worker/gate.ts, worker/auth.ts): nothing is served unless Cloudflare Access signed
 * the visitor in, plus the cross-site write guard and the security headers on every response.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index';
import { forgetAccessConfig } from '../../worker/setup';
import { divertedDb } from './cov-helpers';
import { accessToken, AUD, call, fetchPath, get, LOCAL, OWNER, post, PUBLIC, read, TEAM } from './helpers';

const withToken = (token: string) => ({ origin: PUBLIC, headers: { 'cf-access-jwt-assertion': token } });

/** Calls the Worker directly with changed settings (the test config can't vary per test). */
async function withEnv(overrides: Partial<Cloudflare.Env>, url: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url, init), { ...env, ...overrides }, ctx);
  await waitOnExecutionContext(ctx);
  return read(res);
}

describe('Cloudflare Access check', () => {
  it('lets localhost through only in local development', async () => {
    expect((await get('/me')).body).toMatchObject({ via: 'local', verified: false });
    const off = await withEnv({ LOCAL_DEV: undefined }, `${LOCAL}/api/me`);
    expect(off.status).toBe(403);
    expect(off.body.error).toBe('access_required');
  });

  it('never applies LOCAL_DEV to a public hostname', async () => {
    const res = await get('/me', { origin: PUBLIC });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('access_required');
  });

  it('serves nothing until Access is configured, not even the app shell', async () => {
    for (const overrides of [{ ACCESS_AUD: '' }, { ACCESS_TEAM_DOMAIN: 'https://evil.example.com' }]) {
      const api = await withEnv(overrides, `${PUBLIC}/api/bootstrap`);
      expect(api.status).toBe(503);
      expect(api.body.error).toBe('access_not_configured');
      const page = await withEnv(overrides, `${PUBLIC}/`);
      expect(page.status).toBe(503);
      expect(page.headers.get('content-type')).toContain('text/html');
      expect(page.body).toContain('isn’t connected to Cloudflare Access');
    }
  });

  it('echoes nothing unsafe from an unverified token on the setup page', async () => {
    const setup = { ACCESS_AUD: '', SETUP_PASSWORD: 'correct horse battery staple' };
    const token = await accessToken({ iss: 'https://<script>alert(1)</script>.cloudflareaccess.com', aud: ['<img src=x>', 'b'.repeat(64)] });
    const page = await withEnv(setup, `${PUBLIC}/`, { headers: { 'cf-access-jwt-assertion': token } });
    expect(page.body).not.toContain('<script>alert');
    expect(page.body).not.toContain('<img src=x>');
    // The signed-in account is named as the one the claim lets in.
    const ok = await withEnv(setup, `${PUBLIC}/`, { headers: { 'cf-access-jwt-assertion': await accessToken() } });
    expect(ok.body).toContain(OWNER);
    const sneaky = await accessToken({ email: '"><img src=x>@example.com' });
    const page2 = await withEnv(setup, `${PUBLIC}/`, { headers: { 'cf-access-jwt-assertion': sneaky } });
    expect(page2.body).toContain('<form');
    expect(page2.body).not.toContain('<img src=x>');
  });

  it('accepts a valid token from the header or the CF_Authorization cookie', async () => {
    const token = await accessToken();
    const viaHeader = await get('/me', withToken(token));
    expect(viaHeader.status).toBe(200);
    expect(viaHeader.body).toMatchObject({ email: OWNER, verified: true, via: 'access' });
    const viaCookie = await get('/me', { origin: PUBLIC, headers: { cookie: `other=1; CF_Authorization=${token}` } });
    expect(viaCookie.status).toBe(200);
  });

  it('matches the allow list without regard to case', async () => {
    const res = await get('/me', withToken(await accessToken({ email: OWNER.toUpperCase() })));
    expect(res.status).toBe(200);
  });

  const rejected: Array<[string, () => Promise<string>, number, string]> = [
    ['another audience', () => accessToken({ aud: ['c'.repeat(64)] }), 401, 'unauthorized'],
    ['another team', () => accessToken({ iss: 'https://other.cloudflareaccess.com' }), 401, 'unauthorized'],
    ['an expired token', () => accessToken({ exp: Math.floor(Date.now() / 1000) - 120 }), 401, 'unauthorized'],
    ['a token not valid yet', () => accessToken({ nbf: Math.floor(Date.now() / 1000) + 600 }), 401, 'unauthorized'],
    ['a token without exp', () => accessToken({ exp: undefined }), 401, 'unauthorized'],
    ['an unknown key id', () => accessToken({}, { kid: 'nope' }), 401, 'unauthorized'],
    ['alg none', () => accessToken({}, { alg: 'none' }), 401, 'unauthorized'],
    ['HS256', () => accessToken({}, { alg: 'HS256' }), 401, 'unauthorized'],
    ['a garbled token', async () => 'not.a.token', 401, 'unauthorized'],
    ['an account off the allow list', () => accessToken({ email: 'someone@example.com' }), 403, 'not_allowed'],
    ['a token without an email', () => accessToken({ email: undefined }), 403, 'not_allowed'],
  ];
  for (const [name, make, status, code] of rejected) {
    it(`refuses ${name}`, async () => {
      const res = await get('/bootstrap', withToken(await make()));
      expect(res.status).toBe(status);
      expect(res.body.error).toBe(code);
    });
  }

  it('refuses a token whose payload was changed after signing', async () => {
    const [head, , sig] = (await accessToken()).split('.');
    const forged = btoa(JSON.stringify({ aud: [AUD], iss: TEAM, email: OWNER, exp: 9999999999 })).replace(/=+$/, '');
    const res = await get('/bootstrap', withToken(`${head}.${forged}.${sig}`));
    expect(res.status).toBe(401);
  });

  it('refuses the app shell and its files to visitors without a token', async () => {
    for (const path of ['/', '/note/abc123', '/assets/index.js', '/sw.js', '/manifest.webmanifest']) {
      const res = await fetchPath(path, {}, PUBLIC);
      expect(res.status, path).toBe(403);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('cache-control')).toBe('no-store');
      await res.body?.cancel();
    }
  });
});

describe('when its settings can’t be read', () => {
  // As deployed from the public repository: the settings claimed on the setup page are in the database.
  const fresh = { ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '' };
  const readFails = (message: string) => divertedDb((sql) => sql.startsWith('SELECT value FROM kb_meta WHERE key = ?'), new Error(message));
  const QUOTA = 'D1_ERROR: Your account has exceeded D1’s free tier daily row read limit. Upgrade or wait until tomorrow.';
  beforeEach(() => {
    forgetAccessConfig();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('says a used-up daily allowance as the API does: 429, and when it resets, for the API and the app’s pages', async () => {
    const before = Date.now();
    const midnight = Date.UTC(new Date(before).getUTCFullYear(), new Date(before).getUTCMonth(), new Date(before).getUTCDate() + 1);
    const api = await withEnv({ ...fresh, DB: readFails(QUOTA) }, `${PUBLIC}/api/bootstrap`);
    expect(api.status).toBe(429);
    expect(api.body).toEqual({ error: 'quota_exceeded', message: expect.stringContaining('midnight UTC'), resetAt: midnight });
    expect(Number(api.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(Number(api.headers.get('retry-after'))).toBeLessThanOrEqual(86_400);
    const shell = await withEnv({ ...fresh, DB: readFails(QUOTA) }, `${PUBLIC}/`);
    expect(shell.status).toBe(429);
    expect(shell.headers.get('content-type')).toContain('text/html');
    expect(shell.body).toContain('midnight UTC');
    expect(Number(shell.headers.get('retry-after'))).toBeGreaterThan(0);
    const form = await withEnv({ ...fresh, SETUP_PASSWORD: 'correct horse battery staple', DB: readFails(QUOTA) }, `${PUBLIC}/__setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC },
      body: 'password=x',
      redirect: 'manual',
    });
    expect(form.status).toBe(429);
    expect(form.body).toContain('midnight UTC');
  });

  it('still calls any other failure a passing one, to try again in a moment', async () => {
    const api = await withEnv({ ...fresh, DB: readFails('D1_ERROR: Network connection lost.') }, `${PUBLIC}/api/bootstrap`);
    expect([api.status, api.body.error]).toEqual([503, 'unavailable']);
    expect(api.headers.get('retry-after')).toBeNull();
    const shell = await withEnv({ ...fresh, DB: readFails('D1_ERROR: Network connection lost.') }, `${PUBLIC}/`);
    expect(shell.status).toBe(503);
    expect(shell.body).toContain('can’t read its settings');
  });
});

describe('cross-site write guard', () => {
  it('refuses writes without the client header, even when signed in', async () => {
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      const res = await call(method, '/notes', { title: 'x' }, { noClientHeader: true });
      expect(res.status, method).toBe(403);
    }
    const signedIn = await call('POST', '/notes', { title: 'x' }, { ...withToken(await accessToken()), noClientHeader: true });
    expect(signedIn.status).toBe(403);
  });

  it('refuses what another site’s page asks for (Fetch Metadata), but lets links from elsewhere open pages', async () => {
    const token = await accessToken();
    const from = (mode: string, site = 'cross-site') => ({ 'cf-access-jwt-assertion': token, 'sec-fetch-site': site, 'sec-fetch-mode': mode });
    // A read fetched by another site, even with the visitor's own sign-in.
    const probe = await fetchPath('/api/bootstrap', { headers: from('no-cors') }, PUBLIC);
    expect(probe.status).toBe(403);
    expect(probe.headers.get('x-content-type-options')).toBe('nosniff');
    await probe.body?.cancel();
    const file = await fetchPath('/api/files/abc', { headers: from('cors') }, PUBLIC);
    expect(file.status).toBe(403);
    await file.body?.cancel();
    // Opened from a link on another site: the page loads just as it does opened directly. (Not as 200: the
    // page itself is there only once the app has been built, and these run before that on a clean checkout.)
    const direct = await fetchPath('/', { headers: from('navigate', 'none') }, PUBLIC);
    const opened = await fetchPath('/', { headers: from('navigate') }, PUBLIC);
    expect(opened.status).toBe(direct.status);
    expect([200, 404]).toContain(opened.status);
    await direct.body?.cancel();
    await opened.body?.cancel();
    // The app's own requests, and ones that say nothing (older browsers), are as before.
    const own = await fetchPath('/api/bootstrap', { headers: from('cors', 'same-origin') }, PUBLIC);
    expect(own.status).toBe(200);
    await own.body?.cancel();
  });

  it('never grants a CORS preflight', async () => {
    const res = await fetchPath('/api/notes', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-kb-client' },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('access-control-allow-headers')).toBeNull();
    await res.body?.cancel();
  });
});

describe('response headers', () => {
  const common = {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
  };

  it('puts the security headers on API replies, and keeps note data out of caches', async () => {
    const res = await get('/bootstrap');
    expect(Object.fromEntries(Object.keys(common).map((k) => [k, res.headers.get(k)]))).toEqual(common);
    expect(res.headers.get('strict-transport-security')).toMatch(/max-age=\d+/);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('puts them on errors and refusals too', async () => {
    for (const res of [await get('/notes/missing-note-id'), await get('/nope'), await get('/me', { origin: PUBLIC })]) {
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
    }
    const page = await fetchPath('/', {}, PUBLIC);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    await page.body?.cancel();
  });

  it('answers unknown API paths with JSON, never the app shell', async () => {
    const res = await get('/does/not/exist');
    expect(res.status).toBe(404);
    // Not 'not_found': the app reads that as a note deleted on another device.
    expect(res.body.error).toBe('no_route');
  });

  it('sends something shared before the app is set up on a device back to the app, unread', async () => {
    const form = new FormData();
    form.set('text', 'A thought');
    const res = await fetchPath('/share', { method: 'POST', body: form, redirect: 'manual' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/?share=unavailable');
    // Still behind the gate, like everything else.
    const outside = await fetchPath('/share', { method: 'POST', body: form, redirect: 'manual' }, PUBLIC);
    expect(outside.status).not.toBe(303);
  });

  it('clears the browser cache for the site on sign-out', async () => {
    const res = await post('/signout');
    expect(res.status).toBe(200);
    expect(res.headers.get('clear-site-data')).toBe('"cache"');
  });

  it('does not leak server error details', async () => {
    const res = await post('/notes', '{not json', { headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'bad_json', message: expect.any(String) });
  });
});
