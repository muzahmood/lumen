import { memo, startTransition, useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react';
import {
  Check,
  CheckSquare,
  Copy,
  CornerLeftUp,
  ExternalLink,
  FileDown,
  FileText,
  Folder as FolderIcon,
  FolderInput,
  Hash,
  Link as LinkIcon,
  ArrowDownWideNarrow,
  Menu as MenuIcon,
  MoreHorizontal,
  PanelLeftOpen,
  PenTool,
  Pin,
  PinOff,
  Plus,
  Printer,
  RotateCcw,
  Search,
  SearchX,
  SquarePen,
  Trash2,
  Workflow,
  X,
} from 'lucide-react';
import { warmNote } from '../lib/library';
import { searchNotes } from '../lib/search';
import { hasTag } from '../lib/titles';
import { useSettings } from '../lib/settings';
import {
  copyNoteLink,
  deleteNoteForever,
  deleteNotesForever,
  duplicateNote,
  emptyTrash,
  folderDescendants,
  folderPath,
  moveNotes,
  newNote,
  openNote,
  prefetchNote,
  restoreNote,
  restoreNotes,
  setFilter,
  setListQuery,
  toastError,
  trashNote,
  trashNotes,
  updateNoteMeta,
  updateNotesMeta,
  useApp,
} from '../lib/store';
import type { Folder, NoteMeta, SearchHit, SortKey } from '../lib/types';
import { dateGrouper, modKey, noteTitle, previewOf, shortTime, snippetToHtml, titleCollator } from '../lib/utils';
import { NOTE_DRAG, tagMenuItems } from './Sidebar';
import { AssetImg } from './AssetImg';
import { folderChildren, folderOptions, moveToItems, moveToMenu } from './folderMenus';
import { EmptyState, IconButton, MenuButton, MenuPopover, modalOpen, Skeleton, Spinner, usePressMenu, type MenuItem } from './ui';

const hasMouse = () => typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover)').matches;

/**
 * What can be done with a note, the same wherever it's offered: its menu in a list or on Home, the open
 * note's ⋯ and Ctrl K. `extras`, the view's own, go just before Move to trash. `inNote`: the open
 * note's own ⋯, whose header already has Pin and whose folder chip moves it.
 */
export function noteMenuItems(note: NoteMeta, folders: Folder[], extras: MenuItem[] = [], inNote = false): MenuItem[] {
  if (note.deleted_at) {
    return [
      { label: 'Restore', icon: <RotateCcw size={15} />, onSelect: () => void restoreNote(note.id) },
      { label: 'Delete forever', icon: <Trash2 size={15} />, danger: true, onSelect: () => void deleteNoteForever(note.id) },
    ];
  }
  return [
    ...(inNote
      ? []
      : [
          {
            label: note.pinned ? 'Unpin' : 'Pin to top',
            icon: note.pinned ? <PinOff size={15} /> : <Pin size={15} />,
            onSelect: () => void updateNoteMeta(note.id, { pinned: !note.pinned }),
          },
          moveToMenu(folders, note.folder_id, (id) => void moveNotes([note.id], id)),
        ]),
    { label: 'Duplicate', icon: <Copy size={15} />, onSelect: () => void duplicateNote(note.id) },
    { separator: true },
    // With a mouse, this menu is there instead of the browser's own for a link, which offers it.
    ...(hasMouse()
      ? [{ label: 'Open in new tab', icon: <ExternalLink size={15} />, onSelect: () => void window.open(`/note/${note.id}`, '_blank', 'noopener') } as MenuItem]
      : []),
    { label: 'Copy link', icon: <LinkIcon size={15} />, onSelect: () => copyNoteLink(note.id) },
    { separator: true },
    ...extras,
    { label: 'Move to trash', icon: <Trash2 size={15} />, danger: true, onSelect: () => void trashNote(note.id) },
  ];
}

/** For the open note's ⋯ and Ctrl K. The export code (with the zip code) loads when one is chosen. */
export function exportItems(noteId: string): MenuItem[] {
  const run = (format: 'pdf' | 'md') => void import('../lib/exportNote').then((m) => m.exportNote(noteId, format), toastError);
  return [
    { label: 'Export as PDF', icon: <Printer size={15} />, onSelect: () => run('pdf') },
    { label: 'Export as Markdown', icon: <FileDown size={15} />, onSelect: () => run('md') },
  ];
}

