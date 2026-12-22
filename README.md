# Lumen

**Notes, illuminated.** Every note, diagram and drawing is a point of light, and the links between them light the way back to an idea.

Lumen is a personal notes app that runs entirely on Cloudflare's free tier: Markdown notes, Mermaid diagrams, Excalidraw drawings, images and attachments, search and version history. It works on desktop and phone (and installs as an app), keeps working offline, only opens for people Cloudflare Access lets in, and encrypts your notes end to end, so the server only ever stores ciphertext.

<p align="center"><img src="docs/screenshots/hero.webp" alt="Lumen on a computer: the sidebar with folders and tags, the note list, and Home with a greeting, quick capture and recent edits" width="900"></p>

Everyone runs their own copy, in their own Cloudflare account: there's no shared server, and nobody else (this project included) can see your notes.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/muzahmood/lumen)

**Your own Lumen in about ten minutes, free:**

1. Click **Deploy to Cloudflare** above, sign in to Cloudflare and GitHub, and deploy. The names it suggests are fine.
2. When the build has finished, open the address it gives you (if Cloudflare still shows the address as off, reload Cloudflare's page). Lumen's page there links to the one form to fill in: it turns on Cloudflare Access, the sign-in that lets in only you. Change its scope to **All traffic**: Cloudflare picks **Previews only** for you, which doesn't protect your Lumen. If you've never used Access, Cloudflare first has you set up Zero Trust: a team name and the Free plan.
3. Wait a minute, reload and sign in. Choose the passphrase that encrypts your notes, and save your recovery key. Your Lumen opens.

**Keep that recovery key somewhere safe.** If you lose both it and the passphrase, nobody can recover your notes, this project included.

Rather use a fork that's easy to update, the command line, or your own domain? See [Setting up Lumen](docs/setup.md).

## A look around

<table>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/editing.webp" alt="Editing a note with live preview: a tip callout, a task list with due dates and a Gantt chart, with the formatting toolbar"><br><sub><b>Live preview.</b> Markdown that looks finished as you type: tasks, callouts, diagrams.</sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/reading-dark.webp" alt="Reading a note in the dark theme: a bulleted list, a highlight, a note callout and a diagram"><br><sub><b>Reading view</b>, dark theme: highlights, callouts, links between notes, diagrams.</sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/tasks.webp" alt="The Tasks view: overdue, today and upcoming tasks from every note"><br><sub><b>Tasks</b> from every note: overdue, today, upcoming, and repeating ones.</sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/drawing.webp" alt="The drawing editor with a hand-drawn garden plan: raised beds, fruit trees, a path, herbs and a patio"><br><sub><b>Drawings</b> with Excalidraw, saved in your notes and editable later.</sub></td>
  </tr>
</table>

<p align="center"><img src="docs/screenshots/phone.webp" alt="Lumen on three phones: Home, a recipe with a table and a formula, and the Tasks view in the dark theme" width="760"><br><sub><b>On a phone</b>: installs as an app, works offline, light or dark.</sub></p>

## What's in it

- **Home**: a greeting with your open, overdue and due-today tasks, a quick-capture box (the first line becomes the title, and a `- [ ]` stays a task), your recent edits, and a reminder when it's time for a backup.
- **Live-preview writing**: Markdown that looks finished as you type; the line you're on shows its symbols. Use the toolbar, press `/` for blocks or `[[` to link a note. `Ctrl/⌘ Enter` ticks a task, `Ctrl/⌘ Alt 1`–`6` makes a heading. Callouts (`> [!tip]`), highlights (`==text==`), tables (shown as tables; `Tab` moves between cells), footnotes and highlighted code. Pasting from a web page, a document or an email keeps headings, lists, links, tables and code (`Ctrl Shift V`, or `⌘ ⌥ Shift V` on a Mac, pastes plain text).
- **Math, diagrams and drawings**: LaTeX with `$x^2$` or `$$…$$`, typeset with KaTeX. Mermaid diagrams in ```` ```mermaid ```` blocks: put the cursor in one to edit its code with the drawing below (`/` offers starters). Excalidraw drawings embed in notes and stay editable.
- **Images and files**: paste, drag in, or take a photo on your phone; large photos are shrunk before upload. Images, video and audio show in the note; other files attach as links. A file can be up to 25 MB, and a note about 1.3 MB of text. Files you open stay on the device for offline use.
- **Edit or Read**: `Ctrl/⌘ E` switches. Lumen keeps your place, and your undo history, when you switch or come back to a note. `Ctrl/⌘ F` finds and replaces in a note.
- **Organising**: nested folders (drag notes onto a folder or onto Trash; moves and folder deletes can be undone), nested tags (`work/clients` counts under `work`; rename, merge or remove a tag everywhere from its menu, the tags under it included), pinned notes, and a trash kept for 30 days. Select several notes (`Ctrl/⌘` click, `Shift` click, or **Select notes** on a phone) to move, pin or trash them together. Sort by last edited or by title.
- **Finding**: search across every note (on your device), narrowed with `tag:work` (or `#work`), `in:Projects`, `is:pinned`, `is:journal`, `has:task`, `has:image`, `"exact words"` and `-word`. `Ctrl/⌘ K` (**Search** on a phone) finds notes, folders and tags, lists the notes you opened last, creates a note from what you typed, and runs commands after `>`. Backlinks show which notes link to the one you're on. `[[Note#Heading]]` opens at that heading, `![[Note]]` shows another note inside this one, and renaming a note offers to update the links to it.
- **Tasks**: every open task from every note in one place: overdue, today, upcoming, then the rest. Give a task a date with `due:2026-11-20` or `📅 2026-11-20`, or from its date button in the Tasks view. A task with `🔁 every week` (or `every 2 weeks`, `every month`, `every weekday`, `every Monday`, `… when done`) comes back when ticked, as Obsidian's Tasks plugin does. A task with a date or a repeat gets the day it was ticked (`✅ 2026-11-20`). The box at the top adds a task to today's journal entry.
- **Journal and templates**: **Today's journal** opens today's entry, made from your journal template, with buttons for the entries before and after it and **Pick a date** for any other day. Templates are notes in a top-level **Templates** folder; `{{date}}`, `{{time}}`, `{{weekday}}`, `{{title}}` and a few more are filled in. Start a note from one in the New menu, or insert one with `/template`.
- **Export**: any note as a PDF (through the browser's print window) or as Markdown (a .zip with its images and drawings when it has any), from the note's ⋯ menu or `Ctrl/⌘ K`.
- **Phone**: installs as an app with a bottom tab bar, works offline, and shows up in the share sheet (anything shared becomes a new note once you say so). Press and hold a note, folder or tag for its menu, or **+** for the New menu. Back closes what's open first. Long-press the app icon for **New note**, **Today's journal**, **Search** and **Tasks**.
- **Looks**: light, dark or system theme, sans, serif or mono note font, and adjustable text size. Settings follow you to your other devices (encrypted); text size and pane widths stay per device.
- **End-to-end encryption**: everything encrypted on your devices with a passphrase only you know, or a passkey. See [How your notes are protected](#how-your-notes-are-protected).
- **Safety nets**: autosave; version history (a snapshot every 10 minutes of editing, 50 per note, with what each would change shown before you restore it); offline editing (after one visit Lumen opens and saves without a connection, and sends your edits when it's back; the sidebar lists notes that haven't synced yet); and a one-click encrypted backup, with a reminder on Home when the last one is over a month old.
- **More than one device**: made for one person, usually on one device at a time. A device catches up whenever you come back to it, and an open note updates in place. If two devices changed different lines of a note, both edits are kept. If they changed the same line, the later edit stays and the other version goes into the note's version history, with a message offering to open it. Nothing is lost either way.

Press `?` in Lumen (or open Settings → Shortcuts) for every shortcut, and what a finger does. `Ctrl/⌘` is `⌘` on a Mac (where `Ctrl` is left to editing text, as macOS uses it) and `Ctrl` elsewhere. Lumen's shortcuts also work with a keyboard set to a non-Latin alphabet (Arabic, Greek, Cyrillic and so on).

## How your notes are protected

- **Encrypted on your devices.** Note text, titles, tags, folder names, version history, images, files and drawings are encrypted in the browser before they're sent, and the server refuses anything that isn't. What it can see: ids, dates, sizes, which folder a note is in, and what's pinned or in the trash.
- **Opened only by you.** Your passphrase, your recovery key or a passkey unlocks your notes. None of them ever reaches the server, so nobody can reset them for you.
- **Behind your own sign-in.** Cloudflare Access signs you in, and Lumen checks that sign-in again on every request.
- **Not against everything.** Someone who gets into your Cloudflare or GitHub account could change the app itself, and anyone holding a device you left unlocked can read your notes there.

[Encryption and security](docs/security.md) has the details. Found a security problem? [SECURITY.md](SECURITY.md) says how to report it privately.

## How it's built

| Part | Runs on | Free-tier allowance |
| --- | --- | --- |
| App (React, CodeMirror with live preview, Mermaid, Excalidraw) | Workers static assets, behind the Worker's Access check | Counts toward the Worker's requests |
| API and Access check (`worker/`, Hono) | Cloudflare Worker | 100,000 requests/day |
| Notes, folders, history | D1 (SQLite) | 500 MB (the free plan's limit for one database), 5M rows read and 100k written per day |
| Images, attachments, drawings | Workers KV | 1 GB, files up to 25 MB each, 1,000 writes per day |

Everything is created in your own Cloudflare account. The database schema sets itself up on first run, so there are no migrations to apply.

## Documentation

- **[Setting up Lumen](docs/setup.md)**: every way to install it, updating, your own domain, and who gets in.
- **[Encryption and security](docs/security.md)**: what's encrypted and how, passkeys, signing out, and what Lumen can't protect against.
- **[Backups](docs/backups.md)**: what a backup holds, and restoring one.
- **[Troubleshooting](docs/troubleshooting.md)**: what Lumen's messages mean, and what to do.
- **[Development](docs/development.md)**: running it on your computer, tests, project layout and brand.

## License

Lumen is released under the [MIT License](LICENSE). The pieces it bundles keep their own licenses: its npm dependencies (MIT, ISC, BSD-3-Clause, and MPL-2.0 or Apache-2.0 for DOMPurify), the Geist and Literata fonts and the wordmark cut from Literata ([SIL Open Font License 1.1](src/fonts/OFL.txt)).
