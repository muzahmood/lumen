/**
 * The front door: every request passes here, so nothing is served until Cloudflare Access signs the
 * visitor in. Until setup.ts knows which Access application to trust, only the setup page is served.
 */
import type { Context } from 'hono';
import type { AppEnv, Env, User } from './env';
import { readAccessToken, verifyAccessJwt, WrongAudience } from './auth';
import { accessConfig, claim, type AccessConfig } from './setup';
import { isDailyQuota, QUOTA_MESSAGE, quotaReset } from './util';

type Ctx = Context<AppEnv>;

export type GateResult =
  | { ok: true; user: User }
  | { ok: false; status: 401 | 403 | 429 | 503; code: string; title: string; message: string; resetAt?: number };

const QUOTA_TITLE = 'Lumen has used up today’s free allowance';

/** A used-up daily allowance answers 429 with its reset time, so the app waits instead of retrying. */
function settingsUnreadable(err: unknown): Extract<GateResult, { ok: false }> {
  console.error('Access settings could not be read:', err);
  if (isDailyQuota(err)) {
    return { ok: false, status: 429, code: 'quota_exceeded', title: QUOTA_TITLE, message: QUOTA_MESSAGE, resetAt: quotaReset().resetAt };
  }
  return {
    ok: false,
    status: 503,
    code: 'unavailable',
    title: 'Lumen can’t read its settings just now',
    message: 'Its database didn’t answer. Reload in a moment.',
  };
}

function isLocalHost(url: string) {
  const host = new URL(url).hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

/** Versions of TLS with known ways to read or change what's sent; no browser of the last years needs them. */
const OLD_TLS = new Set(['SSLv3', 'TLSv1', 'TLSv1.0', 'TLSv1.1']);

/**
 * HTTPS only, whatever the zone's settings (it may pass plain http:// and TLS 1.0 through): a GET is
 * redirected before any sign-in is read; anything else in the clear or over old TLS is refused.
 */
export function insecureTransport(c: Ctx): Response | null {
  if (isLocalHost(c.req.url)) return null;
  const url = new URL(c.req.url);
  if (url.protocol !== 'https:') {
    if (c.req.method === 'GET' || c.req.method === 'HEAD') {
      url.protocol = 'https:';
      return new Response(null, { status: 308, headers: { Location: url.href, 'Cache-Control': 'no-store' } });
    }
    return c.json({ error: 'https_required', message: 'Lumen only works over HTTPS.' }, 403, { 'Cache-Control': 'no-store' });
  }
  const tls = (c.req.raw as Request & { cf?: { tlsVersion?: unknown } }).cf?.tlsVersion;
  if (typeof tls === 'string' && OLD_TLS.has(tls)) {
    if (url.pathname.startsWith('/api/')) return c.json({ error: 'tls_too_old', message: 'This connection’s encryption is out of date.' }, 403, { 'Cache-Control': 'no-store' });
    return page(403, 'This browser’s connection isn’t secure enough', '<p>It uses a version of TLS that can be broken into. Open Lumen in an up-to-date browser.</p>');
  }
  return null;
}

/**
 * Another site (a subdomain's neighbour included) may only open Lumen as a page in a tab: CORP hides
 * a fetched answer, but its timing could still show whether a search found something.
 */
export function fromAnotherSite(c: Ctx): boolean {
  const site = c.req.header('sec-fetch-site');
  if (!site || site === 'same-origin' || site === 'none') return false;
  const dest = c.req.header('sec-fetch-dest');
  return !(c.req.header('sec-fetch-mode') === 'navigate' && (!dest || dest === 'document'));
}

/** Another site's link to an app action (/?do=new makes a note) opens just the app. */
export function foreignAction(c: Ctx): Response | null {
  const site = c.req.header('sec-fetch-site');
  if (c.req.method !== 'GET' || (site !== 'cross-site' && site !== 'same-site')) return null;
  const url = new URL(c.req.url);
  if (!url.searchParams.has('do')) return null;
  return new Response(null, { status: 303, headers: { Location: '/', 'Cache-Control': 'no-store' } });
}

export async function authenticate(c: Ctx): Promise<GateResult> {
  const env = c.env;

  // LOCAL_DEV is only passed to `wrangler dev`; the hostname check stops a stray deployed one opening a public address.
  if (env.LOCAL_DEV === 'true' && isLocalHost(c.req.url)) {
    return { ok: true, user: { email: null, verified: false, via: 'local' } };
  }

  const token = readAccessToken(c.req.raw);
  let config: AccessConfig | null;
  try {
    config = await accessConfig(env);
    if (!config && token) config = await claim(env, c.req.url, token);
  } catch (err) {
    return settingsUnreadable(err);
  }

  if (!config) {
    return {
      ok: false,
      status: 503,
      code: 'access_not_configured',
      title: 'Lumen isn’t connected to Cloudflare Access yet',
      message: 'Nothing is served until this Lumen is connected to Cloudflare Access. Open it in a browser to finish setting it up.',
    };
  }

  if (!token) {
    return {
      ok: false,
      status: 403,
      code: 'access_required',
      title: 'This address isn’t protected by Cloudflare Access',
      message: 'Lumen only opens through Cloudflare Access. Turn on Access for this Worker with the scope All traffic (not Previews only), then reload.',
    };
  }

  let email: string | null;
  /** Who's shown as signed in: a service token or certificate has a name in place of an email. */
  let name: string | null;
  try {
    const payload = await verifyAccessJwt(token, config.team, config.audiences).catch(async (err) => {
      const renewed = err instanceof WrongAudience ? await claim(env, c.req.url, token) : null;
      if (!renewed) throw err;
      return verifyAccessJwt(token, renewed.team, renewed.audiences);
    });
    email = typeof payload.email === 'string' && payload.email ? payload.email : null;
    name = email ?? payload.common_name ?? null;
  } catch (err) {
    console.warn('Access token rejected:', (err as Error).message);
    return {
      ok: false,
      status: 401,
      code: 'unauthorized',
      title: 'Your sign-in couldn’t be verified',
      message: 'Your Cloudflare Access session is invalid or has expired. Reload the page to sign in again.',
    };
  }

  // The allow list is of people: a certificate or service token named with an allowed address isn't that person.
  const allowed = config.allowed;
  if (allowed.length && (!email || !allowed.includes(email.toLowerCase()))) {
    return {
      ok: false,
      status: 403,
      code: 'not_allowed',
      title: 'This account can’t open these notes',
      message: 'You’re signed in to Cloudflare Access, but not with an account on this knowledgebase’s allow list.',
    };
  }

  return { ok: true, user: { email: name, verified: true, via: 'access' } };
}

/* ----------------------------------------------------------- headers --- */

/** WebAssembly is for image and font processing, inline styles for the editor, diagrams and math, https: images for linked pictures. */
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' data: blob:",
  "worker-src 'self'",
  "manifest-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** For everything that isn't a page or a script (data, fonts, the manifest): opened directly, it can do nothing. */
const DATA_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const COMMON_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Origin-Agent-Cluster': '?1',
  'X-Permitted-Cross-Domain-Policies': 'none',
  // Links in a note mustn't have the browser look their sites up before they're clicked.
  'X-DNS-Prefetch-Control': 'off',
  'Permissions-Policy':
    'accelerometer=(), ambient-light-sensor=(), attribution-reporting=(), bluetooth=(), browsing-topics=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), idle-detection=(), local-fonts=(), magnetometer=(), microphone=(), midi=(), otp-credentials=(), payment=(), screen-wake-lock=(), serial=(), usb=(), xr-spatial-tracking=()',
  'Strict-Transport-Security': 'max-age=63072000',
};

