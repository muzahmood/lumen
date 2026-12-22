import { memo, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, CalendarClock, CalendarPlus, Check, CircleCheck, FileText, Folder as FolderIcon, ListTodo, Repeat, Search, X } from 'lucide-react';
import { captureToJournal, isTemplate } from '../lib/journal';
import { changeNoteText, knownText } from '../lib/liveEdit';
import { libraryDocs, syncLibrary } from '../lib/library';
import { useMediaQuery } from '../lib/settings';
import { goBack, openNote, promptDialog, toast, useApp } from '../lib/store';
import { daysFromToday, rescheduleIn } from '../lib/taskDates';
import { dueLabel, tasksOf, toggleTaskIn, type Task } from '../lib/tasks';
import type { NoteMeta } from '../lib/types';
import { noteTitle, todayIso } from '../lib/utils';
import { IconButton, MenuButton, Segmented, Spinner, type MenuItem } from './ui';

interface Item {
  note: NoteMeta;
  task: Task;
  key: string;
}

/** When a task was ticked: "today", "yesterday", or the date ("Nov 3"). */
const doneLabel = (on: string, today: string) => {
  const label = dueLabel(on, today);
  return label === 'Today' || label === 'Yesterday' ? label.toLowerCase() : label;
};

const itemKey = (noteId: string, t: Pick<Task, 'line' | 'text'>) => `${noteId}\u0000${t.line}\u0000${t.text}`;

/** When an open task is due, set from the list: today, tomorrow, a week on, a date picked, or none. */
function dueItems(item: Item, onDue: (item: Item, due: string | null) => void): MenuItem[] {
  const { due } = item.task;
  const set = (d: string | null) => () => onDue(item, d);
  return [
    { label: 'Today', onSelect: set(daysFromToday(0)), checked: due === daysFromToday(0) },
    { label: 'Tomorrow', onSelect: set(daysFromToday(1)), checked: due === daysFromToday(1) },
    { label: 'In a week', onSelect: set(daysFromToday(7)), checked: due === daysFromToday(7) },
    {
      label: 'Pick a date…',
      onSelect: () => {
        void promptDialog({ title: 'Due date', date: true, initial: due ?? daysFromToday(0), confirmLabel: 'Set date' }).then((picked) => {
          if (picked && /^\d{4}-\d{2}-\d{2}$/.test(picked)) onDue(item, picked);
        });
      },
    },
    ...(due ? [{ separator: true }, { label: 'No date', onSelect: set(null) }] : []),
  ];
}

function TaskRow({
  item,
  showNote,
  today,
  onToggle,
  onDue,
}: {
  item: Item;
  showNote: boolean;
  today: string;
  onToggle: (item: Item) => void;
  onDue: (item: Item, due: string | null) => void;
}) {
  const { task, note } = item;
  const overdue = !task.done && !!task.due && task.due < today;
  return (
    <li className={`task-row${task.done ? ' is-done' : ''}`} style={{ paddingLeft: 14 + task.depth * 22 }}>
      <input
        type="checkbox"
        className="task-box"
        checked={task.done}
        onChange={() => onToggle(item)}
        aria-label={`${task.done ? 'Mark not done' : 'Mark done'}: ${task.text || 'Untitled task'}`}
      />
      <span className="task-body">
        <button type="button" className="task-text" onClick={() => openNote(note.id, { hash: `#L${task.line}` })}>
          {task.text || <span className="task-empty">Untitled task</span>}
        </button>
        {(task.due || showNote || task.repeat || (task.done && task.doneOn)) && (
          <span className="task-meta">
            {task.due && (
              <span className={`task-due${overdue ? ' is-overdue' : task.due === today ? ' is-today' : ''}`}>
                <CalendarClock size={12} aria-hidden="true" /> {dueLabel(task.due, today)}
              </span>
            )}
            {task.repeat && (
              <span className="task-repeat">
                <Repeat size={12} aria-hidden="true" /> {task.repeat[0].toUpperCase() + task.repeat.slice(1)}
              </span>
            )}
            {task.done && task.doneOn && (
              <span className="task-done-on">
                <Check size={12} aria-hidden="true" /> Done {doneLabel(task.doneOn, today)}
              </span>
            )}
            {showNote && (
              <button type="button" className="task-note" onClick={() => openNote(note.id, { hash: `#L${task.line}` })}>
                <FileText size={12} aria-hidden="true" /> {noteTitle(note.title)}
              </button>
            )}
          </span>
        )}
      </span>
      {!task.done && (
        <MenuButton
          label={task.due ? `Change when “${task.text || 'Untitled task'}” is due` : `Give “${task.text || 'Untitled task'}” a date`}
          icon={<CalendarPlus size={15} />}
          items={() => dueItems(item, onDue)}
          className="task-when"
        />
      )}
    </li>
  );
}

