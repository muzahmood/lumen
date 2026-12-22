# Development

## Run it on your computer

Needs Node.js 22.12 or newer.

```bash
npm install
npm run dev
```

Open http://localhost:5173. The API runs on port 8787 with a local database and file store kept in `.wrangler/`, so nothing touches your Cloudflare account. A new local database opens on the encryption set-up, as a new Lumen does.

Cloudflare Access isn't needed locally. The `dev` and `start` scripts pass `--var LOCAL_DEV:true` to `wrangler dev`, which lets requests to `localhost` through. (They also pass `--local-upstream localhost:8787`: without it, if you add a domain to `routes` in `wrangler.jsonc`, `wrangler dev` presents local requests as if they came to that domain, and the Access check would rightly refuse them.) That flag exists only on your computer: `wrangler deploy` never sends it, and the Worker ignores it for any hostname other than `localhost`.

To try the production build locally (including offline mode): `npm run start`, then open http://localhost:8787.

## Tests

```bash
npm test             # once
npm run test:watch   # re-runs on every change
npm run test:e2e     # the whole app in Chrome (a few minutes; not part of npm test)
```

All of it runs on your computer; nothing touches your Cloudflare account.

- **`tests/worker/`**: the real Worker in the Workers runtime, with a local database and file store: every API route, the Access check (with real signed, forged and expired tokens), security headers, conflicts, history, trash, uploads, and the server side of encryption.
- **`tests/unit/`**: the app's own code against a stand-in server, in Node or jsdom: saving and syncing, encryption on the device, security (`sec-*.test.ts`), the editor, reading view, features, and every screen (`ui-*.test.tsx`).
- **`tests/e2e/`** (`npm run test:e2e`): the built app in your installed Google Chrome, every journey from first use to a second device, offline and backups. `14-layout` and `15-accessibility` check every screen at six sizes and with [axe-core](https://github.com/dequelabs/axe-core): run `npm run test:e2e -- 14-layout 15-accessibility` after changing a screen. `LUMEN_E2E_BROWSER=firefox` (or `webkit`) runs them in that engine instead, after `npx playwright install firefox webkit`.

`npm run build` checks the TypeScript types first, so a type error stops a deploy. To have a failing test stop it too, make your Workers Builds build command `npm test && npm run build` (see [Fork, then connect](setup.md#2-fork-then-connect-easiest-to-keep-up-to-date)). Run `npm test` before you push to find out sooner.

## What a visit loads

Every request goes through the Worker first, including the app's own scripts, so it counts toward the 100,000 a day. A first visit uses a few dozen requests and later visits far fewer, because the app caches its files on the device; and when nothing has changed since the copy of the note list it keeps, the server only says so (reading a few rows of the database, not every note). That's plenty for personal use.

Maths (KaTeX) and code colouring (highlight.js) are most of what showing a note costs to load, and most notes need neither, so they load the first time a note does, or in idle time once a note is showing. They're kept on the device from the first visit, like the rest of the app, so a note with maths shows offline too.

## Project layout

```
worker/            Cloudflare Worker (Access check + API)
  index.ts         the Worker: the gate, the API at /api, the app's own files, the nightly clean-up
  gate.ts          the Access check every request passes, security headers, setup page
  setup.ts         which Access app to trust: the variables, or the one guarding its address when the owner first signed in
  auth.ts          Cloudflare Access token (JWT) verification
  api/             the API's routes, a file for each part: notes, folders, files, drawings,
                   backups, settings, the keyring (context.ts: what they all share)
  encryption.ts    the check every write goes through: encrypted, or refused
  schema.ts        D1 schema, applied automatically
  storage.ts       KV file storage
src/               React app
  components/      home, sidebar, note list, note view, editor, preview, dialogs, drawing editor
  lib/             API client, autosave, Markdown rendering, live preview, Mermaid, backups;
                   crypto.ts, vault.ts and e2ee.ts for end-to-end encryption, localText.ts for what's
                   kept in the browser, htmlSafety.ts and imagePolicy.ts for notes others wrote
  styles/          app and reading styles
shared/            used by both the Worker and the app: note text, media types, upload file names
tests/             worker/, unit/ and e2e/; see "Tests"
public/            icons, web app manifest, service worker (offline support)
docs/              these pages, the README's screenshots, and social-preview.png for the repository's link previews
scripts/           make-icons.mjs
wrangler.jsonc     Cloudflare configuration (nothing account-specific; see docs/setup.md)
```

## Brand

The palette is Harbour: cool blue-greys and one accent, a steel blue. Hierarchy comes from the greys rather than more colours; what's in a note keeps its own (the yellow highlighter, callouts, code, and red, amber and green for warnings). The logo is a bayaz: an open notebook with a ribbon marking your place.

| Name | Hex | Used for |
| --- | --- | --- |
| Steel | `#1F5F99`, as text `#2468A6` (dark mode `#2D70B0`, as text `#8FB6DE`) | The one accent: buttons, links, ticks, pins, the avatar |
| Lit | `#DCE7F1` (dark mode `#25313D`) | The highlighted row |
| Fg | `#0F141A` (dark mode `#E8EEF3`) | Text and icons, and the focus ring |
| Page | `#F0F3F6` (dark mode `#141B22`) | The sidebar, the outermost surface |
| Bg | `#FFFFFF` (dark mode `#0C1116`) | The note and cards; in dark mode the note sits a step darker than the page |
| Lapis | `#22346E` | The logo tile only |
| Rubric | `#B3261E` | The logo's ribbon only |

The logo is an open notebook on a lapis tile: a cream left page, a slightly shaded right page, a faint fold between them, and a red ribbon hanging from the top of the right page to mark your place. In Urdu and Persian, a *bayaz* (بیاض) is the personal notebook in which readers copied the lines worth keeping, which is what Lumen is for. The name is set in Literata. Source: `public/icon.svg` (the same drawing is in `BrandMark` in `src/components/Sidebar.tsx`); the PNG app icons are generated with `node scripts/make-icons.mjs`.