/** A note's menu, from a right-click or long press on its link (an `a` with its `data-id`) inside what `press` is on. */
export function useNotePress() {
  const [menu, setMenu] = useState<{ x: number; y: number; note: NoteMeta } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const press = usePressMenu((target, at) => {
    const id = target.closest<HTMLElement>('a[data-id]')?.dataset.id;
    const note = id ? useApp.getState().notes[id] : undefined;
    if (!note) return false;
    setMenu({ ...at, note });
    return true;
  });
  return { menu, closeMenu, press };
}

const SORT_LABEL: Record<SortKey, string> = {
  updated: 'Last edited',
  title: 'Title',
};

/** CJK goes under #, as a section per character would be a list of sections. */
export function titleSection(title: string): string {
  const first = noteTitle(title).trim().normalize('NFD').charAt(0);
  if (/\d/.test(first)) return '0–9';
  if (!/\p{L}/u.test(first) || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(first)) return '#';
  return first.toLocaleUpperCase();
}

/* ---------------------------------------------------------------- row --- */

function TaskRing({ done, total }: { done: number; total: number }) {
  const r = 5.5;
  const c = 2 * Math.PI * r;
  const pct = total ? done / total : 0;
  return (
    <span className={`row-badge${done === total ? ' is-complete' : ''}`} data-tip={`${done} of ${total} tasks done`}>
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
        <circle cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
        <circle
          cx="7"
          cy="7"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeDasharray={`${c * pct} ${c}`}
          strokeLinecap="round"
          transform="rotate(-90 7 7)"
        />
      </svg>
      {done}/{total}
    </span>
  );
}

interface RowProps {
  note: NoteMeta;
  active: boolean;
  folderName?: string;
  showPreview: boolean;
  timeOf: 'updated' | 'deleted';
  selected: boolean;
  selecting: boolean;
  /** True if the click picked the note rather than opening it. */
  onPick: (e: MouseEvent, id: string) => boolean;
  onDrag: (e: DragEvent, id: string) => void;
  /** Only so the memoised row redraws its time when the day moves on. */
  day: string;
  /** Shown in place of the preview. */
  snippet?: string;
  /** The search that found it, to open it at the match. */
  find?: string;
}

function startNoteDrag(e: DragEvent, ids: string[]) {
  e.dataTransfer.setData(NOTE_DRAG, ids.join(','));
  e.dataTransfer.setData('text/uri-list', ids.map((id) => `${location.origin}/note/${id}`).join('\r\n'));
  e.dataTransfer.effectAllowed = 'move';
}

/** Warms a row about to be opened; a touch may be a scroll, so it only reads the device copy, never fetches. */
let pointedAt: ReturnType<typeof setTimeout> | undefined;
const warmSoon = (id: string) => {
  clearTimeout(pointedAt);
  pointedAt = setTimeout(() => warmNote(id, prefetchNote), 90);
};
const warmNow = (id: string, mouse: boolean) => {
  clearTimeout(pointedAt);
  warmNote(id, mouse ? prefetchNote : undefined);
};
const stopWarming = () => clearTimeout(pointedAt);

