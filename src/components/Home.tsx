import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  FileText,
  Folder as FolderIcon,
  HardDriveDownload,
  PenTool,
  Settings,
  Workflow,
} from 'lucide-react';
import { readCapture, writeCapture } from '../lib/capture';
import {
  captureNote,
  openNote,
  openTasks as openTasksView,
  setFilter,
  useApp,
} from '../lib/store';
import { isTemplate } from '../lib/journal';
import { syncNotes } from '../lib/library';
import { knownText } from '../lib/liveEdit';
import { tasksOf } from '../lib/tasks';
import { greeting, modKey, noteTitle, previewOf, shortTime, todayIso } from '../lib/utils';
import { APP_NAME, BrandMark } from './Sidebar';
import { AssetImg } from './AssetImg';
import { noteMenuItems, useNotePress } from './NoteList';
import { IconButton, MenuPopover, Skeleton } from './ui';

/** As last counted: still shown while the text of a note changed on another device is on its way. */
let dueCounts = { overdue: 0, dueToday: 0 };

/**
 * How many open tasks are overdue and due today. Only a note's text says, so those of `ids` (the notes with
 * open tasks) are read, from this device where it has them, a moment after Lumen opens rather than as it does.
 */
function useDueCounts(ids: string[]): typeof dueCounts {
  // Drawn again when the date moves on.
  useApp((s) => s.day);
  const [, redraw] = useState(0);
  useEffect(() => {
    if (!ids.length) return;
    let live = true;
    const timer = setTimeout(() => {
      void syncNotes(ids).then(
        () => live && redraw((n) => n + 1),
        () => undefined,
      );
    }, 1500);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [ids]);
  const today = todayIso();
  const counts = { overdue: 0, dueToday: 0 };
  for (const id of ids) {
    const text = knownText(id)?.content;
    if (text === undefined) return dueCounts;
    for (const t of tasksOf(id, text)) {
      if (t.done || !t.due) continue;
      if (t.due < today) counts.overdue++;
      else if (t.due === today) counts.dueToday++;
    }
  }
  dueCounts = counts;
  return counts;
}

const BACKUP_SNOOZE = 'kb.backup.snooze';
const DAY = 86_400_000;

/**
 * A reminder to download a backup when there's never been one, or the last was over a month ago (on any
 * device). "Later" puts it off for a week on this device.
 */
function BackupNudge({ total }: { total: number }) {
  const lastBackup = useApp((s) => s.lastBackup);
  const [snoozed, setSnoozed] = useState(() => {
    try {
      return Number(localStorage.getItem(BACKUP_SNOOZE) || 0) > Date.now();
    } catch {
      return false;
    }
  });
  if (snoozed || total < 3) return null;
  if (lastBackup && Date.now() - lastBackup < 30 * DAY) return null;
  const days = lastBackup ? Math.floor((Date.now() - lastBackup) / DAY) : null;
  const later = () => {
    try {
      localStorage.setItem(BACKUP_SNOOZE, String(Date.now() + 7 * DAY));
    } catch {
      /* shown again next time */
    }
    setSnoozed(true);
  };
  return (
    <div className="backup-nudge" role="status">
      <span className="backup-nudge-icon" aria-hidden="true">
        <HardDriveDownload size={18} />
      </span>
      <span className="backup-nudge-text">
        <strong>{days === null ? 'You haven’t backed up your notes yet' : `Your last backup was ${days} days ago`}</strong>
        <span>
          A backup is your own copy of everything, in case something goes wrong. It’s encrypted, and takes a minute.
        </span>
      </span>
      <span className="backup-nudge-actions">
        <button type="button" className="btn btn-sm btn-ghost" onClick={later}>
          Later
        </button>
        <button type="button" className="btn btn-sm btn-primary" onClick={() => useApp.setState({ settingsOpen: true, settingsSection: 'data' })}>
          Back up now
        </button>
      </span>
    </div>
  );
}

// Memoised: it has no props, so the app redrawing around it (the drawer, a setting) leaves it be.
export const Home = memo(function Home() {
  const notes = useApp((s) => s.notes);
  const folders = useApp((s) => s.folders);
  const status = useApp((s) => s.status);
  const [draft, setDraft] = useState(() => {
    try {
      return readCapture();
    } catch {
      return '';
    }
  });
  const [saving, setSaving] = useState(false);
  const { menu, closeMenu, press } = useNotePress();
  const areaRef = useRef<HTMLTextAreaElement>(null);
  // The date and greeting as of each redraw, and Home redraws once a minute and when it comes back into
  // view: an installed app left open overnight shows today, not yesterday's "Good evening".
  const now = new Date();
  const [, redraw] = useState(0);
  useEffect(() => {
    const tick = () => redraw((n) => n + 1);
    const timer = setInterval(tick, 60_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  useEffect(() => {
    try {
      writeCapture(draft);
    } catch {
      /* ignore */
    }
  }, [draft]);

  useLayoutEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
  }, [draft]);

  const folderName = useMemo(() => new Map(folders.map((f) => [f.id, f.name])), [folders]);
  const { recent, openTasks, withTasks, total } = useMemo(() => {
    const live = Object.values(notes).filter((n) => !n.deleted_at);
    const byRecent = live.slice().sort((a, b) => b.updated_at - a.updated_at);
    let openTasks = 0;
    const withTasks: string[] = [];
    for (const n of live) {
      if (n.info?.t && n.info.t[0] < n.info.t[1] && !isTemplate(n, folders)) {
        openTasks += n.info.t[1] - n.info.t[0];
        withTasks.push(n.id);
      }
    }
    return {
      recent: byRecent.slice(0, 8),
      openTasks,
      withTasks,
      total: live.length,
    };
  }, [notes, folders]);
  const { overdue, dueToday } = useDueCounts(withTasks);

  const save = async () => {
    if (!draft.trim() || saving) return;
    const sent = draft;
    setSaving(true);
    const ok = !!(await captureNote(sent));
    setSaving(false);
    // Only what was sent: the box stays open while it saves, and words typed meanwhile stay in it.
    if (ok) setDraft((d) => (d.startsWith(sent) ? d.slice(sent.length).trimStart() : d));
  };

  const dateLabel = now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });

  return (
    <section className="note-pane home" aria-label="Home">
      <header className="pane-header home-header">
        <div className="home-brand">
          <BrandMark size={24} />
          <span className="wordmark">{APP_NAME}</span>
        </div>
        <span className="spacer" />
        <IconButton label="Settings" className="home-mobile-only" onClick={() => useApp.setState({ settingsOpen: true })}>
          <Settings size={18} />
        </IconButton>
      </header>

      <div className="home-scroll">
        <div className="home-inner" {...press}>
          <div className="home-hero">
            <p className="home-date">{dateLabel}</p>
            <h1 className="home-greeting">{greeting(now)}</h1>
            {status === 'loading' && (
              // Its line, held until the notes are in, so nothing below moves when the summary arrives.
              <p className="home-summary is-pending" aria-hidden="true">
                {' '}
                <Skeleton width="18em" height={12} />
              </p>
            )}
            {status === 'ready' && (
              <p className="home-summary">
                {total === 0 ? (
                  'Nothing here yet. Capture a first thought below.'
                ) : openTasks > 0 ? (
                  <>
                    {total} {total === 1 ? 'note' : 'notes'}, with{' '}
                    <button type="button" className="link-btn home-tasks-link" onClick={openTasksView}>
                      {openTasks} open {openTasks === 1 ? 'task' : 'tasks'}
                    </button>
                    {overdue || dueToday
                      ? `: ${[overdue && `${overdue} overdue`, dueToday && `${dueToday} due today`].filter(Boolean).join(', ')}.`
                      : ` across ${withTasks.length} ${withTasks.length === 1 ? 'note' : 'notes'}.`}
                  </>
                ) : (
                  `${total} ${total === 1 ? 'note' : 'notes'}, and no open tasks.`
                )}
              </p>
            )}
          </div>

          <form
            className="capture"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <textarea
              ref={areaRef}
              value={draft}
              rows={2}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void save();
                }
              }}
              placeholder="Capture a thought, a link or a to-do…"
              aria-label="Quick capture"
              name="quick-capture"
            />
            <div className="capture-bar">
              <span className="capture-hint">The first line becomes the title.</span>
              <span className="spacer" />
              <span className="capture-keys" aria-hidden="true">
                <kbd>{modKey()}</kbd>
                <kbd>Enter</kbd>
              </span>
              <button type="submit" className="btn btn-primary btn-sm" disabled={!draft.trim() || saving}>
                Save note
              </button>
            </div>
          </form>

          {status === 'ready' && <BackupNudge total={total} />}

          {status === 'loading' ? (
            // Placeholder rows until the notes are in, replaced whole by the section below.
            <div className="home-section home-loading" aria-hidden="true">
              <div className="home-section-head">
                <Skeleton width={128} height={14} />
              </div>
              <div className="recent-list">
                {Array.from({ length: 4 }, (_, i) => (
                  <div key={i} className="recent-skel">
                    <Skeleton width={36} height={36} radius={9} />
                    <span>
                      <Skeleton width="40%" height={12} />
                      <Skeleton width="75%" height={10} />
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <>
              <section className="home-section" aria-label="Recently edited">
                <div className="home-section-head">
                  <h2>Recently edited</h2>
                  {recent.length > 0 && (
                    <button type="button" className="link-btn" onClick={() => setFilter({ kind: 'all' })}>
                      All notes
                    </button>
                  )}
                </div>
                {recent.length === 0 ? (
                  <p className="home-empty">Notes you edit show up here.</p>
                ) : (
                  <div className="recent-list">
                    {recent.map((n) => (
                      <a
                        key={n.id}
                        href={`/note/${n.id}`}
                        data-id={n.id}
                        className="recent"
                        onClick={(e) => {
                          if (e.metaKey || e.ctrlKey) return;
                          e.preventDefault();
                          openNote(n.id);
                        }}
                      >
                        <span className={`recent-icon${n.info?.th ? ' has-thumb' : ''}${n.info?.th?.startsWith('/api/drawings/') ? ' is-drawing' : ''}`}>
                          {n.info?.th ? (
                            <AssetImg src={n.info.th} alt="" loading="lazy" />
                          ) : n.info?.d ? (
                            <Workflow size={16} />
                          ) : n.info?.dr ? (
                            <PenTool size={16} />
                          ) : (
                            <FileText size={16} />
                          )}
                        </span>
                        <span className="recent-text">
                          <span className="recent-title">{noteTitle(n.title)}</span>
                          <span className="recent-excerpt">
                            {n.folder_id && folderName.get(n.folder_id) && (
                              <span className="recent-folder">
                                <FolderIcon size={11} /> {folderName.get(n.folder_id)}
                              </span>
                            )}
                            <span className="recent-snippet">{previewOf(n.title, n.excerpt) || 'No additional text'}</span>
                          </span>
                        </span>
                        <time className="recent-time">{shortTime(n.updated_at)}</time>
                      </a>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
      {menu && <MenuPopover anchor={menu} items={noteMenuItems(menu.note, folders)} onClose={closeMenu} />}
    </section>
  );
});
