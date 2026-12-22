# Lumen

**Notes, illuminated.** Every note, diagram and drawing is a point of light, and the links between them light the way back to an idea.

Lumen is a personal notes app that runs entirely on Cloudflare's free tier: Markdown notes, Mermaid diagrams, Excalidraw drawings, images and attachments, search and version history. It works on desktop and phone (and installs as an app), keeps working offline, only opens for people Cloudflare Access lets in, and encrypts your notes end to end, so the server only ever stores ciphertext.

<p align="center"><img src="docs/screenshots/hero.webp" alt="Lumen on a computer: the sidebar with folders and tags, the note list, and Home with a greeting, quick capture, pinned notes and recent edits" width="900"></p>

Everyone runs their own copy, in their own Cloudflare account: there's no shared server, and nobody else (this project included) can see your notes.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/muzahmood/lumen)

**Your own Lumen in about ten minutes, free:**

1. Click **Deploy to Cloudflare** above. Sign in to Cloudflare and GitHub, and choose a **setup password** when it asks (12 or more characters; a few random words work well).
2. Open the address it gives you. The page there says how to put Cloudflare Access in front of it: a few clicks (the first time, Cloudflare also has you pick a Zero Trust team name). Access can take a minute to switch on, so if a reload doesn't ask you to sign in yet, give it a moment.
3. Sign in, type your setup password, then choose the passphrase that encrypts your notes and save your recovery key. Your Lumen opens.