// Its menu belongs to the list (`press` in NoteList finds the row by data-id).
const NoteRow = memo(function NoteRow({ note: n, active, folderName, showPreview, timeOf, selected, selecting, onPick, onDrag, snippet, find }: RowProps) {
  const ts = timeOf === 'deleted' ? n.deleted_at ?? n.updated_at : n.updated_at;
  const thumb = showPreview ? n.info?.th : undefined;
  const preview = showPreview && snippet === undefined ? previewOf(n.title, n.excerpt) : '';
  return (
    <a
      href={`/note/${n.id}`}
      data-id={n.id}
      className={`row${active ? ' is-active' : ''}${selected ? ' is-selected' : ''}${selecting ? ' is-selecting' : ''}`}
      aria-current={active ? 'page' : undefined}
      onPointerEnter={(e) => e.pointerType === 'mouse' && !active && warmSoon(n.id)}
      onPointerLeave={stopWarming}
      onPointerDown={(e) => !active && warmNow(n.id, e.pointerType === 'mouse')}
      onClick={(e) => {
        if (onPick(e, n.id)) {
          e.preventDefault();
          return;
        }
        e.preventDefault();
        openNote(n.id, { find });
      }}
      draggable={!n.deleted_at}
      onDragStart={(e) => onDrag(e, n.id)}
    >
      {selecting && (
        <span className="row-check" aria-hidden="true">
          {selected && <Check size={12} strokeWidth={3} />}
        </span>
      )}
      <span className="row-body">
        <span className="row-top">
          <span className={`row-title${n.title.trim() ? '' : ' is-untitled'}`}>{noteTitle(n.title)}</span>
          {/* A link can't be "selected" for screen readers (aria-selected): its name says so instead. */}
          {selecting && <span className="sr-only">{selected ? ', chosen' : ', not chosen'}</span>}
          {n.pinned && timeOf !== 'deleted' && <Pin size={12} className="row-pin" aria-label="Pinned" />}
          <time className="row-time" dateTime={new Date(ts).toISOString()}>
            {shortTime(ts)}
          </time>
        </span>
        {snippet !== undefined ? (
          snippet && <span className="row-excerpt" dangerouslySetInnerHTML={{ __html: snippetToHtml(snippet) }} />
        ) : (
          showPreview && <span className={`row-excerpt${preview ? '' : ' is-empty'}`}>{preview || 'No additional text'}</span>
        )}
        {(folderName || n.tags.length > 0 || n.info?.t || n.info?.d || n.info?.dr) && (
          <span className="row-meta">
            {folderName && (
              <span className="row-chip">
                <FolderIcon size={11} aria-hidden="true" />
                <span className="row-chip-name">{folderName}</span>
              </span>
            )}
            {n.info?.t && <TaskRing done={n.info.t[0]} total={n.info.t[1]} />}
            {n.info?.d ? (
              <span className="row-badge" data-tip={`${n.info.d} diagram${n.info.d > 1 ? 's' : ''}`}>
                <Workflow size={12} />
              </span>
            ) : null}
            {n.info?.dr ? (
              <span className="row-badge" data-tip={`${n.info.dr} drawing${n.info.dr > 1 ? 's' : ''}`}>
                <PenTool size={12} />
              </span>
            ) : null}
            {n.tags.slice(0, 2).map((t) => (
              <span key={t} className="row-tag">
                #{t}
              </span>
            ))}
            {n.tags.length > 2 && <span className="row-tag">+{n.tags.length - 2}</span>}
          </span>
        )}
      </span>
      {thumb && (
        <span className={`row-thumb${thumb.startsWith('/api/drawings/') ? ' is-drawing' : ''}`}>
          <AssetImg src={thumb} alt="" loading="lazy" decoding="async" />
        </span>
      )}
    </a>
  );
});

/** So thousands of notes don't build (and redraw on every save) rows nobody scrolled to. */
const LIST_PAGE = 200;
/** More than any screen holds; the rest of the first page follows straight after. */
const FIRST_ROWS = 40;
/** The most a search lists. */
const MAX_HITS = 500;

export function ListSkeleton() {
  return (
    <div className="list-skeleton" aria-hidden="true">
      {Array.from({ length: 7 }, (_, i) => (
        <div key={i} className="row-skel">
          <Skeleton width={`${55 + ((i * 17) % 35)}%`} height={13} />
          <Skeleton width="92%" height={10} />
          <Skeleton width={`${40 + ((i * 23) % 40)}%`} height={10} />
        </div>
      ))}
    </div>
  );
}

/* --------------------------------------------------------------- list --- */