// Memoised: it has no props, so the app redrawing around it (a drawer opened) leaves it be.
export const TasksView = memo(function TasksView() {
  const notes = useApp((s) => s.notes);
  const folders = useApp((s) => s.folders);
  const status = useApp((s) => s.status);
  const isPhone = useMediaQuery('(max-width: 759px)');
  const [mode, setMode] = useState<'open' | 'all'>('open');
  // Narrows the list to tasks whose text, note, folder or tags have every word typed.
  const [find, setFind] = useState('');
  const [adding, setAdding] = useState('');
  const [synced, setSynced] = useState(false);
  const [rev, setRev] = useState(0);
  // Ticked here: still shown (struck through) until the view is left, so a slip is easy to undo.
  const [justDone, setJustDone] = useState<Set<string>>(() => new Set());
  // Drawn again when the date moves on (what's due today, and what's overdue, change at midnight).
  useApp((s) => s.day);
  const today = todayIso();

  // Every note's text, kept in step with the note list (other devices' edits included).
  useEffect(() => {
    if (status !== 'ready') return;
    let live = true;
    void syncLibrary()
      .catch(() => undefined)
      .finally(() => {
        if (!live) return;
        setSynced(true);
        setRev((r) => r + 1);
      });
    return () => {
      live = false;
    };
  }, [notes, status]);

  const folderName = useMemo(() => new Map(folders.map((f) => [f.id, f.name])), [folders]);
  const words = useMemo(
    () =>
      find
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.replace(/^#+/, '')),
    [find],
  );

  const { dated, byNote, openCount, overdueCount, unread, hidden } = useMemo(() => {
    const docs = libraryDocs();
    const dated: Item[] = [];
    const byNote: Array<{ note: NoteMeta; items: Item[] }> = [];
    let openCount = 0;
    let overdueCount = 0;
    let unread = 0;
    // Tasks left out by the filter.
    let hidden = 0;
    const live = Object.values(notes)
      // Templates hold tasks for the notes made from them, not tasks of their own.
      .filter((n) => !n.deleted_at && !isTemplate(n, folders))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated_at - a.updated_at);
    for (const note of live) {
      const text = knownText(note.id)?.content;
      if (text === undefined) {
        // Not read yet (offline, or still loading): counted if its preview says it has tasks.
        if (note.info?.t && note.info.t[1] > 0 && !docs.has(note.id)) unread++;
        continue;
      }
      const items: Item[] = [];
      // What a task is found by besides its own text: its note's title, folder and tags.
      const about = words.length ? `${note.title} ${note.folder_id ? folderName.get(note.folder_id) ?? '' : ''}`.toLowerCase() : '';
      const tags = words.length ? note.tags.map((t) => t.toLowerCase()) : [];
      for (const task of tasksOf(note.id, text)) {
        const key = itemKey(note.id, task);
        if (!task.done) {
          openCount++;
          if (task.due && task.due < today) overdueCount++;
        }
        const shown = mode === 'all' || !task.done || justDone.has(key);
        if (!shown) continue;
        if (words.length) {
          const hay = `${task.text.toLowerCase()} ${about} ${tags.join(' ')}`;
          // "#home" is a tag (or one under it); other words are found anywhere, tags included.
          const fits = (w: string) => (w.startsWith('#') ? tags.some((t) => t.startsWith(w.replace(/^#+/, ''))) : hay.includes(w));
          if (!words.every(fits)) {
            hidden++;
            continue;
          }
        }
        const item = { note, task, key };
        if (task.due && (!task.done || justDone.has(key))) dated.push(item);
        else items.push(item);
      }
      if (items.length) byNote.push({ note, items });
    }
    dated.sort((a, b) => a.task.due!.localeCompare(b.task.due!) || a.note.title.localeCompare(b.note.title) || a.task.line - b.task.line);
    return { dated, byNote, openCount, overdueCount, unread, hidden };
    // `rev` stands for the texts (the on-device copy and unsent edits), which aren't React state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notes, folders, folderName, mode, justDone, rev, today, words]);

  /** A task's line changed in its note by `edit`: false, said so, when the task isn't there as listed (null). */
  const changeTask = (item: Item, edit: (src: string) => string | null) => {
    let missing = false;
    const changed = changeNoteText(item.note.id, (src) => {
      const next = edit(src);
      if (next === null) missing = true;
      return next ?? src;
    });
    if (changed && !missing) return true;
    toast('That task has changed since this list was made. Open the note to see it.', {
      kind: 'error',
      action: { label: 'Open', run: () => openNote(item.note.id) },
    });
    return false;
  };

  const toggle = (item: Item) => {
    const done = !item.task.done;
    if (changeTask(item, (src) => toggleTaskIn(src, item.task, done, todayIso()))) {
      // A repeating task ticked has its next one added above it, so it's now a line further down.
      const key = done && item.task.repeat ? itemKey(item.note.id, { line: item.task.line + 1, text: item.task.text }) : item.key;
      setJustDone((prev) => {
        const next = new Set(prev);
        if (done) next.add(key);
        else next.delete(key);
        return next;
      });
    }
    setRev((r) => r + 1);
  };

  /** What's typed in the box, as a task at the end of today's journal entry. */
  const add = async () => {
    const text = adding.trim().replace(/^[-*+]\s+\[[ xX]?\]\s*/, '');
    if (!text) return;
    setAdding('');
    // Not saved: back in the box, unless something else is typed there by now.
    if (!(await captureToJournal(`- [ ] ${text}`))) setAdding((now) => now || text);
    setRev((r) => r + 1);
  };

  /** A task given another due date (or none), on its line in its note. */
  const reschedule = (item: Item, due: string | null) => {
    if (changeTask(item, (src) => rescheduleIn(src, item.task, due))) {
      if (due) {
        const label = dueLabel(due, todayIso());
        toast(`Due ${/^(Today|Tomorrow|Yesterday)$/.test(label) ? label.toLowerCase() : `on ${label}`}`);
      } else {
        toast('No due date now');
      }
    }
    setRev((r) => r + 1);
  };

  const overdue = dated.filter((i) => i.task.due! < today);
  const dueToday = dated.filter((i) => i.task.due === today);
  const upcoming = dated.filter((i) => i.task.due! > today);
  const loading = status !== 'ready' || (!synced && openCount === 0 && byNote.length === 0);

  const section = (title: string, items: Item[], tone?: string) =>
    items.length > 0 && (
      <section className="home-section" aria-label={title}>
        <div className="home-section-head">
          <h2 className={tone ? `tasks-head ${tone}` : 'tasks-head'}>
            {title} <span className="tasks-count">{items.length}</span>
          </h2>
        </div>
        <ul className="task-list">
          {items.map((item) => (
            <TaskRow key={item.key} item={item} showNote today={today} onToggle={toggle} onDue={reschedule} />
          ))}
        </ul>
      </section>
    );

  return (
    <section className="note-pane home tasks" aria-label="Tasks">
      <header className="pane-header home-header">
        {isPhone && (
          // Back to the page Tasks was opened from, its step going too, as the phone's own Back does:
          // a new step for Home would bring Tasks back on the next Back.
          <IconButton label="Back" onClick={goBack}>
            <ArrowLeft size={19} />
          </IconButton>
        )}
        <span className="spacer" />
        <Segmented
          label="Show"
          value={mode}
          onChange={setMode}
          size="sm"
          options={[
            { value: 'open', label: 'Open' },
            { value: 'all', label: 'All' },
          ]}
        />
      </header>

      <div className="home-scroll">
        <div className="home-inner">
          <div className="home-hero">
            <h1 className="home-greeting">Tasks</h1>
            {!loading && (
              <p className="home-summary">
                {openCount === 0
                  ? 'No open tasks.'
                  : `${openCount} open ${openCount === 1 ? 'task' : 'tasks'}${overdueCount ? `, ${overdueCount} overdue` : ''}.`}
                {/* How to give a task a date, until one has. */}
                {openCount > 0 && dated.length === 0 && ' Give a task a due date by adding “due:2026-11-20” after it, or type /due.'}
              </p>
            )}
          </div>

          {!loading && (
            <form
              className="tasks-add"
              onSubmit={(e) => {
                e.preventDefault();
                void add();
              }}
            >
              <input
                className="input"
                name="new-task"
                value={adding}
                onChange={(e) => setAdding(e.target.value)}
                placeholder="Add a task to today’s journal"
                aria-label="Add a task"
                autoComplete="off"
                enterKeyHint="done"
              />
              <button type="submit" className="btn btn-primary" disabled={!adding.trim()}>
                Add
              </button>
            </form>
          )}

          {!loading && (openCount > 0 || mode === 'all') && (
            <label className="search-field tasks-find">
              <Search size={15} aria-hidden="true" />
              <input
                type="search"
                name="task-filter"
                value={find}
                onChange={(e) => setFind(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && find) {
                    e.preventDefault();
                    setFind('');
                  }
                }}
                placeholder="Filter by words, note, folder or #tag"
                aria-label="Filter tasks"
                enterKeyHint="search"
              />
              {find && (
                <button type="button" className="clear-btn" aria-label="Clear filter" onClick={() => setFind('')}>
                  <X size={13} />
                </button>
              )}
            </label>
          )}

          {loading ? (
            <div className="tasks-loading">
              <Spinner label="Reading your notes" />
            </div>
          ) : (
            <>
              {section('Overdue', overdue, 'is-overdue')}
              {section('Today', dueToday, 'is-today')}
              {section('Upcoming', upcoming)}
              {byNote.map(({ note, items }) => (
                <section key={note.id} className="home-section" aria-label={noteTitle(note.title)}>
                  <div className="home-section-head">
                    <button type="button" className="tasks-note-head" onClick={() => openNote(note.id)}>
                      <FileText size={14} aria-hidden="true" />
                      <span>{noteTitle(note.title)}</span>
                    </button>
                    {note.folder_id && folderName.get(note.folder_id) && (
                      <span className="recent-folder tasks-folder">
                        <FolderIcon size={11} /> {folderName.get(note.folder_id)}
                      </span>
                    )}
                  </div>
                  <ul className="task-list">
                    {items.map((item) => (
                      <TaskRow key={item.key} item={item} showNote={false} today={today} onToggle={toggle} onDue={reschedule} />
                    ))}
                  </ul>
                </section>
              ))}
              {words.length > 0 && dated.length === 0 && byNote.length === 0 && (
                <div className="home-empty tasks-empty">
                  <Search size={20} aria-hidden="true" />
                  <p>No tasks match “{find.trim()}”.</p>
                </div>
              )}
              {words.length > 0 && hidden > 0 && (dated.length > 0 || byNote.length > 0) && (
                <p className="tasks-unread">
                  {hidden} more {hidden === 1 ? 'task doesn’t' : 'tasks don’t'} match the filter.{' '}
                  <button type="button" className="link-btn" onClick={() => setFind('')}>
                    Show all
                  </button>
                </p>
              )}
              {!words.length && openCount === 0 && dated.length === 0 && byNote.length === 0 && (
                <div className="home-empty tasks-empty">
                  <CircleCheck size={20} aria-hidden="true" />
                  <p>
                    {mode === 'open' ? 'Nothing left to do.' : 'No tasks yet.'} Start a line with “- [ ]” in any note, or type “/task”, and it
                    shows up here.
                  </p>
                </div>
              )}
              {unread > 0 && (
                <p className="tasks-unread">
                  <ListTodo size={14} aria-hidden="true" /> {unread} {unread === 1 ? 'note with tasks couldn’t' : 'notes with tasks couldn’t'} be read right
                  now. They appear once Lumen can reach them.
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
});
