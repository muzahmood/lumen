import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  CircleAlert,
  Database,
  Keyboard,
  LogOut,
  Monitor,
  Moon,
  Palette,
  ShieldCheck,
  Sun,
  X,
} from 'lucide-react';
import { api, errorMessage } from '../lib/api';
import { exportBackup, importMarkdownFiles, restoreBackup, restoreSummary } from '../lib/backup';
import { deleteUnusedFiles, findUnusedFiles, NOTHING_UNUSED, unusedFilesQuestion } from '../lib/cleanup';
import { imagesRestricted } from '../lib/imagePolicy';
import { useSettings } from '../lib/settings';
import { signOutOfDevice } from '../lib/signout';
import { confirmDialog, promptDialog, toast, useApp } from '../lib/store';
import { pickFiles } from '../lib/upload';
import { altKey, downloadBlob, formatBytes, isMac, modKey, relativeTime } from '../lib/utils';
import { EncryptionSettings } from './EncryptionSettings';
import { Modal, Row, Segmented, Switch } from './ui';

type Section = 'appearance' | 'data' | 'security' | 'shortcuts';

const SECTIONS: Array<{ id: Section; label: string; icon: ReactNode }> = [
  { id: 'appearance', label: 'Appearance', icon: <Palette size={16} /> },
  { id: 'data', label: 'Data and backup', icon: <Database size={16} /> },
  { id: 'security', label: 'Security', icon: <ShieldCheck size={16} /> },
  { id: 'shortcuts', label: 'Shortcuts', icon: <Keyboard size={16} /> },
];

/** Whether the Access sign-in cookie is one scripts can read: Cloudflare's default, which a setting there turns off. */
const signInReadable = () => /(?:^|;\s*)CF_Authorization=/.test(document.cookie);

type Stats = Awaited<ReturnType<typeof api.stats>>;

const names = (list: string[]) => list.slice(0, 3).join(', ') + (list.length > 3 ? `, and ${list.length - 3} more` : '');