// No props, so memo keeps app redraws around it from redrawing the list.
export const NoteList = memo(function NoteList() {
  const status = useApp((s) => s.status);
  const ready = status === 'ready';
  const filter = useApp((s) => s.filter);
  const notes = useApp((s) => s.notes);
  const folders = useApp((s) => s.folders);
  const activeId = useApp((s) => s.noteId);
  const day = useApp((s) => s.day);
  const sort = useSettings((s) => s.sort);
  const listPreviews = useSettings((s) => s.listPreviews);
  const sidebarCollapsed = useSettings((s) => s.sidebarCollapsed);
  const updateSettings = useSettings((s) => s.update);

  // In the store, so it's in the address and Back brings it back.
  const query = useApp((s) => s.listQuery);
  const setQuery = setListQuery;
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const { menu, closeMenu, press } = useNotePress();

  const folderName = useMemo(() => new Map(folders.map((f) => [f.id, f.name])), [folders]);

  // Parent and subfolders, to move on without the sidebar (a drawer on phones and tablets).
  const folder = filter.kind === 'folder' ? folders.find((f) => f.id === filter.id) : undefined;
  const nearby = useMemo(() => {
    if (!folder) return null;
    const up = folder.parent_id ? folders.find((f) => f.id === folder.parent_id) : undefined;
    const inside = folderChildren(folders).get(folder.id) ?? [];
    return up || inside.length ? { up, inside } : null;
  }, [folder, folders]);

  /** The pressed button may vanish as the list changes, so focus is kept in the row. */
  const goToFolder = (id: string) => {
    setFilter({ kind: 'folder', id });
    requestAnimationFrame(() => {
      const at = document.activeElement;
      if (!at || at === document.body) scrollRef.current?.parentElement?.querySelector<HTMLElement>('.list-folders button')?.focus();
    });
  };

  const heading = useMemo(() => {
    switch (filter.kind) {
      case 'all':
        return 'All notes';
      case 'pinned':
        return 'Pinned';
      case 'trash':
        return 'Trash';
      case 'tag':
        return `#${filter.tag}`;
      case 'folder':
        return folderPath(folders, filter.id).at(-1)?.name ?? 'Folder';
    }
  }, [filter, folders]);

  const list = useMemo(() => {
    const all = Object.values(notes);
    let out: NoteMeta[];
    switch (filter.kind) {
      case 'trash':
        out = all.filter((n) => n.deleted_at);
        break;
      case 'pinned':
        out = all.filter((n) => !n.deleted_at && n.pinned);
        break;
      case 'folder': {
        // Subfolders' notes too.
        const ids = folderDescendants(folders, filter.id);
        out = all.filter((n) => !n.deleted_at && n.folder_id !== null && ids.has(n.folder_id));
        break;
      }
      case 'tag':
        out = all.filter((n) => !n.deleted_at && hasTag(n, filter.tag));
        break;
      default:
        out = all.filter((n) => !n.deleted_at);
    }
    if (filter.kind === 'trash') return out.sort((a, b) => (b.deleted_at ?? 0) - (a.deleted_at ?? 0));
    const cmp =
      sort === 'title'
        ? (a: NoteMeta, b: NoteMeta) => titleCollator.compare(noteTitle(a.title), noteTitle(b.title))
        : (a: NoteMeta, b: NoteMeta) => b.updated_at - a.updated_at;
    return out.sort(cmp);
  }, [notes, filter, sort, folders]);

  // Keyed by label, so a new section appearing above ("Today") leaves the other rows (and focus) alone.
  const groups = useMemo(() => {
    const out: Array<{ key: string; label: string; items: NoteMeta[] }> = [];
    const seen = new Map<string, number>();
    const push = (label: string, n: NoteMeta) => {
      const last = out[out.length - 1];
      if (last && last.label === label) {
        last.items.push(n);
        return;
      }
      // A repeated label (not expected) still gets a unique key.
      const times = (seen.get(label) ?? 0) + 1;
      seen.set(label, times);
      out.push({ key: times > 1 ? `${label}\u0000${times}` : label, label, items: [n] });
    };
    const showPinned = filter.kind !== 'pinned' && filter.kind !== 'trash';
    if (showPinned) for (const n of list) if (n.pinned) push('Pinned', n);
    const groupOf = dateGrouper();
    for (const n of list) {
      if (showPinned && n.pinned) continue;
      if (filter.kind === 'trash') push('Deleted', n);
      else if (sort === 'title') push(titleSection(n.title), n);
      else push(groupOf(n.updated_at), n);
    }
    return out;
    // `day`: yesterday's "Today" is now "Yesterday".
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list, filter.kind, sort, day]);

  const inTrash = filter.kind === 'trash';
  const searched = useRef('');
  useEffect(() => {
    const q = query.trim();
    const again = searched.current === q;
    searched.current = q;
    if (q.length < 2) {
      setHits(null);
      setSearching(false);
      return;
    }
    // No spinner when the same search runs again because notes changed.
    if (!again) setSearching(true);
    const ctrl = new AbortController();
    // An abandoned search (aborting makes it fail) must report nothing.
    const given = () => ctrl.signal.aborted;
    const t = setTimeout(() => {
      searchNotes(q, { signal: ctrl.signal, limit: MAX_HITS, trash: inTrash })
        .then((found) => {
          if (!given()) setHits(found);
        })
        .catch(() => {
          if (!given()) setHits([]);
        })
        .finally(() => {
          if (!given()) setSearching(false);
        });
    }, 200);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
    // `ready`: a search typed while notes were loading found nothing, and would go on saying so.
  }, [query, inTrash, ready]);

  // Drop notes trashed, restored or deleted since the search ran.
  const shownHits = useMemo(() => hits?.filter((h) => notes[h.id] && !!notes[h.id].deleted_at === inTrash) ?? null, [hits, notes, inTrash]);
  const hitCount = shownHits && `${shownHits.length}${hits!.length >= MAX_HITS ? '+' : ''}`;

  // In a folder's own view, only subfolder notes name their folder.
  const rowFolder = (folderId: string | null) =>
    folderId && !(filter.kind === 'folder' && folderId === filter.id) ? folderName.get(folderId) : undefined;
  const timeOf = filter.kind === 'trash' ? 'deleted' : 'updated';

  const filterKey = JSON.stringify(filter);

  // Drawn a page at a time; the open note is always among those drawn.
  const [shown, setShown] = useState(FIRST_ROWS);
  useEffect(() => setShown(FIRST_ROWS), [filterKey, sort, query]);
  const listed = useMemo(() => groups.reduce((n, g) => n + g.items.length, 0), [groups]);
  const total = shownHits ? shownHits.length : listed;
  const activeAt = useMemo(() => {
    if (!activeId) return -1;
    let at = 0;
    for (const g of groups) {
      const i = g.items.findIndex((n) => n.id === activeId);
      if (i >= 0) return at + i;
      at += g.items.length;
    }
    return -1;
  }, [groups, activeId]);
  const limit = shownHits ? shown : Math.max(shown, activeAt + 1);
  const drawnGroups = useMemo(() => {
    if (total <= limit) return groups;
    const out: typeof groups = [];
    let left = limit;
    for (const g of groups) {
      if (left <= 0) break;
      out.push(g.items.length <= left ? g : { ...g, items: g.items.slice(0, left) });
      left -= g.items.length;
    }
    return out;
  }, [groups, limit, total]);
  const moreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const more = moreRef.current;
    const root = scrollRef.current;
    if (!more || !root || typeof IntersectionObserver !== 'function') return;
    const watch = new IntersectionObserver((seen) => {
      // A transition, so a tap or key meanwhile isn't kept waiting.
      if (seen.some((s) => s.isIntersecting)) startTransition(() => setShown((n) => Math.max(n, limit) + LIST_PAGE));
    }, { root, rootMargin: '0px 0px 800px 0px' });
    watch.observe(more);
    return () => watch.disconnect();
    // `shownHits`: search results take the row's place, and a new one comes back after them.
  }, [limit, total, shownHits === null]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const moveFocus = (e: KeyboardEvent, from: Element | null) => {
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (!keys.includes(e.key) || e.altKey || e.metaKey || e.ctrlKey) return;
    const rows = Array.from(scrollRef.current?.querySelectorAll<HTMLAnchorElement>('a.row') ?? []);
    if (!rows.length) return;
    const i = rows.indexOf(from as HTMLAnchorElement);
    if (i < 0 && e.key !== 'ArrowDown') return;
    // Past the drawn rows: draw more first, then move.
    const beyond = (e.key === 'End' || (e.key === 'ArrowDown' && i === rows.length - 1)) && limit < total;
    if (beyond) {
      e.preventDefault();
      setShown(e.key === 'End' ? total : limit + LIST_PAGE);
      requestAnimationFrame(() => {
        const all = Array.from(scrollRef.current?.querySelectorAll<HTMLAnchorElement>('a.row') ?? []);
        const target = e.key === 'End' ? all[all.length - 1] : all[i + 1];
        target?.focus();
        target?.scrollIntoView({ block: 'nearest' });
      });
      return;
    }
    const next =
      e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : e.key === 'ArrowDown' ? Math.min(rows.length - 1, i + 1) : i - 1;
    e.preventDefault();
    if (next < 0) {
      searchRef.current?.focus();
      return;
    }
    rows[next].focus();
    rows[next].scrollIntoView({ block: 'nearest' });
  };

  /* ---------------------------------------------- choosing several --- */

  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [selecting, setSelecting] = useState(false);
  const anchorRef = useRef<string | null>(null);
  const visibleIds = useMemo(() => (shownHits ? shownHits.map((h) => h.id) : groups.flatMap((g) => g.items.map((n) => n.id))), [shownHits, groups]);
  // Only notes still in this list, so "Delete forever" can never reach one restored from the trash meanwhile.
  const picked = useMemo(() => {
    if (!selected.size) return [];
    const shown = new Set(visibleIds);
    return [...selected].filter((id) => notes[id] && shown.has(id));
  }, [selected, notes, visibleIds]);
  const selectMode = selecting || picked.length > 0;
  const live = useRef({ selectMode, visibleIds, selected });
  live.current = { selectMode, visibleIds, selected };

  const clearSelection = useCallback(() => {
    setSelected(new Set());
    setSelecting(false);
    anchorRef.current = null;
  }, []);
  useEffect(clearSelection, [filterKey, query, clearSelection]);

  const onPick = useCallback((e: MouseEvent, id: string): boolean => {
    if (!(e.ctrlKey || e.metaKey || e.shiftKey || live.current.selectMode)) return false;
    const anchor = anchorRef.current;
    setSelected((prev) => {
      const next = new Set(prev);
      const ids = live.current.visibleIds;
      if (e.shiftKey && anchor) {
        const a = ids.indexOf(anchor);
        const b = ids.indexOf(id);
        if (a >= 0 && b >= 0) {
          for (let i = Math.min(a, b); i <= Math.max(a, b); i++) next.add(ids[i]);
          return next;
        }
      }
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    anchorRef.current = id;
    return true;
  }, []);

  const onDrag = useCallback((e: DragEvent, id: string) => {
    const sel = live.current.selected;
    startNoteDrag(e, sel.has(id) && sel.size > 1 ? [...sel] : [id]);
  }, []);

  useEffect(() => {
    if (!selectMode) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      const s = useApp.getState();
      if (e.key === 'Escape' && !e.defaultPrevented && !s.settingsOpen && !modalOpen()) {
        e.preventDefault();
        clearSelection();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectMode, clearSelection]);

  const chosen = picked.map((id) => notes[id]);
  const chosenLive = chosen.filter((n) => !n.deleted_at);
  const allPinned = chosenLive.length > 0 && chosenLive.every((n) => n.pinned);
  const count = (n: number) => `${n} ${n === 1 ? 'note' : 'notes'}`;

  const moveChosen = async (folderId: string | null) => {
    await moveNotes(chosenLive.map((n) => n.id), folderId);
    clearSelection();
  };

  const pinChosen = async () => {
    await updateNotesMeta(chosenLive.filter((n) => n.pinned === allPinned).map((n) => ({ id: n.id, patch: { pinned: !allPinned } })));
  };

  const commonFolder = chosenLive.length && chosenLive.every((n) => n.folder_id === chosenLive[0].folder_id) ? chosenLive[0].folder_id : '\u0000mixed';
  const bulkMoveItems = (): MenuItem[] => [{ heading: 'Move to' }, ...moveToItems(folders, commonFolder, (id) => void moveChosen(id))];

  const bulkMenuItems = (): MenuItem[] =>
    inTrash
      ? [
          { heading: count(picked.length) },
          { label: 'Restore', icon: <RotateCcw size={15} />, onSelect: () => void restoreNotes(picked).then(clearSelection) },
          {
            label: 'Delete forever',
            icon: <Trash2 size={15} />,
            danger: true,
            onSelect: () => void deleteNotesForever(picked).then((done) => done && clearSelection()),
          },
        ]
      : [
          { heading: count(chosenLive.length) },
          { label: allPinned ? 'Unpin' : 'Pin to top', icon: allPinned ? <PinOff size={15} /> : <Pin size={15} />, onSelect: () => void pinChosen() },
          moveToMenu(folders, commonFolder, (id) => void moveChosen(id)),
          { separator: true },
          { label: 'Move to trash', icon: <Trash2 size={15} />, danger: true, onSelect: () => void trashNotes(chosenLive.map((n) => n.id)).then(clearSelection) },
        ];

  const viewItems = (): MenuItem[] => [
    { heading: 'Sort by' },
    ...(['updated', 'title'] as SortKey[]).map((k) => ({
      label: SORT_LABEL[k],
      checked: sort === k,
      onSelect: () => updateSettings({ sort: k }),
    })),
    { separator: true },
    { label: 'Show previews', checked: listPreviews, onSelect: () => updateSettings({ listPreviews: !listPreviews }) },
    { separator: true },
    { label: 'Select notes', icon: <CheckSquare size={15} />, keys: `${modKey()} click`, onSelect: () => setSelecting(true) },
  ];

  const more = total > limit && (
    <div className="list-more" ref={moreRef}>
      <button type="button" className="btn btn-sm" onClick={() => setShown(limit + LIST_PAGE)}>
        Show more ({(total - limit).toLocaleString()} more {total - limit === 1 ? 'note' : 'notes'})
      </button>
    </div>
  );
  const searchLabel = inTrash ? 'Search trash' : 'Search all notes';

  return (
    <section className="list-pane" aria-label={heading}>
      <header className="pane-header list-header">
        <IconButton label="Open menu" className="drawer-toggle" onClick={() => useApp.setState({ drawerOpen: true })}>
          <MenuIcon size={18} />
        </IconButton>
        {sidebarCollapsed && (
          <IconButton
            label="Show sidebar"
            shortcut={`${modKey()} \\`}
            className="sidebar-open-btn"
            onClick={() => updateSettings({ sidebarCollapsed: false })}
          >
            <PanelLeftOpen size={17} />
          </IconButton>
        )}
        <div className="list-title">
          {filter.kind === 'tag' && <Hash size={16} className="list-title-icon" />}
          <h1>{filter.kind === 'tag' ? filter.tag : heading}</h1>
          <span className="list-count">{list.length}</span>
        </div>
        {filter.kind === 'trash' ? (
          list.length > 0 && (
            <>
              <IconButton label="Select notes" onClick={() => setSelecting(true)}>
                <CheckSquare size={17} />
              </IconButton>
              <button type="button" className="btn btn-sm btn-danger-ghost" onClick={() => void emptyTrash()}>
                Empty trash
              </button>
            </>
          )
        ) : (
          <>
            {filter.kind === 'folder' && folder && <MenuButton label="Folder options" icon={<MoreHorizontal size={17} />} items={() => folderOptions(folder)} />}
            {filter.kind === 'tag' && <MenuButton label="Tag options" icon={<MoreHorizontal size={17} />} items={() => tagMenuItems(filter.tag)} />}
            <MenuButton label="View options" icon={<ArrowDownWideNarrow size={17} />} items={viewItems} />
            <IconButton label="New note" shortcut="Alt N" className="list-new" onClick={() => void newNote()}>
              <SquarePen size={17} />
            </IconButton>
          </>
        )}
      </header>

      {selectMode ? (
        <div className="bulk-bar" role="toolbar" aria-label="Chosen notes">
          <IconButton label="Done choosing (Esc)" size="sm" onClick={clearSelection}>
            <X size={16} />
          </IconButton>
          <span className="bulk-count" aria-live="polite">
            {picked.length ? `${picked.length} selected` : 'Choose notes'}
          </span>
          {picked.length < visibleIds.length && (
            <button type="button" className="link-btn" onClick={() => setSelected(new Set(visibleIds))}>
              All
            </button>
          )}
          <span className="spacer" />
          {inTrash ? (
            <>
              <IconButton label="Restore" disabled={!picked.length} onClick={() => void restoreNotes(picked).then(clearSelection)}>
                <RotateCcw size={16} />
              </IconButton>
              <IconButton
                label="Delete forever"
                disabled={!picked.length}
                onClick={() => void deleteNotesForever(picked).then((done) => done && clearSelection())}
              >
                <Trash2 size={16} />
              </IconButton>
            </>
          ) : (
            <>
              <MenuButton label="Move to folder" icon={<FolderInput size={16} />} items={bulkMoveItems} disabled={!chosenLive.length} />
              <IconButton label={allPinned ? 'Unpin' : 'Pin to top'} active={allPinned} disabled={!chosenLive.length} onClick={() => void pinChosen()}>
                <Pin size={16} fill={allPinned ? 'currentColor' : 'none'} />
              </IconButton>
              <IconButton
                label="Move to trash"
                disabled={!chosenLive.length}
                onClick={() => void trashNotes(chosenLive.map((n) => n.id)).then(clearSelection)}
              >
                <Trash2 size={16} />
              </IconButton>
            </>
          )}
        </div>
      ) : (
      <div className="list-search">
        <label className="search-field">
          <Search size={15} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            name="note-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('');
              else if (e.key === 'ArrowDown') moveFocus(e, null);
            }}
            placeholder={searchLabel}
            aria-label={searchLabel}
            enterKeyHint="search"
          />
          {searching ? (
            <Spinner label="Searching" size={14} />
          ) : (
            query && (
              <button type="button" className="clear-btn" aria-label="Clear search" onClick={() => setQuery('')}>
                <X size={13} />
              </button>
            )
          )}
        </label>
      </div>
      )}

      {nearby && !selectMode && !query.trim() && (
        <nav className="list-folders" aria-label="Folders nearby">
          {nearby.up && (
            <button type="button" className="chip-btn" onClick={() => goToFolder(nearby.up!.id)}>
              <CornerLeftUp size={13} aria-hidden="true" />
              <span className="sr-only">Up to </span>
              <span className="chip-name">{nearby.up.name}</span>
            </button>
          )}
          {nearby.inside.map((f) => (
            <button key={f.id} type="button" className="chip-btn" onClick={() => goToFolder(f.id)}>
              <FolderIcon size={13} aria-hidden="true" />
              <span className="chip-name">{f.name}</span>
            </button>
          ))}
        </nav>
      )}

      <div
        className="list-scroll"
        ref={scrollRef}
        {...press}
        onKeyDown={(e) => {
          press.onKeyDown(e);
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && !e.shiftKey && !e.altKey) {
            e.preventDefault();
            setSelected(new Set(visibleIds));
            return;
          }
          if (e.key === 'Delete' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && !inTrash) {
            const at = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('a.row[data-id]');
            if (!at) return;
            e.preventDefault();
            // Held down, it mustn't trash each next note as focus moves on.
            if (e.repeat) return;
            if (chosenLive.length) {
              void trashNotes(chosenLive.map((n) => n.id)).then(clearSelection);
              return;
            }
            // Keep focus in the list.
            const rows = Array.from(scrollRef.current?.querySelectorAll<HTMLAnchorElement>('a.row') ?? []);
            const i = rows.indexOf(at as HTMLAnchorElement);
            const next = rows[i + 1] ?? rows[i - 1];
            next?.focus();
            void trashNote(at.dataset.id!);
            return;
          }
          moveFocus(e, document.activeElement);
        }}
      >
        {status === 'loading' ? (
          <ListSkeleton />
        ) : shownHits ? (
          <>
            <div className="group-label">
              {shownHits.length ? `${hitCount} ${shownHits.length === 1 ? 'result' : 'results'}` : 'Search results'}
            </div>
            {shownHits.length === 0 && (
              <EmptyState icon={<SearchX size={20} />} title={`Nothing matches “${query.trim()}”`}>
                Words match the start of words{inTrash ? ' in the titles, tags and previews of notes in the trash' : ', across every note'}. Narrow it down with <code>tag:</code>,{' '}
                <code>in:</code>, <code>is:pinned</code>, <code>has:task</code>, <code>"exact words"</code>, or <code>-word</code> to leave
                one out.
              </EmptyState>
            )}
            {shownHits.slice(0, limit).map((h) => (
              // Search results are rows like any other (menu, dragging, tags, tasks), and follow what's
              // done to them there: trashed or deleted notes drop out, a moved note shows its new folder.
              <NoteRow
                key={h.id}
                note={notes[h.id]}
                active={h.id === activeId}
                folderName={notes[h.id].folder_id ? folderName.get(notes[h.id].folder_id!) : undefined}
                showPreview
                timeOf={inTrash ? 'deleted' : 'updated'}
                selected={selected.has(h.id)}
                selecting={selectMode}
                onPick={onPick}
                onDrag={onDrag}
                day={day}
                snippet={previewOf(notes[h.id].title, h.snippet) || previewOf(notes[h.id].title, notes[h.id].excerpt)}
                find={query}
              />
            ))}
            {more}
          </>
        ) : list.length === 0 ? (
          <EmptyList kind={filter.kind} />
        ) : (
          <>
            {drawnGroups.map((g) => (
              <div key={g.key} className="group" role="group" aria-label={g.label || 'Notes'}>
                {g.label && <div className="group-label">{g.label}</div>}
                {g.items.map((n) => (
                  <NoteRow
                    key={n.id}
                    note={n}
                    active={n.id === activeId}
                    folderName={rowFolder(n.folder_id)}
                    showPreview={listPreviews}
                    timeOf={timeOf}
                    selected={selected.has(n.id)}
                    selecting={selectMode}
                    onPick={onPick}
                    onDrag={onDrag}
                    day={day}
                  />
                ))}
              </div>
            ))}
            {more}
          </>
        )}
      </div>
      {menu && (
        <MenuPopover
          anchor={menu}
          // A right-click on one of several chosen notes acts on them all.
          items={selected.has(menu.note.id) && picked.length > 1 ? bulkMenuItems() : noteMenuItems(menu.note, folders)}
          onClose={closeMenu}
        />
      )}
    </section>
  );
});

function EmptyList({ kind }: { kind: string }) {
  if (kind === 'trash') {
    return (
      <EmptyState icon={<Trash2 size={20} />} title="Trash is empty">
        Deleted notes stay here for 30 days before they’re removed for good.
      </EmptyState>
    );
  }
  if (kind === 'pinned') {
    return (
      <EmptyState icon={<Pin size={20} />} title="Nothing pinned yet">
        Pin the notes you open often and they stay at the top of every list.
      </EmptyState>
    );
  }
  return (
    <EmptyState icon={<FileText size={20} />} title="No notes here yet">
      <button type="button" className="btn btn-primary btn-sm" onClick={() => void newNote()}>
        <Plus size={15} /> New note
      </button>
    </EmptyState>
  );
}