/** Adds the security headers to a response (copying it first if its headers are immutable). */
export function secureResponse(res: Response): Response {
  let out = res;
  try {
    res.headers.set('X-Content-Type-Options', 'nosniff');
  } catch {
    out = new Response(res.body, res);
  }
  for (const [k, v] of Object.entries(COMMON_HEADERS)) out.headers.set(k, v);
  const type = out.headers.get('content-type') ?? '';
  // File responses set their own sandboxing policy. Scripts get the app policy so workers (the service worker
  // too) can't reach other sites. No policy on PDFs: the browser's viewer needs scripting (see files.ts).
  if (!out.headers.has('Content-Security-Policy') && !type.includes('application/pdf')) {
    out.headers.set('Content-Security-Policy', /text\/html|javascript/.test(type) ? APP_CSP : DATA_CSP);
  }
  return out;
}

/** Static files: hashed build output is immutable; everything else is revalidated. Never cached by shared caches. */
export async function serveAsset(c: Ctx): Promise<Response> {
  if (!c.env.ASSETS) return c.text('Not found', 404);
  const res = await c.env.ASSETS.fetch(c.req.raw);
  const path = new URL(c.req.url).pathname;
  const type = res.headers.get('content-type') ?? '';
  // A missing build file (an old tab after a deploy) must 404, not get the HTML shell run as JavaScript;
  // the app sees the failed load and reloads onto the new version.
  if ((path.startsWith('/assets/') || path.startsWith('/excalidraw-assets/')) && type.includes('text/html')) {
    return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  const out = new Response(res.body, res);
  if (path.startsWith('/assets/')) {
    out.headers.set('Cache-Control', 'private, max-age=31536000, immutable');
  } else if (path.startsWith('/excalidraw-assets/')) {
    out.headers.set('Cache-Control', 'private, max-age=604800');
  } else {
    out.headers.set('Cache-Control', 'private, no-cache');
  }
  return out;
}

/* -------------------------------------------------------- refusals --- */

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

/** To another site, in a tab of its own so the steps stay open. */
const link = (href: string, text: string) => `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>`;

/** How to turn Access on; for someone signed in already, what may be keeping that from counting. */
function setupBody(c: Ctx): string {
  const { hostname } = new URL(c.req.url);
  // On workers.dev the address starts with the Worker's name, so the link can open the very form.
  const worker = /^([a-z0-9-]+)\.[a-z0-9-]+\.workers\.dev$/.exec(hostname)?.[1];
  const open = worker
    ? `Open ${link(`https://dash.cloudflare.com/?to=/:account/workers/services/view/${worker}/production/security?add_policy`, 'this Lumen’s access settings')} in Cloudflare. If no form opens, choose <b>Enable access</b>.`
    : `Open ${link('https://dash.cloudflare.com/?to=/:account/workers-and-pages', 'Workers & Pages')} in Cloudflare, choose this Worker, then <b>Security</b> and <b>Enable access</b>.`;
  return `${
    readAccessToken(c.req.raw)
      ? '<p role="alert"><b>You’re signed in, but Access isn’t guarding this address yet.</b> Check that its scope is <b>All traffic</b>, wait a minute, then reload.</p>'
      : '<p>One thing is left: turning on Cloudflare Access, the sign-in that lets in only you. Lumen isn’t connected to Cloudflare Access yet, so it shows only this page.</p>'
  }
  <ol>
    <li>${open}</li>
    <li><b>Change the scope to All traffic.</b> Cloudflare picks <b>Previews only</b> for you, which doesn’t protect this address.</li>
    <li>Add a policy that lets in only you. <b>Cloudflare account</b> does, if nobody else uses your Cloudflare account. Then choose <b>Apply Access</b>.</li>
    <li>Wait a minute, <a href="/">reload this page</a> and sign in. The first account to sign in owns this Lumen: nobody else can open it.</li>
  </ol>
  <p>Still this page after a few minutes? The scope is most likely still <b>Previews only</b>: go back to step 2.</p>
  <details><summary>Cloudflare asks for Zero Trust, or that form isn’t there?</summary>
    <p>Access is part of Zero Trust. If you’ve never used it, open ${link('https://one.dash.cloudflare.com/', 'Zero Trust')}, choose any team name, then the <b>Free</b> plan. Cloudflare may ask for a payment card, but the Free plan isn’t charged. Then start again above.</p>
    <p>No such form? In Zero Trust, choose <b>Access controls</b>, <b>Applications</b>, <b>Create new application</b>, then <b>Self-hosted and private</b>. Add the public hostname <code>${escapeHtml(hostname)}</code> and an <b>Allow</b> policy for your own email address.</p>
  </details>
  <p>Stuck? The ${link('https://github.com/muzahmood/lumen/blob/main/docs/setup.md#protect-it-with-cloudflare-access', 'setup guide')} has more detail.</p>`;
}

/** A small self-contained page (nothing loaded from anywhere, no script). */
function page(status: number, title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Lumen</title>
<style>:root { color-scheme: light dark } body { max-width: 36rem; margin: 10vh auto; padding: 0 16px; font: 16px/1.5 system-ui, sans-serif } li { margin: .75em 0 } summary { cursor: pointer } code { overflow-wrap: anywhere }</style></head>
<body><main>
  <h1>${escapeHtml(title)}</h1>
  ${body}
</main></body></html>`;
  return new Response(html, {
    status,
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': PAGE_CSP },
  });
}

/** Answers a refused request: JSON for the API, a small self-contained page for everything else. */
export function refuse(c: Ctx, result: Extract<GateResult, { ok: false }>): Response {
  const path = new URL(c.req.url).pathname;
  // A daily allowance used up: when it resets, so nothing asks again before then.
  const retry: Record<string, string> = result.resetAt ? { 'Retry-After': String(quotaReset().retryAfter) } : {};
  if (path.startsWith('/api/')) {
    const body = result.resetAt ? { error: result.code, message: result.message, resetAt: result.resetAt } : { error: result.code, message: result.message };
    return c.json(body, result.status, { 'Cache-Control': 'no-store', ...retry });
  }
  const setup = result.code === 'access_not_configured';
  const res = page(result.status, setup ? 'Finish setting up your Lumen' : result.title, setup ? setupBody(c) : `<p>${escapeHtml(result.message)}</p>`);
  for (const [name, value] of Object.entries(retry)) res.headers.set(name, value);
  return res;
}

export type { Env };