export function SettingsDialog() {
  const open = useApp((s) => s.settingsOpen);
  const me = useApp((s) => s.me);
  const lastBackup = useApp((s) => s.lastBackup);
  const settings = useSettings();
  const [section, setSection] = useState<Section>('appearance');
  const [stats, setStats] = useState<Stats | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);

  // Opened for a particular section (the backup reminder on Home opens Data).
  const requested = useApp((s) => s.settingsSection);
  useEffect(() => {
    if (!open || !requested) return;
    if (SECTIONS.some((s) => s.id === requested)) setSection(requested as Section);
    useApp.setState({ settingsSection: null });
  }, [open, requested]);

  useEffect(() => {
    if (open && section === 'data') api.stats().then(setStats).catch(() => setStats(null));
  }, [open, section]);

  // On a phone the sections are a row that scrolls sideways: the one picked comes to the middle, so the
  // ones beside it can be seen to be there.
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    const at = navRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    at?.scrollIntoView?.({ inline: 'center', block: 'nearest' });
  }, [section, open]);

  if (!open) return null;
  const close = () => {
    if (!busy) useApp.setState({ settingsOpen: false });
  };

  const run = async (label: string, fn: (p: (m: string, f?: number) => void) => Promise<void>) => {
    setBusy(label);
    setProgress(0);
    try {
      await fn((m, f) => {
        setBusy(m);
        if (f !== undefined) setProgress(f);
      });
    } catch (err) {
      toast(errorMessage(err), { kind: 'error' });
    } finally {
      setBusy(null);
      setProgress(null);
      api.stats().then(setStats).catch(() => undefined);
    }
  };

  /** Markdown files picked (or a folder of them) made into notes. */
  const importNotes = async (from?: 'folder') => {
    const files = await pickFiles('.md,.markdown,.txt,text/markdown,text/plain', true, from);
    if (!files.length) return;
    await run('Importing…', async (p) => {
      const { count, failed, reason, others } = await importMarkdownFiles(files, p);
      const done = `Imported ${count} ${count === 1 ? 'note' : 'notes'}`;
      if (failed.length) toast(`${done}, but not ${names(failed)}: ${reason}`, { kind: 'error', timeout: 15_000 });
      else if (!count) toast('There are no .md or .txt files in that folder.', { kind: 'error' });
      else if (others) toast(`${done}. ${others} other ${others === 1 ? 'file isn’t a note and was' : 'files aren’t notes and were'} left out.`, { timeout: 12_000 });
      else toast(done, { kind: 'success' });
    });
  };

  /** Downloads a backup of everything: encrypted, or a readable .zip after a warning. */
  const backup = async (sealed: boolean) => {
    if (!sealed) {
      const ok = await confirmDialog({
        title: 'Download a readable copy?',
        message: 'This .zip isn’t encrypted: anyone who gets the file can read every note, image and drawing in it. Keep it somewhere safe.',
        confirmLabel: 'Download readable copy',
      });
      if (!ok) return;
    }
    await run(sealed ? 'Preparing encrypted backup…' : 'Preparing backup…', async (p) => {
      const { blob, filename, missing, unreadable, unsent } = await exportBackup(p, { encrypted: sealed });
      downloadBlob(blob, filename);
      // Remembered for every device, for the reminder on Home: once it has everything that could be in
      // it (a file that couldn't be downloaded, or edits still on this device, call for another).
      if (!missing.length && !unsent.length) {
        api.markBackup().then(
          ({ at }) => useApp.setState({ lastBackup: at }),
          () => undefined,
        );
      }
      const gaps: string[] = [];
      if (unsent.length) {
        const one = unsent.length === 1;
        gaps.push(
          `Backup downloaded without the latest edits to ${one ? 'one note' : `${unsent.length} notes`}, which haven’t reached the server yet: ${names(unsent.map((t) => `“${t}”`))}. They’re kept on this device; back up again once they’ve synced.`,
        );
      }
      if (unreadable.length) {
        const one = unreadable.length === 1;
        gaps.push(
          `Backup downloaded without ${one ? 'one note' : `${unreadable.length} notes`} this device can’t decrypt: ${names(unreadable.map((t) => `“${t}”`))}. ${one ? 'It was' : 'They were'} encrypted with a different key, or changed outside Lumen.`,
        );
      }
      if (missing.length) {
        gaps.push(
          `${gaps.length ? '' : 'Backup downloaded, but '}${missing.length} ${missing.length === 1 ? 'file' : 'files'} couldn’t be included${gaps.length ? ' either' : ''}: ${names(missing)}. Check your connection and try again.`,
        );
      }
      if (gaps.length) toast(gaps.join(' '), { kind: 'error', timeout: 15000 });
      else toast(sealed ? 'Encrypted backup downloaded' : 'Backup downloaded', { kind: 'success' });
    });
  };

  /** For an encrypted backup this device has no key for: the passphrase or recovery key from when it was made. */
  const askBackupSecret = (retry: boolean) =>
    promptDialog({
      title: 'Unlock this backup',
      message: `${retry ? 'That didn’t open it. ' : ''}This backup is encrypted, and this device doesn’t have its key. Enter the passphrase or recovery key you had when you made it.`,
      placeholder: 'Passphrase or recovery key',
      confirmLabel: 'Unlock',
      secret: true,
    });

  const restoreFile = (file: File) =>
    run('Restoring…', async (p) => {
      const r = await restoreBackup(file, p, askBackupSecret);
      if (r) {
        const { message, kind } = restoreSummary(r);
        toast(message, { kind, ...(kind === 'error' ? { timeout: 15_000 } : {}) });
      }
    });

  const cleanup = () =>
    run('Checking for unused files…', async () => {
      const preview = await findUnusedFiles();
      if (!preview.files.length && !preview.drawings.length) {
        toast(NOTHING_UNUSED, { kind: 'success' });
        return;
      }
      if (!(await confirmDialog(unusedFilesQuestion(preview)))) return;
      const done = await deleteUnusedFiles(preview);
      toast(`Freed ${formatBytes(done.bytes)}`, { kind: 'success' });
    });

  const current = SECTIONS.find((s) => s.id === section)!;

  return (
    <Modal open size="xl" onClose={close} className="settings" label="Settings">
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections" ref={navRef}>
          <p className="settings-nav-title">Settings</p>
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`settings-nav-item${section === s.id ? ' is-active' : ''}`}
              aria-current={section === s.id ? 'page' : undefined}
              onClick={() => setSection(s.id)}
            >
              {s.icon}
              <span>{s.label}</span>
            </button>
          ))}
        </nav>

        <div className="settings-main">
          <header className="settings-head">
            {/* On a phone the section's name is on its tab, right below. */}
            <h2>
              <span className="settings-section-name">{current.label}</span>
              <span className="settings-phone-title">Settings</span>
            </h2>
            <button type="button" className="icon-btn icon-btn-sm" aria-label="Close settings" onClick={close}>
              <X size={16} />
            </button>
          </header>
          {/* Each section starts at its top; the shortcuts, with nothing in them to Tab to, can be scrolled from the keyboard. */}
          <div className="settings-body" key={section} tabIndex={section === 'shortcuts' ? 0 : undefined}>
            {section === 'appearance' && (
              <>
                <Row label="Theme">
                  <Segmented
                    label="Theme"
                    value={settings.theme}
                    onChange={(v) => settings.update({ theme: v })}
                    options={[
                      { value: 'system', label: 'System', icon: <Monitor size={14} /> },
                      { value: 'light', label: 'Light', icon: <Sun size={14} /> },
                      { value: 'dark', label: 'Dark', icon: <Moon size={14} /> },
                    ]}
                  />
                </Row>
                <Row label="Note font">
                  <Segmented
                    label="Note font"
                    value={settings.noteFont}
                    onChange={(v) => settings.update({ noteFont: v })}
                    options={[
                      { value: 'sans', label: 'Sans' },
                      { value: 'serif', label: 'Serif' },
                      { value: 'mono', label: 'Mono' },
                    ]}
                  />
                </Row>
                <Row label="Text size" hint={`${settings.fontSize}px`}>
                  <input
                    type="range"
                    className="range"
                    min={14}
                    max={21}
                    step={1}
                    value={settings.fontSize}
                    onChange={(e) => settings.update({ fontSize: Number(e.target.value) })}
                    aria-label="Text size"
                  />
                </Row>
                <Row label="Spell check">
                  <Switch k="spellcheck" label="Spell check" />
                </Row>
                <p className="setting-note">
                  Settings follow you to your other devices (encrypted with your notes), except text size, the
                  width of the sidebar and note list, which folders are open, and locking automatically, which are set for
                  each device.
                </p>
              </>
            )}

            {section === 'data' && (
              <>
                <div className="stat-grid">
                  <div className="stat">
                    <span className="stat-value">{stats ? stats.notes.active ?? 0 : '–'}</span>
                    <span className="stat-label">Notes</span>
                  </div>
                  <div className="stat">
                    <span className="stat-value">{stats ? formatBytes(stats.files.bytes) : '–'}</span>
                    <span className="stat-label">{stats ? `${stats.files.count} file${stats.files.count === 1 ? '' : 's'}` : 'Files'}</span>
                  </div>
                  <div className="stat">
                    <span className="stat-value">{stats ? formatBytes(stats.drawings.bytes) : '–'}</span>
                    <span className="stat-label">{stats ? `${stats.drawings.count} drawing${stats.drawings.count === 1 ? '' : 's'}` : 'Drawings'}</span>
                  </div>
                </div>
                <Row
                  label="File storage"
                  hint={
                    me?.storage === 'kv'
                      ? 'Cloudflare Workers KV, 1 GB free.'
                      : 'Not set up yet. Uploads stay off until a KV namespace is connected.'
                  }
                >
                  <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => void cleanup()}>
                    Remove unused files
                  </button>
                </Row>
                <Row
                  label="Back up everything"
                  hint={
                    <>
                      An encrypted file of every note, image and drawing. It opens in Lumen with your passphrase or recovery key (the
                      ones you have when you make it), even if this Lumen is gone.{' '}
                      <span className="backup-when">{lastBackup ? `Last backup ${relativeTime(lastBackup)}.` : 'No backup made yet.'}</span>
                    </>
                  }
                >
                  <div className="row-actions">
                    <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => void backup(false)}>
                      Readable .zip
                    </button>
                    <button type="button" className="btn btn-sm btn-primary" disabled={!!busy} onClick={() => void backup(true)}>
                      Download backup
                    </button>
                  </div>
                </Row>
                <Row
                  label="Restore a backup"
                  hint="Bring back notes and files from a Lumen backup (encrypted, or a .zip). Notes with the same id are replaced."
                >
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!!busy}
                    onClick={async () => {
                      const [file] = await pickFiles('.lumenbackup,.zip,application/zip', false);
                      if (!file) return;
                      const ok = await confirmDialog({
                        title: 'Restore from this backup?',
                        message: `Notes in ${file.name} replace notes with the same id here.`,
                        confirmLabel: 'Restore',
                      });
                      if (!ok) return;
                      await restoreFile(file);
                    }}
                  >
                    Choose file
                  </button>
                </Row>
                <Row label="Import Markdown" hint="Each .md or .txt file becomes a note in the folder you’re viewing. A whole folder comes with its subfolders.">
                  <div className="row-actions">
                    <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => void importNotes()}>
                      Choose files
                    </button>
                    {'webkitdirectory' in HTMLInputElement.prototype && (
                      <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => void importNotes('folder')}>
                        Choose a folder
                      </button>
                    )}
                  </div>
                </Row>
                {busy && (
                  <div className="progress" role="status">
                    <span>{busy}</span>
                    <div className="progress-bar">
                      <div style={{ width: `${Math.round((progress ?? 0) * 100)}%` }} />
                    </div>
                  </div>
                )}
              </>
            )}

            {section === 'security' && (
              <>
                {me?.verified ? (
                  <div className="callout-card is-ok">
                    <ShieldCheck size={20} />
                    <div>
                      <strong>Protected by Cloudflare Access</strong>
                      <p>Every request is checked before any note is sent{me.email ? `. Signed in as ${me.email}.` : '.'}</p>
                    </div>
                  </div>
                ) : (
                  <div className="callout-card is-warn">
                    <CircleAlert size={20} />
                    <div>
                      <strong>Running locally without Cloudflare Access</strong>
                      <p>
                        That’s expected on your own computer. Once deployed, nothing (not even the app itself) is served until Cloudflare Access
                        has signed you in.
                      </p>
                    </div>
                  </div>
                )}
                {signInReadable() && (
                  <div className="callout-card is-warn">
                    <CircleAlert size={20} />
                    <div>
                      <strong>Your sign-in can be read by scripts on this page</strong>
                      <p>
                        Cloudflare leaves this open unless told otherwise. In the Cloudflare dashboard, open Zero Trust → Access controls → Applications →
                        your Lumen application → Advanced settings → Cookie settings: turn on <strong>HTTP Only</strong> and set{' '}
                        <strong>SameSite</strong> to <strong>Lax</strong>. Then sign out and in again.
                      </p>
                    </div>
                  </div>
                )}
                <EncryptionSettings />
                <Row
                  label="Images from other websites"
                  hint="Loading one tells that website your IP address and when you opened the note. Ask first shows a box that opens it in a new tab instead, and has your browser refuse to load anything else from other websites in your notes."
                >
                  <select
                    className="input input-sm select-input"
                    value={settings.remoteImages}
                    aria-label="Images from other websites"
                    onChange={(e) => {
                      settings.update({ remoteImages: e.target.value as 'load' | 'ask' });
                      // The browser's rule against them holds until the page opens again.
                      if (e.target.value === 'load' && imagesRestricted()) {
                        toast('Images from other websites load once Lumen is reloaded.', { action: { label: 'Reload', run: () => location.reload() }, timeout: 12_000 });
                      }
                    }}
                  >
                    <option value="load">Load automatically</option>
                    <option value="ask">Ask first</option>
                  </select>
                </Row>
                <Row
                  label="Sign out of this device"
                  hint="Removes the notes, files and drawings this browser keeps for offline use, then ends your Access session."
                >
                  <button type="button" className="btn btn-sm" onClick={() => void signOutOfDevice(me?.via === 'local')}>
                    <LogOut size={14} /> Sign out
                  </button>
                </Row>
                <p className="setting-note">
                  Notes live in your own Cloudflare account: text in a D1 database, files in Workers KV. Unsaved
                  edits are also kept in this browser until the server confirms them, encrypted.
                </p>
                <p className="setting-note">
                  Encryption protects what’s stored. The app itself still comes from your Worker, so anyone who could change its code
                  could capture your passphrase the next time you unlock: keep your Cloudflare and GitHub accounts behind two-step sign-in.
                </p>
              </>
            )}

            {section === 'shortcuts' && (
              <div className="shortcuts">
                <div className="shortcuts-touch">
                  <h3>With a finger</h3>
                  {[
                    ['Press and hold', 'A note, folder or tag: what can be done with it'],
                    ['Press and hold', 'The + button: a template, drawing, diagram or folder instead'],
                  ].map(([k, d]) => (
                    <div key={d} className="shortcut">
                      <span>{d}</span>
                      <span className="shortcut-keys">
                        <kbd>{k}</kbd>
                      </span>
                    </div>
                  ))}
                  <h3>With a keyboard</h3>
                </div>
                {[
                  [`${modKey()} K`, 'Search notes and run commands'],
                  [`${modKey()} Enter`, 'In search: new note with the typed title'],
                  ['Alt N', 'New note'],
                  ['↑ ↓', 'Move between notes in the list'],
                  ['Delete', 'In the list: move the note to the trash'],
                  [`${modKey()} click, Shift click`, 'Choose several notes in the list'],
                  [`${modKey()} A`, 'Choose every note in the list (Esc lets them go)'],
                  ['→ ←', 'Open or close a folder in the sidebar'],
                  [`${modKey()} E`, 'Switch between reading and editing'],
                  [`${modKey()} S`, 'Save now'],
                  [`${modKey()} \\`, 'Show or hide the sidebar'],
                  [`${modKey()} ,`, 'Open settings'],
                  ['?', 'Show these shortcuts'],
                  [`${modKey()} B`, 'Bold'],
                  [`${modKey()} I`, 'Italic'],
                  // Ctrl Shift X is often taken before the browser sees it (see STRIKE_KEYS in Editor.tsx).
                  [isMac() ? '⌘ Shift X' : 'Ctrl Shift X or Alt Shift 5', 'Strikethrough'],
                  [`${modKey()} Shift H`, 'Highlight'],
                  [`${modKey()} \``, 'Inline code'],
                  [`${modKey()} Shift K`, 'Insert link'],
                  // The browser's own key, not Lumen's: on a Mac, Safari's (and the system's) has ⌥ too.
                  [isMac() ? '⌘ ⌥ Shift V' : 'Ctrl Shift V', 'Paste as plain text (a normal paste turns formatting into Markdown)'],
                  [`${modKey()} Enter`, 'Tick a task (or make the line one)'],
                  [`${modKey()} ${altKey()} 1–6`, 'Heading 1 to 6'],
                  [`${modKey()} ${altKey()} 0`, 'Plain text'],
                  [`${modKey()} F`, 'Find and replace in the note'],
                  [`${modKey()} click`, 'Open a link while editing'],
                  ['/', 'Insert menu'],
                  ['[[', 'Link to another note'],
                  ['Tab', 'A list item in under the one above (in a table: the next cell)'],
                  ['Shift Tab', 'A list item back out (in a table: the previous cell)'],
                ].map(([k, d]) => (
                  <div key={d} className="shortcut">
                    <span>{d}</span>
                    {/* "A or B": either does it. */}
                    <span className="shortcut-keys">
                      {k.split(' or ').map((alt, i) => (
                        <Fragment key={i}>
                          {i > 0 && <span className="shortcut-or">or</span>}
                          {alt.split(' ').map((p, j) => (
                            <kbd key={j}>{p}</kbd>
                          ))}
                        </Fragment>
                      ))}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