From the command line instead: see [Deploy your own](#deploy-your-own).

## A look around

<table>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/editing.webp" alt="Editing a note with live preview: a tip callout, a task list with due dates and a Gantt chart, with the formatting toolbar"><br><sub><b>Live preview.</b> Markdown that looks finished as you type: tasks, callouts, diagrams.</sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/reading-dark.webp" alt="Reading a note in the dark theme: a bulleted list, a highlight, a note callout and a diagram"><br><sub><b>Reading view</b>, dark theme: highlights, callouts, links between notes, diagrams.</sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/tasks.webp" alt="The Tasks view: overdue, today and upcoming tasks from every note, one repeating every two weeks"><br><sub><b>Tasks</b> from every note: overdue, today, upcoming, and repeating ones.</sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/drawing.webp" alt="The drawing editor with a hand-drawn garden plan: raised beds, fruit trees, a path, herbs and a patio"><br><sub><b>Drawings</b> with Excalidraw, saved in your notes and editable later.</sub></td>
  </tr>
</table>

<p align="center"><img src="docs/screenshots/phone.webp" alt="Lumen on three phones: Home, a recipe with a table and a formula, and the Tasks view in the dark theme" width="760"><br><sub><b>On a phone</b>: installs as an app, works offline, light or dark.</sub></p>

## What's in it

- **Home**: a greeting with your open, overdue and due-today tasks, a quick-capture box (the first line becomes the title, and a `- [ ]` stays a task), your recent edits, and a reminder when it's time for a backup.
- **Live-preview writing**: Markdown that looks finished as you type; the line you're on shows its symbols. Use the toolbar, press `/` for blocks or `[[` to link a note. `Ctrl/⌘ Enter` ticks a task, `Ctrl/⌘ Alt 1`–`6` makes a heading. Callouts (`> [!tip]`), highlights (`==text==`), tables (shown as tables; `Tab` moves between cells), footnotes and highlighted code. Pasting from a web page, a document or an email keeps headings, lists, links, tables and code (`Ctrl Shift V`, or `⌘ ⌥ Shift V` on a Mac, pastes plain text).
- **Math, diagrams and drawings**: LaTeX with `$x^2$` or `$$…$$`, typeset with KaTeX. Mermaid diagrams in ```` ```mermaid ```` blocks: put the cursor in one to edit its code with the drawing below (`/` offers starters). Excalidraw drawings embed in notes and stay editable.
- **Images and files**: paste, drag in, or take a photo on your phone; large photos are shrunk before upload. Images, video and audio show in the note; other files attach as links. Files you open stay on the device for offline use.
- **Edit or Read**: `Ctrl/⌘ E` switches. Lumen keeps your place, and your undo history, when you switch or come back to a note. `Ctrl/⌘ F` finds and replaces in a note.
- **Organising**: nested folders (drag notes onto a folder or onto Trash; moves and folder deletes can be undone), nested tags (`work/clients` counts under `work`; rename, merge or remove a tag everywhere from its menu, the tags under it included), pinned notes, and a trash kept for 30 days. Select several notes (`Ctrl/⌘` click, `Shift` click, or **Select notes** on a phone) to move, pin or trash them together. Sort by last edited or by title.
- **Finding**: search across every note (on your device), narrowed with `tag:work` (or `#work`), `in:Projects`, `is:pinned`, `is:journal`, `has:task`, `has:image`, `"exact words"` and `-word`. `Ctrl/⌘ K` (**Search** on a phone) finds notes, folders and tags, lists the notes you opened last, creates a note from what you typed, and runs commands after `>`. Backlinks show which notes link to the one you're on. `[[Note#Heading]]` opens at that heading, `![[Note]]` shows another note inside this one, and renaming a note offers to update the links to it.
- **Tasks**: every open task from every note in one place: overdue, today, upcoming, then the rest. Give a task a date with `due:2026-11-20` or `📅 2026-11-20`, or from its date button in the Tasks view. A task with `🔁 every week` (or `every 2 weeks`, `every month`, `every weekday`, `every Monday`, `… when done`) comes back when ticked, as Obsidian's Tasks plugin does. A task with a date or a repeat gets the day it was ticked (`✅ 2026-11-20`). The box at the top adds a task to today's journal entry.
- **Journal and templates**: **Today's journal** opens today's entry, made from your journal template, with buttons for the entries before and after it and **Pick a date** for any other day. Templates are notes in a top-level **Templates** folder; `{{date}}`, `{{time}}`, `{{weekday}}`, `{{title}}` and a few more are filled in. Start a note from one in the New menu, or insert one with `/template`.
- **Export**: any note as a PDF (through the browser's print window) or as Markdown (a .zip with its images and drawings when it has any), from the note's ⋯ menu or `Ctrl/⌘ K`.
- **Phone**: installs as an app with a bottom tab bar, works offline, and shows up in the share sheet (anything shared becomes a new note once you say so). Press and hold a note, folder or tag for its menu, or **+** for the New menu. Back closes what's open first. Long-press the app icon for **New note**, **Today's journal**, **Search** and **Tasks**.
- **Looks**: light, dark or system theme, sans, serif or mono note font, and adjustable text size. Settings follow you to your other devices (encrypted); text size and pane widths stay per device.
- **End-to-end encryption**: everything encrypted on your devices with a passphrase only you know, or a passkey. See [End-to-end encryption](#end-to-end-encryption).
- **Safety nets**: autosave; version history (a snapshot every 10 minutes of editing, 50 per note, with what each would change shown before you restore it); offline editing (after one visit Lumen opens and saves without a connection, and sends your edits when it's back; the sidebar lists notes that haven't synced yet); and a one-click encrypted backup, with a reminder on Home when the last one is over a month old.
- **More than one device**: made for one person, usually on one device at a time. A device catches up whenever you come back to it, and an open note updates in place. If two devices changed different lines of a note, both edits are kept. If they changed the same line, the later edit stays and the other version goes into the note's version history, with a message offering to open it. Nothing is lost either way.

## How it's built

| Part | Runs on | Free-tier allowance |
| --- | --- | --- |
| App (React, CodeMirror with live preview, Mermaid, Excalidraw) | Workers static assets, behind the Worker's Access check | Counts toward the Worker's requests |
| API and Access check (`worker/`, Hono) | Cloudflare Worker | 100,000 requests/day |
| Notes, folders, history | D1 (SQLite) | 5 GB, 5M rows read and 100k written per day |
| Images, attachments, drawings | Workers KV | 1 GB, 1,000 writes per day |

Everything is created in your own Cloudflare account. The database schema sets itself up on first run, so there are no migrations to apply.

Every request goes through the Worker first, including the app's own scripts, so it counts toward the 100,000 a day. A first visit uses a few dozen requests and later visits far fewer, because the app caches its files on the device; and when nothing has changed since the copy of the note list it keeps, the server only says so (reading a few rows of the database, not every note). That's plenty for personal use.

Maths (KaTeX) and code colouring (highlight.js) are most of what showing a note costs to load, and most notes need neither, so they load the first time a note does, or in idle time once a note is showing. They're kept on the device from the first visit, like the rest of the app, so a note with maths shows offline too.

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

`npm run build` checks the TypeScript types first, so a type error stops a deploy. To have a failing test stop it too, make your Workers Builds build command `npm test && npm run build` (see [Deploy your own](#deploy-your-own)). Run `npm test` before you push to find out sooner.

## Deploy your own

Each copy of Lumen is one Worker in your own Cloudflare account, with its own database (D1) and file store (KV), on the free plan. Nothing in this repository is tied to an account: the first deploy creates the storage (named after the Worker: `lumen-db` and `lumen-files-kv`), and what belongs to your copy (which Access application to trust, who may sign in) is recorded by your Lumen when you set it up, or kept in your Worker's settings on Cloudflare, never in the code. Until it's set up, every address shows the setup page and serves nothing else, not even the app itself: a fresh deploy is never publicly readable.

There are three ways in. All three end on the setup page, which says how to put [Cloudflare Access](#protect-it-with-cloudflare-access) in front of it.

### 1. The Deploy to Cloudflare button (quickest)

1. Click **Deploy to Cloudflare** at the top of this page, and sign in to Cloudflare (or create a free account).
2. Connect your GitHub (or GitLab) account and check the names it offers: the repository it makes for your copy, the Worker (its address becomes `https://<name>.<your-subdomain>.workers.dev`), and the database and file store. The defaults are fine. Choose a **setup password** (`SETUP_PASSWORD`): 12 or more characters, typed once on your Lumen's first page.
3. Deploy. Cloudflare copies this repository into your account, creates the storage, builds Lumen and deploys it, in a couple of minutes.
4. Open the Worker's address and follow the setup page.

Your copy is connected to Workers Builds, so every push to its `main` branch deploys it again. Build logs are under **Workers & Pages → (your Worker) → Deployments**.

### 2. Fork, then connect (easiest to keep up to date)

1. **Fork** this repository on GitHub.
2. In the Cloudflare dashboard, open **Workers & Pages → Create → Import a repository**, pick your fork, and use the settings below. The first build creates the storage and deploys.
3. In the Worker's **Settings → Variables and Secrets**, add a **Secret** named `SETUP_PASSWORD`: 12 or more characters.
4. Open the Worker's address and follow its setup page.

Later versions are then one click away: **Sync fork** on GitHub, and Workers Builds deploys the update.

| Workers Builds setting | Value |
| --- | --- |
| Build command | `npm run build` (or `npm test && npm run build`, so a failing test stops the deploy) |
| Deploy command | `npx wrangler deploy` (add `--domain notes.example.com` for [your own domain](#your-own-domain)) |
| Root directory | `/` |

If you name the Worker something other than `lumen`, Workers Builds deploys it under your name anyway, and may open a pull request that changes `name` in `wrangler.jsonc` to match (merging it is fine). The Node version comes from `.node-version` (24, the current long-term release; locally anything from 22.12 works). Builds of other branches upload a version without making it live, and preview URLs are off, so a branch never serves anything.

### 3. From your computer

Needs Node.js 22.12 or newer and Git.

```bash
git clone https://github.com/muzahmood/lumen.git
cd lumen
npm install
npx wrangler login
npm run deploy
npx wrangler secret put SETUP_PASSWORD
```

The first deploy creates the storage. Choose a setup password of 12 or more characters when Wrangler asks, then open the Worker's address and follow the setup page. After that, `npm run deploy` deploys whatever is in the folder.

If your Cloudflare login has more than one account, Wrangler asks which to use; to skip the question, put `CLOUDFLARE_ACCOUNT_ID=<id>` in a `.env` file in the folder (Git ignores it).

### Updating

New versions arrive in this repository. The database schema updates itself on the first request after a deploy, so there's never a migration to run, and your notes, files and Access settings stay as they are.

> **Updating from 1.1.0 or earlier? Do this first.** Encryption used to be optional; this version opens only encrypted notes, and keeps files only in KV.
>
> - **Encryption is off:** in your Lumen as it is now, choose **Settings → Security → Set up encryption**, wait until it says it's done, and download a backup. Then update.
> - **You added R2 buckets** (`r2_buckets` in `wrangler.jsonc`): files kept in R2 don't show in this version. Don't update that Lumen: download a backup from it, deploy a new Lumen, and restore the backup there.
> - **You've already updated, and can't open your notes:** nothing is lost. Deploy [version 1.1.0](https://github.com/muzahmood/lumen/tree/v1.1.0) again and download a backup (don't turn encryption on there: it can't finish after an update). Then deploy a new Lumen and restore the backup there.

- **Fork:** **Sync fork** on GitHub. Workers Builds deploys it.
- **From your computer:** `git pull`, `npm install`, `npm run deploy`.
- **A copy made with the button** is a repository of its own, not a fork. Bring this one's changes into it, then push (Workers Builds deploys it):

  ```bash
  git remote add upstream https://github.com/muzahmood/lumen.git   # once
  git fetch upstream
  git merge upstream/main --allow-unrelated-histories
  git push
  ```

  `--allow-unrelated-histories` is needed only if the deploy screen started your copy with a history of its own; it changes nothing otherwise. If Git reports conflicts, take this repository's version of each file (`git checkout --theirs <file>`), except in `wrangler.jsonc`, where you keep your own Worker `name` and any resource names or IDs the deploy screen wrote there. Then `git add -A` and `git commit`.

### Your own domain

1. In the Worker's **Settings → Domains & Routes**, add a custom domain such as `notes.example.com` (the domain must be on Cloudflare). Or, to keep the domain with the deploy, deploy with `npx wrangler deploy --domain notes.example.com` (as the Workers Builds deploy command, or `npm run build && npx wrangler deploy --domain notes.example.com` from your computer). That also turns the `workers.dev` address off, so there's no second address to protect.
2. If you protected the whole Worker (**All traffic** in its **Access** tab), the domain is already covered, and nothing else changes. Otherwise, in **Zero Trust → Access → Applications**, add a **Self-hosted** application for that hostname with an **Allow** policy for your email.
3. If that created a second Access application, Lumen has to trust it too: set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` (both Audience tags, separated by a comma) as variables (see [Setting it up by hand](#setting-it-up-by-hand)).

A domain added only in the dashboard leaves the `workers.dev` address on (each deploy turns it back on). That's safe, because the Worker refuses any request Access didn't sign in, but it's a second address to keep protected; `--domain` avoids it.

## Protect it with Cloudflare Access

Cloudflare Access is Cloudflare's sign-in gate, part of Zero Trust (free for up to 50 people). Lumen relies on two layers. Cloudflare Access signs you in at the edge. Then, on every request, the Worker checks the signed Access token itself: the signature, your team, this app's ID, and the expiry date. A request that reaches the Worker any other way gets nothing, whether through a hostname you forgot to protect or with a forged token.

The steps:

1. **Zero Trust, the first time.** If you've never used Cloudflare Access, the dashboard first asks you to set up **Zero Trust**: a team name and the **Free** plan. It may ask for a payment card; the Free plan isn't charged.
2. **Turn on Access for your Worker.** Open **Workers & Pages → (your Worker) → Access**, choose **Protect this Worker behind Access** → **All traffic**, pick a policy that lets in only you (**Cloudflare account** does, if you're its only member) and **Apply**. That covers every address the Worker has, including a custom domain added later. It can take a minute to switch on: until then, reloading still shows the setup page instead of a sign-in.
3. **Claim it.** Open your Lumen's address and sign in. Type your setup password (the one you chose when deploying) and choose **Finish setup**. Lumen records which Access application to trust and lets in only the account you signed in with. Your notes open.

**Why a setup password.** A new Lumen is reachable before Access is in front of it, and anyone can get a validly signed Access sign-in from a Zero Trust team of their own, so a sign-in alone doesn't show the Lumen is yours: the password does. It must be 12 or more characters, wrong ones are limited to 10 an hour, and once your Lumen is set up the form is gone and the password is never used again. No setup password yet (or forgotten)? Add or replace the `SETUP_PASSWORD` secret in **Settings → Variables and Secrets**, and reload.

### Setting it up by hand

Variables do the same job, and win over what the setup page recorded: `ACCESS_TEAM_DOMAIN` (`https://<team>.cloudflareaccess.com`), `ACCESS_AUD` (the Access application's Audience tag; several separated by commas) and, optionally, `ACCESS_ALLOWED_EMAILS`. You can find them in the dashboard: the team domain under **Zero Trust → Settings**, and the AUD tag on the Access application's overview. Add them in **Settings → Variables and Secrets** (type **Text** or **Secret**) and deploy, or from the command line with `npx wrangler secret put ACCESS_AUD` (and so on). `"keep_vars": true` in `wrangler.jsonc` stops a deploy from removing variables set in the dashboard. A `vars` section in `wrangler.jsonc` works too, and wins over the dashboard on every deploy.

**Who gets in.** The setup page lets in only the account that claimed it. To change that, set `ACCESS_ALLOWED_EMAILS` to a comma-separated list (for example `me@example.com,partner@example.com`, yourself included), and let them through the Access policy too. The Worker refuses any account that isn't on the list, even one the Access policy lets in by mistake.

**Starting setup over.** If you delete and recreate the Access application, sign-ins stop being verified (it has a new Audience tag). Either set the variables above, or forget what the setup page recorded and claim it again: in the dashboard, **Storage & Databases → D1 → (your database) → Console**, run `DELETE FROM kb_meta WHERE key = 'access_config';` (or `npx wrangler d1 execute <database> --remote --command "DELETE FROM kb_meta WHERE key = 'access_config'"`), and within a minute the setup page is back.

### Signing out, and what else protects your notes

**Settings → Security** in the app shows who you're signed in as. **Sign out of this device** removes the notes, files and drawings the browser keeps (including its HTTP cache and the encrypted copy of every note), signs out every other Lumen tab in that browser too, then ends your Access session. Use it on any computer that isn't yours. Offline, it can't empty the browser's cache of opened pictures and files, so it says so before leaving (clear the site's data in the browser's settings), and empties it the next time Lumen opens there.

**One setting to check in Access.** Cloudflare lets scripts on the page read the sign-in cookie unless told otherwise. In **Zero Trust → Access → Applications → your Lumen application → Advanced settings → Cookie settings**, turn on **HTTP Only** and set **SameSite** to **Lax**. Settings → Security in Lumen says so while the cookie can be read.

**What else protects your notes:**
- HTTPS only, whatever the domain's own settings: an `http://` address goes to the `https://` one before anything is read, anything else sent in the clear is refused, and so are connections over TLS 1.0 and 1.1. Browsers are told to use nothing else for two years.
- A strict Content Security Policy: scripts only from the app itself, and no framing by other sites. The service worker keeps to it too, and can't reach any other site.
- Uploaded files are served with a known-safe type, or as a download, and can't run script when opened.
- HTML written in a note keeps only plain tags (collapsible sections, superscript, keys, tables and the like) and a link's address, never styles or other attributes, so it can't run script, imitate or cover the app, or load anything. A diagram is shown as a picture, which runs and loads nothing. A link to another site always opens in a tab of its own, and a drawing made elsewhere brings only shapes, text and the pictures it holds.
- Requests from other sites' pages are refused, a neighbouring subdomain's included: only opening Lumen in a tab works from elsewhere. Write requests must also carry a header that other websites can't add.
- What you search for is never in an address, and the Worker's logs keep errors only, not a line for each request.
- Note data is never stored in shared caches.
- Drawing fonts are served by the app itself, so nothing is loaded from third-party servers.

## End-to-end encryption

Every Lumen is encrypted from the start: the first time it opens, you choose a passphrase and save a recovery key, before anything is written. Then:

- **What's encrypted**: note text, titles, tags, the previews shown in lists, folder names and version history, using AES-256-GCM in the browser (Web Crypto). Each piece is tied to its note and field, so encrypted text can't be moved between notes. Images, files and drawings are encrypted too, each under a random key of its own (a drawing's under a new one each time it's saved), tied to its id; that key, with a file's name and type, is stored wrapped by your main key. Your devices decrypt them to show them, and only ask the server for a file by its id, so no request carries its name. Clicking (or middle-clicking) a link to a file opens it decrypted; the browser's own **Save link as** and **Open in new tab** go round Lumen, so they get only the encrypted bytes.
- **What the server sees**: ciphertext, plus what it needs to sync: note, folder, file and drawing ids, which folder a note is in, pinned and trash state, dates and sizes. Not which note a file or drawing is in. The server keeps no search index, and refuses to store anything unencrypted.
- **Keys**: one random key encrypts everything. It's stored only wrapped (encrypted) by your passphrase (PBKDF2-SHA256, 600,000 rounds) and by your recovery key. Neither secret leaves your devices. The wrapped key is on the server (and in backups and each device's storage), so anyone with a copy could try passphrases offline. That's why a new passphrase must be at least 16 characters (a few words with spaces between them work well); **Suggest one** fills in a random one.
- **Each device**: unlock once with your passphrase. The key then stays in that browser as a non-extractable key (scripts can use it, but can't read it out) until you **Lock now**, it locks itself after the time you set under **Lock automatically**, or you sign out. Unsent edits and other text Lumen keeps in the browser are always encrypted there, unlocked or not, under a key worked out from yours. (Text an earlier version left readable is encrypted as Lumen opens; if the browser's storage is too full to hold something encrypted as it locks, it's removed rather than left readable, and the unlock screen says so.) Locking takes your notes off the screen at once, and locking one tab (by hand, or when it's due as Lumen opens) locks every Lumen tab in that browser.
- **Passkeys**: in **Settings → Security → Add a passkey** (your passphrase, then **Create passkey**), a passkey becomes another way to unlock: choose **Unlock with a passkey** on the unlock screen and use your fingerprint, face or screen lock. It uses the passkey's PRF extension: after that check the passkey gives a secret, Lumen turns it into a key (HKDF-SHA256) that wraps your library key, and only the wrapped key is kept in your encryption settings (up to 10 passkeys). The secret never leaves your device, and nothing the server holds opens your notes without the passkey itself. A passkey in Google Password Manager or iCloud Keychain unlocks every device it syncs to. Not every passkey can do this. These can: Chrome and Edge with Google Password Manager (on Android and desktop), Safari 18 and later with iCloud Keychain, Firefox 135 and later, and Windows Hello on Windows 11 with the February 2026 update. Windows Hello on Windows 10 can't; Lumen then saves nothing and says so. Your passphrase and recovery key keep working. **Remove** takes a passkey out; delete it in your password manager too, since copies of your encryption settings from before still hold its wrapped key.
- **Forgot the passphrase?** Choose **Forgot your passphrase?** on the unlock screen, enter the recovery key, and set a new passphrase. Changing the passphrase or making a new recovery key means Lumen stops accepting the old one (a new recovery key takes over only once you've said you've saved it). The old one still opens copies of your encryption settings from before the change: on a device that hasn’t been online since (until it next connects), and in D1 Time Travel restore points (see **Older copies** below). Both hold the same underlying key, so replacing a passphrase or recovery key doesn’t lock out someone who already has the old one and such a copy. If you think your key itself was exposed, download an encrypted backup, set up a new Lumen with a new passphrase, and restore the backup there. **If you lose both the passphrase and the recovery key, nobody can recover your notes.**
- **Unencrypted items are refused**: Lumen never saves unencrypted text, so a note, folder or version that reaches the device unencrypted was put on the server some other way. The device lists it as **Unencrypted note** (or folder, or version) without showing any of it, won't open or restore it, and never encrypts it as one of yours; you can move it to the trash. The same goes for images, files and drawings: one that arrives unencrypted isn't shown. And nothing readable is ever sent, whatever the server says. Each device also checks that the server sends the note or version it asked for, not another one.
- **Search, backlinks and tasks** run on the device. Each device keeps a copy of every note in the browser (IndexedDB), as the server sends it: ciphertext, decrypted only in memory while unlocked. It's kept in step in the background, fetching only notes whose version changed, so search is instant, the Tasks view and link updates have every note's text, and any note opens at once, offline too. The titles, tags and previews the note list shows are kept as well once decrypted, sealed in one piece with your key, so the list opens without decrypting each of them again; like everything else kept in the browser, they can't be read once the device locks. Signing out of the device deletes the copy. Each note's encrypted preview also lists the notes it links to (links written inside code don't count), so backlinks come from the note list. Previews made by an earlier version of Lumen are remade from the copy on the device, in the background, once it's up to date.

What it doesn't protect against:

- **Whoever can change the app.** The app comes from your Worker, so someone who can deploy to it (through your Cloudflare or GitHub account) could serve a version that captures your passphrase. Keep both accounts behind two-step sign-in.
- **Older copies.** D1 Time Travel keeps restore points for 30 days on Workers Paid (7 on Free), so older encrypted copies (with older encryption settings) last that long. A **Readable .zip** backup isn't encrypted (the standard backup is).
- **An unlocked device.** Anyone using a device you left unlocked can read your notes there. Lumen applies **Lock automatically** while it's open, or as it opens next, so a browser closed while unlocked keeps the key in its storage until then. Turn on the device's own disk encryption too (BitLocker, FileVault; phones have it). Something shared to Lumen from another app waits in the browser as it was shared until you save or discard it.
- **Images from other websites.** A note showing an image from another site tells that site your IP address and when you opened the note. Set **Settings → Security → Images from other websites** to **Ask first** and none is loaded: each shows as a box that opens the picture in a tab of its own, and your browser itself refuses to load anything for the page from elsewhere, whatever a note holds. A new Lumen starts on **Ask first**. Set to load them, a note written by someone else could tell another site more than that it was opened (which pictures it loads is up to it), so keep Ask first on if you paste, import or restore what others wrote.
- **A server that keeps back or brings back.** Encrypted text can't be read, changed or moved between notes, but whoever controls your Cloudflare account could delete it, or serve an older version of a note than the one you last saved. Download a backup now and then.

## Backups

- **In the app**: Settings → Data → **Download backup**. It holds every note as a Markdown file (with front matter, in folders), every image and drawing, and a `kb-backup.json` that **Restore a backup** reads back in. Home reminds you when there's never been one or the last was over a month ago (on any device; **Later** puts it off for a week).
  - It's an encrypted `.lumenbackup` file: the .zip encrypted on your device under a key of its own, that key encrypted with your library key, plus your encryption settings as they were. It opens with the passphrase or recovery key you had when you made it, in any Lumen, even a brand-new one; a device still unlocked with that key opens it without asking. Only Lumen can open it.
  - **Readable .zip** (next to it) gives the same backup unencrypted, for opening in other Markdown apps. Anyone who gets that file can read it.
  - Restoring a readable .zip encrypts everything as it goes in.
  - Restoring puts the notes back first, then files and drawings. Files still in the library aren't uploaded again, and a drawing changed since the backup is kept as it is (drawings have no history to fall back on). Anything that couldn't be restored is listed. If the connection drops or a daily limit runs out, the restore stops and says how far it got; restoring the same backup again finishes it. Notes and drawings already as they are in the backup are left alone, so restoring again adds nothing to their history. Files or drawings the backup lists but its file doesn't hold are listed too.
  - A note this device can't decrypt (encrypted with a different key, or changed outside Lumen) doesn't stop the backup: it's made without that note, and you're told which notes were left out. A title or tags that couldn't be decrypted are left out of the backup, and restoring it keeps the note's own. Files that couldn't be downloaded are listed the same way.
- **D1 Time Travel**: Cloudflare can restore the database to an earlier minute. See `npx wrangler d1 time-travel --help` and Cloudflare's D1 docs for how far back your plan goes. It covers note text only; files live in KV.

## Keyboard shortcuts

`Ctrl/⌘` is `⌘` on a Mac (where `Ctrl` is left to editing text, as macOS uses it) and `Ctrl` elsewhere. Lumen's shortcuts also work with a keyboard set to a non-Latin alphabet (Arabic, Greek, Cyrillic and so on).

A shortcut that does nothing at all has usually been taken before the browser sees it: by a program that holds it for the whole computer (AMD Radeon Software's recording and overlay hotkeys take several `Ctrl Shift` letters), by the browser (Microsoft Edge's Web select is `Ctrl Shift X`) or by an extension (Chrome lists theirs at `chrome://extensions/shortcuts`). That's why strikethrough has `Alt Shift 5` as well. Freeing the key there (in AMD Software: Settings → Hotkeys) makes it work again.

Press `?` in Lumen (or open Settings → Shortcuts) for every shortcut, and what a finger does.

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

## Project layout

```
worker/            Cloudflare Worker (Access check + API)
  index.ts         the Worker: the gate, the API at /api, the app's own files, the nightly clean-up
  gate.ts          the Access check every request passes, security headers, setup page
  setup.ts         which Access app to trust: the variables, or what the setup page recorded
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
docs/              screenshots for this README; social-preview.png for the repository's link previews
scripts/           make-icons.mjs
wrangler.jsonc     Cloudflare configuration (nothing account-specific; see "Deploy your own")
```

## Troubleshooting

- **"Finish setting up your Lumen"**: it isn't set up yet. Follow the steps on the page (see [Protect it with Cloudflare Access](#protect-it-with-cloudflare-access)).
- **"That isn't the setup password"**: a secret can't be read back, so replace `SETUP_PASSWORD` in **Settings → Variables and Secrets** with one you know (12 or more characters), and type that. **"Too many wrong setup passwords"**: 10 wrong ones close the form for an hour; wait, or [set it up by hand](#setting-it-up-by-hand).
- **"Lumen can't read its settings just now"**: the database didn't answer. Reload in a moment.
- **The setup page came back after a deploy**: something in the repository replaced the values you set in the dashboard. Usually it's a `vars` section in `wrangler.jsonc` (which wins over the dashboard) that leaves them out or empty, or `"keep_vars": true` was removed. Remove the section or put the values in it, and deploy again.
- **"This address isn't protected by Cloudflare Access"**: Access isn't in front of the hostname you opened. Turn it on for that hostname, or for the whole Worker.
- **"Your sign-in couldn't be verified"**: the Access token didn't match. Usually the Access application was recreated, so it has a new Audience tag: see [Starting setup over](#setting-it-up-by-hand) (or, with variables, add the new tag to `ACCESS_AUD`). Reloading signs you in again if the session simply expired.
- **"This account can't open these notes"**: you're signed in with an account that isn't allowed in: not the one that claimed this Lumen, or not in `ACCESS_ALLOWED_EMAILS`. See [Who gets in](#setting-it-up-by-hand).
- **"Your sign-in session has ended"**: your Access session expired. Choose **Sign in again**; edits you made are kept on the device and saved after you sign back in.
- **"Lumen has used up today's Cloudflare free allowance"**: one of the free plan's daily limits ran out (100,000 requests, D1's rows read or written, or KV's 1,000 writes). Edits stay on the device and are sent once the limits reset at midnight UTC; nothing is retried before then. Workers Paid raises the limits.
- **"Your notes are end-to-end encrypted, and this copy of Lumen is out of date"**: a tab opened before an update tried to save unencrypted text. Reload it; its unsent edits are kept and saved encrypted.
- **An "Unencrypted note" or "Unencrypted folder" appears**: something on the server was stored unencrypted after your library was encrypted, which Lumen itself never does (see End-to-end encryption). Move it to the trash, and restore a backup if notes are missing.
- **"That passphrase didn't unlock your notes"** after changing it on another device: use the new passphrase. Old ones stop working once replaced.
- **Uploads fail with "No file storage is set up"**: the `FILES_KV` binding is missing from `wrangler.jsonc`.
- **A deploy fails with "binding name already in use"** (or similar): the same setting, say `ACCESS_AUD`, is set twice, as a variable and as a secret (or in `wrangler.jsonc` and as a secret). Keep one: delete the other in **Settings → Variables and Secrets**.
- **Edited code but the local server shows old assets**: `wrangler dev` doesn't notice a rebuilt `dist/` folder. Stop it and run `npm run start` again.

## License

Lumen is released under the [MIT License](LICENSE). The pieces it bundles keep their own licenses: its npm dependencies (MIT, ISC, BSD-3-Clause, and MPL-2.0 or Apache-2.0 for DOMPurify), the Geist and Literata fonts and the wordmark cut from Literata ([SIL Open Font License 1.1](src/fonts/OFL.txt)).
