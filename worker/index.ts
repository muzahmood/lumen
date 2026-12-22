import { Hono } from 'hono';
import { type AppEnv, type Env } from './env';
import { ensureSchema } from './schema';
import { authenticate, claimSetup, foreignAction, fromAnotherSite, insecureTransport, refuse, secureResponse, serveAsset, SETUP_PATH } from './gate';
import { api, handleError } from './api/context';
import './api/bootstrap';
import { purgeTrash, TRASH_RETENTION_MS } from './api/notes';
import './api/folders';
import './api/files';
import './api/drawings';
import './api/keyring';
import './api/backups';
import './api/settings';

/* ------------------------------------------------------------ app root --- */

const app = new Hono<AppEnv>();
app.onError((err, c) => secureResponse(handleError(err, c)));

// The gate: wrangler.jsonc sends every path to the Worker first, so nothing is open to anyone Access hasn't signed in.
app.use('*', async (c, next) => {
  const insecure = insecureTransport(c);
  if (insecure) return secureResponse(insecure);
  if (c.req.method === 'POST' && new URL(c.req.url).pathname === SETUP_PATH) return secureResponse(await claimSetup(c));
  if (fromAnotherSite(c)) {
    return secureResponse(c.json({ error: 'forbidden', message: 'Requests from other sites aren’t allowed.' }, 403));
  }
  const result = await authenticate(c);
  if (!result.ok) return secureResponse(refuse(c, result));
  const elsewhere = foreignAction(c);
  if (elsewhere) return secureResponse(elsewhere);
  c.set('user', result.user);
  await next();
  c.res = secureResponse(c.res);
});

app.route('/api', api);
// Shares are received by the service worker; this answers only before there is one (first visit), body unread.
app.post('/share', (c) => c.redirect('/?share=unavailable', 303));
// JSON, not the app shell; not 'not_found', which the app takes as "deleted on another device".
app.all('/api/*', (c) => c.json({ error: 'no_route', message: 'Unknown API route.' }, 404));
app.all('*', serveAsset);

export default {
  fetch: app.fetch,
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      ensureSchema(env.DB)
        .then(() => purgeTrash(env.DB, Date.now() - TRASH_RETENTION_MS))
        .catch((err) => console.error('Nightly trash clean-up failed:', err)),
    );
  },
} satisfies ExportedHandler<Env>;
