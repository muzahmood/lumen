/**
 * How Lumen is talked to: only over HTTPS and an up-to-date TLS, only from its own pages, with headers
 * that keep every answer to them; who the allow list lets in; and what the server keeps of an encrypted
 * library beyond its ciphertext.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { withEnv } from './api-helpers';
import { accessToken, AUD, cipher, fetchPath, get, LOCAL, newNote, PUBLIC, read, resetLibrary, TEAM, testId, turnOnEncryption } from './helpers';
import worker from '../../worker/index';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';

const HTTP = PUBLIC.replace('https:', 'http:');

/** A request as it arrives at the edge over the given TLS version. */
async function over(tlsVersion: string | undefined, path: string, init: RequestInit = {}, origin = PUBLIC) {
  const ctx = createExecutionContext();
  const req = new Request(`${origin}${path}`, { ...init, cf: { tlsVersion } } as RequestInit);
  const res = await worker.fetch(req as Request<unknown, IncomingRequestCfProperties>, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe('plain http', () => {
  it('goes to the https address, with nothing read or sent, signed in or not', async () => {
    for (const headers of [{}, { 'cf-access-jwt-assertion': await accessToken() }]) {
      for (const path of ['/', '/note/abc?x=1', '/api/bootstrap']) {
        const res = await fetchPath(path, { headers, redirect: 'manual' }, HTTP);
        expect(res.status, path).toBe(308);
        expect(res.headers.get('location')).toBe(`${PUBLIC}${path}`);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.text()).toBe('');
      }
    }
  });

  it('is refused for anything sent, the setup form included', async () => {
    const token = await accessToken();
    for (const [path, method] of [['/api/notes', 'POST'], ['/api/notes/abcdefgh', 'DELETE'], ['/__setup', 'POST'], ['/share', 'POST']] as const) {
      const res = await read(await fetchPath(path, { method, body: method === 'POST' ? 'x=1' : undefined, headers: { 'cf-access-jwt-assertion': token, 'x-kb-client': '1' }, redirect: 'manual' }, HTTP));
      expect(res.status, path).toBe(403);
      expect(res.body.error).toBe('https_required');
    }
  });

  it('is fine on the computer itself (local development)', async () => {
    expect((await get('/me')).status).toBe(200);
  });
});

describe('outdated TLS', () => {
  it('is refused, pages and data', async () => {
    const headers = { 'cf-access-jwt-assertion': await accessToken() };
    for (const tls of ['TLSv1', 'TLSv1.1', 'SSLv3']) {
      const page = await over(tls, '/', { headers });
      expect(page.status, tls).toBe(403);
      expect(await page.text()).toContain('isn’t secure enough');
      const data = await read(await over(tls, '/api/bootstrap', { headers }));
      expect(data.status, tls).toBe(403);
      expect(data.body.error).toBe('tls_too_old');
    }
  });

  it('leaves TLS 1.2 and 1.3 (and a runtime that doesn’t say) alone', async () => {
    const headers = { 'cf-access-jwt-assertion': await accessToken() };
    for (const tls of ['TLSv1.2', 'TLSv1.3', undefined]) {
      const res = await over(tls, '/api/me', { headers });
      expect(res.status, tls).toBe(200);
      await res.body?.cancel();
    }
  });
});

describe('requests from other sites', () => {
  const from = async (headers: Record<string, string>) => {
    const res = await fetchPath('/api/me', { headers: { 'cf-access-jwt-assertion': await accessToken(), ...headers } }, PUBLIC);
    await res.body?.cancel();
    return res.status;
  };

  it('are refused from a neighbouring subdomain as from anywhere else', async () => {
    expect(await from({ 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors' })).toBe(403);
    expect(await from({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' })).toBe(403);
  });

  it('are refused inside another page (a frame, an embed), and let through as a page being opened', async () => {
    for (const dest of ['iframe', 'frame', 'object', 'embed']) {
      expect(await from({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': dest }), dest).toBe(403);
    }
    for (const site of ['cross-site', 'same-site']) {
      expect(await from({ 'sec-fetch-site': site, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }), site).toBe(200);
    }
    expect(await from({ 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).toBe(200);
    expect(await from({ 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' })).toBe(200);
  });
});

describe('headers', () => {
  it('keep every kind of answer to the app: data, errors, refusals, redirects', async () => {
    const answers = [
      await fetchPath('/api/me', {}, LOCAL),
      await fetchPath('/api/nothing-here', {}, LOCAL),
      await fetchPath('/api/me', {}, PUBLIC),
      await fetchPath('/', { redirect: 'manual' }, HTTP),
      await fetchPath('/api/me', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' } }, PUBLIC),
    ];
    for (const res of answers) {
      const h = (name: string) => res.headers.get(name) ?? '';
      expect(h('strict-transport-security')).toBe('max-age=63072000');
      expect(h('x-content-type-options')).toBe('nosniff');
      expect(h('x-frame-options')).toBe('DENY');
      expect(h('referrer-policy')).toBe('no-referrer');
      expect(h('cross-origin-opener-policy')).toBe('same-origin');
      expect(h('cross-origin-resource-policy')).toBe('same-origin');
      expect(h('origin-agent-cluster')).toBe('?1');
      expect(h('x-dns-prefetch-control')).toBe('off');
      expect(h('permissions-policy')).toContain('camera=()');
      expect(h('permissions-policy')).toContain('browsing-topics=()');
      expect(h('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(h('access-control-allow-origin')).toBe('');
      await res.body?.cancel();
    }
    expect(answers[0].headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(answers[0].headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('the allow list', () => {
  it('is of people: a certificate or service token named after one isn’t let in', async () => {
    const token = await accessToken({ email: undefined, common_name: 'owner@example.com' });
    const res = await read(await fetchPath('/api/me', { headers: { 'cf-access-jwt-assertion': token } }, PUBLIC));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('not_allowed');
  });

  it('without one, a service token the Access policy lets in is shown by its name', async () => {
    const token = await accessToken({ email: undefined, common_name: 'backup-robot.access' });
    const res = await withEnv({ ACCESS_ALLOWED_EMAILS: '', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }, `${PUBLIC}/api/me`, { headers: { 'cf-access-jwt-assertion': token } });
    expect(res.body).toMatchObject({ email: 'backup-robot.access', verified: true });
  });
});

describe('what the server keeps of an encrypted library', () => {
  beforeEach(resetLibrary);
  const noteIdsKept = async () => ({
    files: (await env.DB.prepare('SELECT note_id FROM files WHERE note_id IS NOT NULL').all()).results.length,
    drawings: (await env.DB.prepare('SELECT note_id FROM drawings WHERE note_id IS NOT NULL').all()).results.length,
  });

  it('doesn’t include which note a file or drawing is in, even when an older app says', async () => {
    await turnOnEncryption();
    const note = await newNote();
    const seal = { 'x-kb-client': '1', 'content-type': 'application/octet-stream', 'x-kb-sealed': cipher(64), 'x-kb-kgen': '0' };
    const bytes = crypto.getRandomValues(new Uint8Array(40));
    const added = await fetchPath('/api/files', { method: 'POST', body: bytes, headers: { ...seal, 'content-length': '40', 'x-kb-enc': '1', 'x-file-id': testId('f'), 'x-note-id': note.id } });
    expect(added.status).toBe(201);
    await added.body?.cancel();
    const drawing = testId('d');
    for (const part of ['scene', 'svg']) {
      const up = await fetchPath(`/api/drawings/${drawing}/blob/${part}?rev=abcd12`, { method: 'PUT', body: bytes, headers: { 'x-kb-client': '1', 'content-type': 'application/octet-stream', 'content-length': '40' } });
      expect(up.status).toBe(200);
      await up.body?.cancel();
    }
    const saved = await fetchPath(`/api/drawings/${drawing}`, {
      method: 'PUT',
      headers: { 'x-kb-client': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ rev: 'abcd12', note_id: note.id, enc: true, sealed: cipher(64), kgen: 0, base_rev: null }),
    });
    expect(saved.status).toBe(200);
    await saved.body?.cancel();
    expect(await noteIdsKept()).toEqual({ files: 0, drawings: 0 });
  });
});
