import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { EditorView } from '@codemirror/view';
import {
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  CircleAlert,
  CloudOff,
  Eye,
  FileText,
  Folder as FolderIcon,
  History,
  Link as LinkIcon,
  Loader,
  MoreHorizontal,
  PencilLine,
  Pin,
  Search,
  Trash2,
} from 'lucide-react';
import { api, ApiError, errorMessage } from '../lib/api';
import { insertBlock } from '../lib/editorCommands';
import type { EditorHost } from '../lib/editorExtensions';
import { assetRef, decryptingAssets, openAsset } from '../lib/assets';
import { ownLinkAllowed } from '../lib/htmlSafety';
import { filledTemplate, templateNotes } from '../lib/journal';
import { deviceCopy } from '../lib/library';
import { changeNoteText, knownText, registerLiveView } from '../lib/liveEdit';
import { extractHeadings, headingSlug, type Heading } from '../lib/markdown';
import { reloadFromServer } from '../lib/recovery';
import { matchLine } from '../lib/searchQuery';
import { offerLinkUpdate } from '../lib/relink';
import {
  baseVersionOf,
  discardIfEmpty,
  edit,
  errorOf,
  flush,
  isLocalNote,
  localNote,
  onTextReplaced,
  pendingText,
  statusOf,
  track,
  unsavedPatch,
  useSaveStatus,
  type SaveStatus,
} from '../lib/saver';
import { abandonedMessage, uploadPlaceholder, withoutAbandonedUploads } from '../lib/uploading';
import { cleanTitle } from '../../shared/noteText';
import { useMediaQuery, useSettings } from '../lib/settings';
import { moveToItems } from './folderMenus';
import { exportItems, noteMenuItems } from './NoteList';
import {
  bumpDrawing,
  folderPath,
  goBack,
  keepNote,
  leftIn,
  moveNotes,
  newLinkedNote,
  noteCache,
  openDrawingEditor,
  openNote,
  preferredMode,
  restoreNote,
  setFilter,
  toast,
  toastError,
  updateNoteMeta,
  useApp,
} from '../lib/store';
import { loadExtrasWhenIdle } from '../lib/renderExtras';
import { titleIndex, titlesByRecent } from '../lib/titles';
import type { Backlink, Note, ViewMode } from '../lib/types';
import { pickFiles, uploadForNote } from '../lib/upload';
import {
  formatBytes,
  fullDate,
  isMac,
  modKey,
  noteTitle,
  readingMinutes,
  relativeTime,
  todayIso,
  wordCount,
} from '../lib/utils';
import { isTicked, tickLines } from '../lib/tasks';
import { Editor, type EditorHandle } from './Editor';
import { JournalNav } from './JournalNav';
import { Preview, type PreviewHandle } from './Preview';
import { TagEditor } from './TagEditor';
import { Toolbar } from './Toolbar';
import { IconButton, MenuButton, modalOpen, Segmented, Skeleton, type MenuItem } from './ui';

function fitTitle(el: HTMLTextAreaElement) {
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
}

/** Debounced `value`; a new `key` (another note) shows at once rather than the last note's for a moment. */
function useSettled<T>(value: T, delay: number, key: unknown): T {
  // Switching from no delay to a delay continues from what was shown, never from older text.
  const shown = useRef({ value, key });
  const [, rerender] = useState(0);
  if (!delay || shown.current.key !== key) shown.current = { value, key };
  useEffect(() => {
    if (!delay || shown.current.value === value) return;
    const t = setTimeout(() => {
      shown.current = { value, key };
      rerender((n) => n + 1);
    }, delay);
    return () => clearTimeout(t);
  }, [value, delay, key]);
  return shown.current.value;
}

function NoteSkeleton() {
  return (
    <div className="doc-row">
      <div className="doc" aria-hidden="true">
        <Skeleton width="55%" height={34} radius={8} />
        <div style={{ height: 18 }} />
        <Skeleton width="30%" height={14} />
        <div style={{ height: 34 }} />
        {[92, 100, 84, 96, 60].map((w, i) => (
          <div key={i} style={{ marginBottom: 12 }}>
            <Skeleton width={`${w}%`} height={13} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** For the app to make the first editor ahead of the first note (see Editor.tsx). */
export { warmEditor } from './Editor';

/** The line each note was left at (from 0), until the page closes: Back, or opening it again, returns there. */
const leftAt = new Map<string, number>();

export function NoteView({ noteId }: { noteId: string }) {
  const meta = useApp((s) => s.notes[noteId]);
  const folders = useApp((s) => s.folders);
  const me = useApp((s) => s.me);
  const drawingRevs = useApp((s) => s.drawingRevs);
  const anchor = useApp((s) => s.anchor);
  // Only these, so unrelated setting changes don't re-render the editor.
  const settings = useSettings(
    useShallow((s) => ({
      livePreview: s.livePreview,
      spellcheck: s.spellcheck,
      update: s.update,
    })),
  );
  const isRoomy = useMediaQuery('(min-width: 1360px)');
  const isPhone = useMediaQuery('(max-width: 759px)');
  const status = useSaveStatus(noteId);

  const [loaded, setLoaded] = useState<Note | null>(() => noteCache.get(noteId) ?? null);
  const [error, setError] = useState<{ message: string; missing: boolean } | null>(null);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [epoch, setEpoch] = useState(0);
  const [mode, setMode] = useState<ViewMode>('edit');
  const [focusTarget, setFocusTarget] = useState<'title' | 'body' | null>(null);
  const [previewHeadings, setPreviewHeadings] = useState<Heading[]>([]);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [scrolled, setScrolled] = useState(false);
  const [titleOut, setTitleOut] = useState(false);

  const contentRef = useRef(content);
  contentRef.current = content;
  const titleValueRef = useRef(title);
  titleValueRef.current = title;
  const editorRef = useRef<EditorHandle>(null);
  const findSlot = useRef<HTMLDivElement>(null);
  const previewRef = useRef<PreviewHandle>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollRaf = useRef(0);

  const trashed = !!meta?.deleted_at;
  const effectiveMode: ViewMode = trashed ? 'read' : mode;

  /* ------------------------------------------------------------ loading */

  // To offer updating links after a rename.
  const titleAtOpen = useRef<string | null>(null);

  const apply = useCallback(
    (n: Note, initial: boolean) => {
      const t = track(n);
      // Placeholders of uploads that died with their page (uploading.ts) are removed and the files named.
      if (initial && !n.deleted_at) {
        const { text, abandoned } = withoutAbandonedUploads(t.content);
        if (abandoned.length) {
          const saved = unsavedPatch(noteId)?.content === undefined;
          edit(noteId, { content: text }, n.version, saved ? { content: t.content } : undefined);
          t.content = text;
          toast(abandonedMessage(abandoned), { kind: 'error', timeout: 12_000 });
        }
      }
      titleAtOpen.current = n.title;
      setLoaded(n);
      setTitle(t.title);
      setContent(t.content);
      contentRef.current = t.content;
      setEpoch((e) => e + 1);
      if (initial) {
        const left = leftIn.get(noteId);
        const pref = left ? undefined : preferredMode.get(noteId);
        setMode(left ?? pref ?? 'edit');
        // A place in the address (#L5, as a new diagram opens at its code) gets the cursor instead (jumpToLine).
        setFocusTarget(pref === 'edit' && !useApp.getState().anchor ? (t.title ? 'body' : 'title') : null);
      }
    },
    [noteId],
  );

  // In place, keeping the cursor (and phone keyboard), not as an edit or undo step. The DOM changes first
  // so anything typed before React redraws lands on the new text.
  const showText = useCallback((t: { title: string; content: string }) => {
    if (contentRef.current.replace(/\r\n?/g, '\n') !== t.content.replace(/\r\n?/g, '\n')) {
      editorRef.current?.replaceAll(t.content);
      contentRef.current = t.content;
      setContent(t.content);
    }
    if (cleanTitle(titleValueRef.current) !== cleanTitle(t.title)) {
      titleValueRef.current = t.title;
      if (titleRef.current) titleRef.current.value = t.title;
      setTitle(t.title);
    }
  }, []);

  const refresh = useCallback(
    (n: Note) => {
      const t = track(n);
      titleAtOpen.current = n.title;
      setLoaded(n);
      showText(t);
    },
    [showText],
  );

  useEffect(() => onTextReplaced((id, t) => id === noteId && showText(t)), [noteId, showText]);

  // Maths and code colours prefetch once a note shows, not before: they'd compete with the note itself.
  const showing = !!loaded;
  useEffect(() => (showing ? loadExtrasWhenIdle() : undefined), [showing]);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setBacklinks([]);
    setScrolled(false);
    setTitleOut(false);
    const cached = noteCache.get(noteId) ?? localNote(noteId) ?? undefined;
    if (cached) apply(cached, true);
    else setLoaded(null);
    let shown: Note | undefined = cached;
    // Open on the device copy at once; the server's answer replaces it only if newer.
    const copied = cached
      ? Promise.resolve()
      : deviceCopy(noteId).then(
          (copy) => {
            if (cancelled || !copy || shown) return;
            shown = copy;
            setError(null);
            apply(copy, true);
          },
          () => undefined,
        );
    const onlyHere = cached?.version === 0 && isLocalNote(noteId);
    if (!onlyHere) {
      api
        .getNote(noteId)
        .then((n) => {
          if (cancelled) return;
          // An older (offline) copy never replaces a newer one in the cache, the list or on screen.
          if (!keepNote(n) && shown) return;
          if (!shown) {
            shown = n;
            apply(n, true);
          }
          else if (n.version > shown.version && !pendingText(noteId)) refresh(n);
        })
        .catch(async (err) => {
          await copied;
          if (!cancelled && !shown) setError({ message: errorMessage(err), missing: err instanceof ApiError && err.status === 404 });
        });
    }
    return () => {
      cancelled = true;
      void flush(noteId);
    };
  }, [noteId, apply, refresh]);

  // Leaving a new note with nothing in it forgets it (it was never sent).
  useEffect(() => {
    const id = noteId;
    return () => {
      setTimeout(() => useApp.getState().noteId !== id && discardIfEmpty(id), 600);
    };
  }, [noteId]);

  // Another device saved this note: reload it if we have nothing unsaved.
  useEffect(() => {
    if (!meta || !loaded) return;
    if (meta.version > baseVersionOf(noteId) && !pendingText(noteId) && status === 'saved') {
      api
        .getNote(noteId)
        .then((n) => {
          if (keepNote(n) && !pendingText(noteId) && statusOf(noteId) === 'saved') refresh(n);
        })
        .catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta?.version]);

  useEffect(() => {
    if (focusTarget === 'title') requestAnimationFrame(() => titleRef.current?.focus());
  }, [focusTarget, epoch]);

  useLayoutEffect(() => {
    if (titleRef.current) fitTitle(titleRef.current);
  }, [title, loaded, effectiveMode]);

  // …and again on width changes or once the title font loads, so a long title is never cut off.
  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    let width = el.clientWidth;
    const observer = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          if (el.clientWidth === width) return;
          width = el.clientWidth;
          fitTitle(el);
        })
      : null;
    observer?.observe(el);
    void document.fonts?.ready.then(() => el.isConnected && fitTitle(el));
    return () => observer?.disconnect();
  }, [loaded, effectiveMode]);

  // The server matches links by saved title, so look up again once a rename is saved, not while typing.
  const backlinksFor = useRef<string | null>(null);
  const hasLoaded = !!loaded;
  const savedTitle = status === 'saved' ? (meta?.title ?? '') : null;
  useEffect(() => {
    if (!hasLoaded || trashed || savedTitle === null || backlinksFor.current === savedTitle) return;
    let cancelled = false;
    const t = setTimeout(() => {
      api
        .backlinks(noteId)
        .then((r) => {
          if (cancelled) return;
          backlinksFor.current = savedTitle;
          setBacklinks(r.backlinks);
        })
        .catch(() => undefined);
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [noteId, hasLoaded, trashed, savedTitle]);


  /* ------------------------------------------------------------ editing */

  const onContent = useCallback(
    (value: string) => {
      contentRef.current = value;
      setContent(value);
      edit(noteId, { content: value });
    },
    [noteId],
  );

  const replaceContent = useCallback(
    (fn: (src: string) => string) => {
      const next = fn(contentRef.current);
      if (next === contentRef.current) return;
      // Into the open editor itself (it reports it back): through React, a letter typed meanwhile would undo it.
      if (editorRef.current?.view()) editorRef.current.replaceAll(next, true);
      else onContent(next);
    },
    [onContent],
  );

  // So an upload finishing after the note was left and reopened edits the current text (liveEdit.ts).
  const replaceRef = useRef(replaceContent);
  replaceRef.current = replaceContent;
  const isLoaded = loaded?.id === noteId;
  useEffect(() => {
    if (!isLoaded) return;
    return registerLiveView(noteId, (fn) => replaceRef.current(fn));
  }, [noteId, isLoaded]);

  // Once the title (or note) is left, offer to update [[links]] using the old title.
  const checkRename = () => {
    const from = titleAtOpen.current?.trim();
    if (from === undefined || trashed) return;
    const to = titleValueRef.current.trim();
    titleAtOpen.current = titleValueRef.current;
    if (from && to && from.toLowerCase() !== to.toLowerCase()) void offerLinkUpdate(noteId, from, to);
  };
  const checkRenameRef = useRef(checkRename);
  checkRenameRef.current = checkRename;
  useEffect(() => () => checkRenameRef.current(), [noteId]);

  /** Debounced: with thousands of notes, redrawing the list was most of each keystroke's cost. */
  const listTitleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const showTitleInList = useCallback(() => {
    clearTimeout(listTitleTimer.current);
    listTitleTimer.current = undefined;
    const t = titleValueRef.current;
    const current = useApp.getState().notes[noteId];
    if (current && current.title !== t) useApp.setState((s) => (s.notes[noteId] ? { notes: { ...s.notes, [noteId]: { ...s.notes[noteId], title: t } } } : {}));
  }, [noteId]);
  useEffect(() => () => showTitleInList(), [showTitleInList]);

  const onTitle = (value: string) => {
    const clean = value.replace(/\n/g, ' ');
    titleValueRef.current = clean;
    setTitle(clean);
    edit(noteId, { title: clean });
    clearTimeout(listTitleTimer.current);
    listTitleTimer.current = setTimeout(showTitleInList, 300);
  };

  /** `after`: the cursor goes on the line below, so a picture shows as one rather than as its address. */
  const insertMarkdownBlock = (md: string, after = false) => {
    const view = editorRef.current?.view();
    if (view && effectiveMode !== 'read') insertBlock(view, md, after ? [md.length + 1, md.length + 1] : undefined);
    else replaceContent((src) => `${src.trimEnd() ? `${src.trimEnd()}\n\n` : ''}${md}\n`);
  };

  const toggleTask = (line: number) =>
    replaceContent((src) => {
      const ticked = isTicked(src.split('\n')[line] ?? '');
      if (ticked === null) return src;
      return tickLines(src, [{ line, done: !ticked }], todayIso());
    });

  /** Links a drawing once, on its first save, so it's in the note even if the page closes before the editor. */
  const drawingLinker = (known: string[] = []) => {
    const linked = new Set(known);
    return (id: string) => {
      if (linked.has(id)) return;
      linked.add(id);
      insertMarkdownBlock(`![Drawing](/api/drawings/${id}.svg)`, true);
    };
  };

  const editDrawing = async (id: string) => {
    // If saved as a separate drawing (changed elsewhere meanwhile), that one goes in too.
    const link = drawingLinker([id]);
    const saved = await openDrawingEditor(id, noteId, link);
    if (saved) {
      bumpDrawing(saved);
      link(saved);
    }
  };

  const insertDrawing = async () => {
    const link = drawingLinker();
    const id = await openDrawingEditor(null, noteId, link);
    if (id) link(id);
  };

  const uploadFiles = async (files: File[]) => {
    // Encrypting adds a few bytes (the IV and tag), which count toward the storage's limit.
    const max = (me?.maxUploadBytes ?? 25 * 1024 * 1024) - (decryptingAssets() ? 64 : 0);
    const ok = files.filter((f) => {
      if (f.size > max && !f.type.startsWith('image/')) {
        toast(`${f.name} is larger than ${formatBytes(max)}.`, { kind: 'error' });
        return false;
      }
      return true;
    });
    if (!ok.length) return;
    // Placeholders carry a start time so ones orphaned by a closed page are removed later (uploading.ts).
    const jobs = ok.map((file) => ({ file, placeholder: uploadPlaceholder(file) }));
    insertMarkdownBlock(jobs.map((j) => j.placeholder).join('\n'), true);
    for (const job of jobs) {
      try {
        const res = await uploadForNote(job.file);
        // Not via this view: it may have closed meanwhile.
        let placed = false;
        const known = changeNoteText(noteId, (src) => {
          placed = src.includes(job.placeholder);
          return placed ? src.replace(job.placeholder, res.markdown) : src;
        });
        // Placeholder gone: offer the stored file rather than put it back unasked.
        if (!known || !placed) {
          toast(`${job.file.name} finished uploading, but its place in the note is gone.`, {
            timeout: 15_000,
            action: {
              label: 'Add to note',
              run: () => {
                if (!changeNoteText(noteId, (src) => `${src.trimEnd() ? `${src.trimEnd()}\n\n` : ''}${res.markdown}\n`)) {
                  toast('This note’s text isn’t on this device right now. Open the note and try again.', { kind: 'error' });
                }
              },
            },
          });
        }
      } catch (err) {
        changeNoteText(noteId, (src) => src.replace(`${job.placeholder}\n`, '').replace(job.placeholder, ''));
        toastError(err);
      }
    }
  };

  // Memoised per note list in titles.ts; the editor asks for every link on each redraw.
  const titles = () => titleIndex(useApp.getState().notes);

  const hostRef = useRef<EditorHost>(null!);
  hostRef.current = {
    openDrawing: () => void insertDrawing(),
    pickImages: async () => {
      const files = await pickFiles('image/*');
      if (files.length) void uploadFiles(files);
    },
    takePhoto: async () => {
      const files = await pickFiles('image/*', false, 'camera');
      if (files.length) void uploadFiles(files);
    },
    pickFiles: async () => {
      const files = await pickFiles('*/*');
      if (files.length) void uploadFiles(files);
    },
    uploadFiles: (files) => void uploadFiles(files),
    noteTitles: () =>
      titlesByRecent(useApp.getState().notes)
        .filter((n) => n.id !== noteId)
        .map((n) => n.title),
    templates: () => templateNotes().filter((t) => t.id !== noteId).map((t) => ({ id: t.id, title: t.title })),
    insertTemplate: (id) => {
      void filledTemplate(id, titleValueRef.current.trim()).then((md) => insertMarkdownBlock(md), toastError);
    },
    editDrawing: (id) => void editDrawing(id),
    openLink: (href) => {
      const internal = /^\/note\/([A-Za-z0-9_-]+)(#.*)?/.exec(href);
      if (internal) {
        openNote(internal[1], { hash: internal[2] });
        return;
      }
      if (decryptingAssets() && assetRef(href)?.kind === 'file') {
        openAsset(href);
        return;
      }
      // Never javascript:, data: or similar.
      let url: URL;
      try {
        url = new URL(href, location.href);
      } catch {
        return;
      }
      // Some of this site's own addresses act when opened (htmlSafety.ts).
      if (url.origin === location.origin && !ownLinkAllowed(url)) return;
      if (['http:', 'https:', 'mailto:'].includes(url.protocol)) window.open(url.href, '_blank', 'noopener,noreferrer');
    },
    openWikilink: (target) => {
      const hashAt = target.indexOf('#');
      const title = (hashAt < 0 ? target : target.slice(0, hashAt)).trim();
      const heading = hashAt < 0 ? '' : target.slice(hashAt + 1).trim();
      if (!title) return;
      const id = titles().get(title.toLowerCase());
      // Same slug as reading view's heading ids.
      if (id) openNote(id, { hash: heading ? `#h-${headingSlug(heading)}` : undefined });
      else void newLinkedNote(title);
    },
    noteExists: (t) => titles().has(t.toLowerCase()),
    resolveTitle: (t) => titles().get(t.trim().toLowerCase()) ?? null,
    headingsOf: async (t) => {
      const id = titles().get(t.trim().toLowerCase());
      if (!id) return [];
      const text = id === noteId ? contentRef.current : (knownText(id)?.content ?? (await api.getNote(id).then((n) => n.content, () => null)));
      return text ? extractHeadings(text).map((h) => h.text) : [];
    },
    viewImage: (src, alt) => useApp.setState({ lightbox: { kind: 'image', src, alt } }),
    assetUrl: (src) => {
      const m = /^\/api\/drawings\/([A-Za-z0-9_-]+)\.svg$/.exec(src);
      const rev = m ? drawingRevs[m[1]] : undefined;
      return rev ? `${src}?v=${rev}` : src;
    },
  };

  /* ------------------------------------------------------------ modes */

  // The line at the top of the pane, kept across a change of view, and from when the note was last open
  // (unless it's opened at a heading, task or search match).
  const placeRef = useRef<number | null>(anchor ? null : (leftAt.get(noteId) ?? null));
  const shownModeRef = useRef(effectiveMode);
  shownModeRef.current = effectiveMode;

  /** 0-based; null while the top of the note is in view. */
  const topLine = (): number | null => {
    const scroller = scrollRef.current;
    if (!scroller || scroller.scrollTop < 24) return null;
    const top = scroller.getBoundingClientRect().top + 8;
    if (shownModeRef.current === 'read') {
      const root = previewRef.current?.element();
      if (!root) return null;
      // The last one wins: the innermost block there (a list item over its list).
      let line: number | null = null;
      for (const el of root.querySelectorAll<HTMLElement>('[data-line]')) {
        if (el.getBoundingClientRect().top > top) break;
        const n = Number(el.dataset.line);
        if (Number.isFinite(n)) line = n;
      }
      return line;
    }
    const view = editorRef.current?.view();
    if (!view) return null;
    const below = top - view.dom.getBoundingClientRect().top;
    if (below <= 0) return null;
    return view.state.doc.lineAt(view.lineBlockAtHeight(below).from).number - 1;
  };

  // A layout effect: the note is still on the page to be measured.
  useLayoutEffect(
    () => () => {
      // Left before it loaded: the place it had stays.
      if (!scrollRef.current) return;
      const line = topLine();
      if (line === null) leftAt.delete(noteId);
      else leftAt.set(noteId, line);
      leftIn.set(noteId, shownModeRef.current);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [noteId],
  );

  const switchMode = (m: ViewMode) => {
    const next: ViewMode = trashed ? 'read' : m;
    if (next !== shownModeRef.current) placeRef.current = topLine();
    setMode(m);
  };
  const switchRef = useRef(switchMode);
  switchRef.current = switchMode;

  const opened = epoch > 0;
  useEffect(() => {
    if (!opened) return;
    const line = placeRef.current;
    placeRef.current = null;
    if (line === null) return;
    let frames = 0;
    let raf = 0;
    const restore = () => {
      // Reading view fills in a moment later (it waits briefly for maths).
      const again = () => {
        if (++frames < 120) raf = requestAnimationFrame(restore);
      };
      if (effectiveMode === 'read') {
        if (!previewRef.current?.element()?.querySelector('[data-line]')) return again();
        previewRef.current.scrollToLine(line);
        return;
      }
      const view = editorRef.current?.view();
      if (!view) return again();
      const target = view.state.doc.line(Math.min(line + 1, view.state.doc.lines));
      view.dispatch({ effects: EditorView.scrollIntoView(target.from, { y: 'start', yMargin: 8 }) });
    };
    raf = requestAnimationFrame(restore);
    return () => cancelAnimationFrame(raf);
  }, [effectiveMode, opened]);

  const changeMode = (m: ViewMode) => {
    switchMode(m);
    if (m !== 'read') setFocusTarget(null);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // ⌘ on a Mac (Ctrl E/K are the editor's there). Not with Alt: Windows reports AltGr as Ctrl Alt,
      // and AltGr types characters (AltGr E is €).
      const mod = (isMac() ? e.metaKey : e.ctrlKey) && !e.altKey;
      if (!mod || e.shiftKey) return;
      // e.code too, for non-Latin keyboard layouts.
      const key = /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() : e.code === 'KeyE' ? 'e' : e.code === 'KeyS' ? 's' : e.code === 'KeyF' ? 'f' : '';
      if (useApp.getState().drawing || modalOpen()) {
        // Never the browser's "Save page as" instead.
        if (key === 's') e.preventDefault();
        return;
      }
      if (key === 'e' && !trashed) {
        e.preventDefault();
        switchRef.current(shownModeRef.current === 'read' ? 'edit' : 'read');
      } else if (key === 'f') {
        // The browser's find misses undrawn parts of a long editor; reading view is all drawn.
        if (e.defaultPrevented || trashed || shownModeRef.current === 'read' || !editorRef.current) return;
        e.preventDefault();
        editorRef.current.find();
      } else if (key === 's') {
        e.preventDefault();
        // Report what actually happened: the save can also end offline, failed or in conflict.
        void (async () => {
          await flush(noteId);
          const result = statusOf(noteId);
          if (result === 'saved') toast('All changes saved', { kind: 'success' });
          else if (result === 'offline') toast('You’re offline. Your changes are kept on this device and sync when you reconnect.');
          else if (result === 'error' || result === 'failed') toast(errorOf(noteId) ?? 'Couldn’t save yet.', { kind: 'error' });
        })();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [noteId, trashed]);

  /* ------------------------------------------------------------ headings */

  const previewSource = useDeferredValue(content);
  // Headings (for links to them) and the word count re-read the whole note, so on a long note they wait for a pause in typing.
  const settledSource = useSettled(previewSource, previewSource.length > 20_000 ? 300 : 0, noteId);
  const editHeadings = useMemo(
    () => (effectiveMode === 'edit' ? extractHeadings(settledSource) : []),
    [effectiveMode, settledSource],
  );
  const headings = effectiveMode === 'edit' ? editHeadings : previewHeadings;

  const updateScrollState = () => {
    cancelAnimationFrame(scrollRaf.current);
    scrollRaf.current = requestAnimationFrame(() => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      const top = scroller.scrollTop;
      setScrolled(top > 4);
      const head = titleRef.current;
      setTitleOut(head ? head.getBoundingClientRect().bottom < scroller.getBoundingClientRect().top + 8 : top > 120);
    });
  };

  useEffect(() => {
    updateScrollState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveMode]);

  // Without bringing up the keyboard on a phone.
  const jumpToHeading = (h: Heading) => {
    if (effectiveMode === 'edit') {
      const view = editorRef.current?.view();
      if (!view) return;
      const line = view.state.doc.line(Math.min(h.line + 1, view.state.doc.lines));
      view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: 90 }) });
    } else {
      previewRef.current?.scrollToHeading(h.id);
    }
  };

  // /note/<id>#L12, from the Tasks view, or (`focus` false: no keyboard on a phone) to what a search found.
  const jumpToLine = (line: number, focus = true) => {
    if (effectiveMode !== 'edit') previewRef.current?.scrollToLine(line);
    if (effectiveMode === 'read') return;
    const view = editorRef.current?.view();
    if (!view) return;
    const target = view.state.doc.line(Math.min(line + 1, view.state.doc.lines));
    const effects = EditorView.scrollIntoView(target.from, { y: 'center' });
    view.dispatch(focus ? { selection: { anchor: target.to }, effects } : { effects });
    if (focus) view.focus();
  };

  useEffect(() => {
    if (!anchor || !loaded) return;
    const lineMatch = /^L(\d{1,7})$/.exec(anchor);
    if (lineMatch) {
      useApp.setState({ anchor: null });
      const line = Number(lineMatch[1]);
      requestAnimationFrame(() => jumpToLine(line));
      return;
    }
    if (anchor.startsWith('?')) {
      useApp.setState({ anchor: null });
      const line = matchLine(contentRef.current, anchor.slice(1));
      if (line !== null) requestAnimationFrame(() => jumpToLine(line, false));
      return;
    }
    const h = headings.find((x) => x.id === anchor);
    if (h) {
      useApp.setState({ anchor: null });
      requestAnimationFrame(() => jumpToHeading(h));
      return;
    }
    // No such heading yet: give up after a moment, so the note doesn't jump when one appears later.
    const t = setTimeout(() => {
      if (useApp.getState().anchor === anchor) useApp.setState({ anchor: null });
    }, 2000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor, loaded, headings]);

  /* ------------------------------------------------------------ actions */

  const path = folderPath(folders, meta?.folder_id ?? null);
  const folderLabel = path.length ? path[path.length - 1].name : 'No folder';

  const moveItems = (): MenuItem[] => [
    { heading: 'Move to' },
    ...moveToItems(folders, meta?.folder_id ?? null, (id) => void moveNotes([noteId], id)),
  ];

  /** Find lives in the editor, so reading view switches to editing first. */
  const findInNote = () => {
    if (effectiveMode === 'read') changeMode('edit');
    const open = (tries: number) => {
      if (editorRef.current) editorRef.current.find();
      else if (tries > 0) requestAnimationFrame(() => open(tries - 1));
    };
    open(30);
  };

  const moreItems = (): MenuItem[] => {
    if (trashed) return meta ? noteMenuItems(meta, folders) : [];
    const extras: MenuItem[] = [
      {
        label: 'Show Markdown syntax',
        icon: <Eye size={15} />,
        checked: !settings.livePreview,
        onSelect: () => settings.update({ livePreview: !settings.livePreview }),
      },
      { separator: true },
      ...exportItems(noteId),
      { separator: true },
    ];
    return [
      { label: 'Find in note', icon: <Search size={15} />, keys: `${modKey()} F`, onSelect: findInNote },
      { label: 'Version history', icon: <History size={15} />, onSelect: () => useApp.setState({ historyFor: noteId }) },
      { separator: true },
      ...(meta ? noteMenuItems(meta, folders, extras, true) : extras),
    ];
  };

  /* ------------------------------------------------------------ render */

  const words = useMemo(() => wordCount(settledSource), [settledSource]);
  const [selectedText, setSelectedText] = useState('');
  const selectedWords = useMemo(() => (selectedText ? wordCount(selectedText) : 0), [selectedText]);
  useEffect(() => {
    const onChange = () => {
      const root = previewRef.current?.element();
      const sel = document.getSelection();
      if (!root || !sel || sel.isCollapsed || !sel.anchorNode || !root.contains(sel.anchorNode)) {
        // Only clear what reading view set; the editor reports its own.
        if (root && document.activeElement?.closest('.cm-editor') == null) setSelectedText('');
        return;
      }
      setSelectedText(sel.toString());
    };
    document.addEventListener('selectionchange', onChange);
    return () => document.removeEventListener('selectionchange', onChange);
  }, []);
  useEffect(() => setSelectedText(''), [noteId, mode]);

  // epoch 0: the device copy arrives just after the first render; don't build an editor to throw away.
  if (!loaded || epoch === 0) {
    return (
      <section className="note-pane">
        <header className="pane-header note-header">
          {isPhone && (
            <IconButton label="Back" onClick={goBack}>
              <ArrowLeft size={19} />
            </IconButton>
          )}
        </header>
        {error ? (
          <div className="note-message">
            <CircleAlert size={22} />
            {error.missing ? (
              // Trying again won't find it: a way on instead.
              <>
                <p>
                  <strong>This note isn’t here.</strong> It may have been deleted, or the link to it may be wrong.
                </p>
                <div className="error-actions">
                  <button type="button" className="btn btn-primary" onClick={() => setFilter({ kind: 'all' })}>
                    See all notes
                  </button>
                  <button type="button" className="btn" onClick={() => useApp.setState({ paletteOpen: true })}>
                    Search
                  </button>
                </div>
              </>
            ) : (
              <>
                <p>{error.message}</p>
                <button type="button" className="btn" onClick={reloadFromServer}>
                  Reload
                </button>
              </>
            )}
          </div>
        ) : (
          <div className="pane-scroll">
            <NoteSkeleton />
          </div>
        )}
      </section>
    );
  }

  const titleBlock = (
    <div className="doc-head">
      {meta && !trashed && <JournalNav note={meta} />}
      <textarea
        ref={titleRef}
        className="title-input"
        name="note-title"
        rows={1}
        // Matches cleanTitle's limit, so what's typed is what's saved.
        maxLength={300}
        value={title}
        placeholder="Untitled"
        aria-label="Note title"
        readOnly={trashed}
        spellCheck={settings.spellcheck}
        onChange={(e) => onTitle(e.target.value)}
        onBlur={() => {
          showTitleInList();
          checkRename();
        }}
        onKeyDown={(e) => {
          // Enter during CJK composition belongs to the input method.
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter' || (e.key === 'ArrowDown' && e.currentTarget.selectionStart === title.length)) {
            e.preventDefault();
            if (effectiveMode === 'read') setMode('edit');
            requestAnimationFrame(() => {
              const view = editorRef.current?.view();
              view?.focus();
              view?.dispatch({ selection: { anchor: 0 } });
            });
          }
        }}
      />
      <div className="props">
        <MenuButton
          label={`${folderLabel}, change folder`}
          icon={<FolderIcon size={14} />}
          text={<span className="prop-text">{folderLabel}</span>}
          chevron={<ChevronDown size={13} className="prop-chevron" />}
          items={moveItems}
          align="start"
          className="prop-chip"
        />
        {backlinks.length > 0 && (
          <MenuButton
            // Starts with the words shown, so "click 1 backlink" works with voice control.
            label={`${backlinks.length} ${backlinks.length === 1 ? 'backlink' : 'backlinks'}: the notes that link here`}
            icon={<LinkIcon size={14} />}
            text={
              <span className="prop-text">
                {backlinks.length} {backlinks.length === 1 ? 'backlink' : 'backlinks'}
              </span>
            }
            items={() => [
              { heading: 'Linked from' },
              ...backlinks.map((b) => ({ label: noteTitle(b.title), icon: <FileText size={15} />, onSelect: () => openNote(b.id) })),
            ]}
            align="start"
            className="prop-chip"
          />
        )}
        <TagEditor tags={meta?.tags ?? []} readOnly={trashed || !!meta?.tagsUnreadable} onChange={(tags) => void updateNoteMeta(noteId, { tags })} />
        <span className="props-meta">
          {meta && (
            <span data-tip={`Edited ${fullDate(meta.updated_at)}\nCreated ${fullDate(meta.created_at)}`}>
              Edited {relativeTime(meta.updated_at)}
            </span>
          )}
          {words > 0 && (
            <span>
              {selectedWords > 0
                ? `${selectedWords.toLocaleString()} of ${words.toLocaleString()} words selected`
                : `${words.toLocaleString()} ${words === 1 ? 'word' : 'words'}, ${readingMinutes(words)} min read`}
            </span>
          )}
        </span>
      </div>
    </div>
  );

  const editor = (
    <Editor
      key={`${noteId}:${epoch}`}
      ref={editorRef}
      findSlot={findSlot}
      docKey={`${noteId}:${epoch}`}
      value={content}
      onChange={onContent}
      host={hostRef}
      spellcheck={settings.spellcheck}
      livePreview={settings.livePreview}
      autoFocus={focusTarget === 'body'}
      onSelectionText={setSelectedText}
    />
  );

  const preview = (
    <Preview
      ref={previewRef}
      source={previewSource}
      readOnly={trashed}
      onToggleTask={toggleTask}
      onEditDrawing={(id) => void editDrawing(id)}
      onHeadings={setPreviewHeadings}
      noteId={noteId}
    />
  );

  const emptyRead = effectiveMode === 'read' && !content.trim() && !trashed && (
    <button type="button" className="empty-read" onClick={() => changeMode('edit')}>
      <PencilLine size={16} /> This note is empty. Click to start writing.
    </button>
  );

  return (
    <section className={`note-pane${effectiveMode === 'edit' ? ' is-editing' : ''}`} aria-label={noteTitle(title)}>
      <header className={`pane-header note-header${scrolled ? ' is-scrolled' : ''}`}>
        {isPhone && (
          <IconButton label="Back" onClick={goBack}>
            <ArrowLeft size={19} />
          </IconButton>
        )}
        <nav className="crumbs" aria-label="Location">
          {path.length === 0 ? (
            <button
              type="button"
              className="crumb"
              onClick={() => setFilter({ kind: 'all' })}
            >
              <FileText size={14} />
              <span>Notes</span>
            </button>
          ) : (
            // The whole folder path, each folder opening its list. A deep one keeps its first folder
            // and the last two, with "…" for the rest (shown in full on hover).
            (path.length > 3 ? [path[0], null, ...path.slice(-2)] : path).map((f, i) =>
              f === null ? (
                <span key="gap" className="crumb-step">
                  <span className="crumb-div">/</span>
                  <span className="crumb-gap" data-tip={path.slice(1, -2).map((x) => x.name).join(' / ')}>
                    …
                  </span>
                </span>
              ) : (
                <span key={f.id} className="crumb-step">
                  {i > 0 && <span className="crumb-div">/</span>}
                  <button
                    type="button"
                    className="crumb"
                    onClick={() => setFilter({ kind: 'folder', id: f.id })}
                  >
                    <FolderIcon size={14} />
                    <span>{f.name}</span>
                  </button>
                </span>
              ),
            )
          )}
          <span className={`crumb-sep${titleOut ? ' is-visible' : ''}`}>/</span>
          <span className={`crumb-title${titleOut ? ' is-visible' : ''}`}>{noteTitle(title)}</span>
        </nav>
        <SaveIndicator status={status} error={status === 'error' || status === 'failed' ? errorOf(noteId) : null} />
        {!trashed &&
          (isPhone ? (
            effectiveMode === 'read' ? (
              <IconButton label="Edit" onClick={() => changeMode('edit')}>
                <PencilLine size={18} />
              </IconButton>
            ) : (
              <IconButton label="Read" onClick={() => changeMode('read')}>
                <BookOpen size={18} />
              </IconButton>
            )
          ) : (
            <Segmented
              label="View"
              value={effectiveMode}
              onChange={changeMode}
              size="sm"
              options={[
                { value: 'edit', label: 'Edit', icon: <PencilLine size={14} />, tip: `Write (${modKey()} E)`, hideLabel: !isRoomy },
                { value: 'read', label: 'Read', icon: <BookOpen size={14} />, tip: `Read (${modKey()} E)`, hideLabel: !isRoomy },
              ]}
            />
          ))}
        {!trashed && (
          <IconButton
            label={meta?.pinned ? 'Unpin' : 'Pin to top'}
            active={meta?.pinned}
            onClick={() => void updateNoteMeta(noteId, { pinned: !meta?.pinned })}
          >
            <Pin size={17} fill={meta?.pinned ? 'currentColor' : 'none'} />
          </IconButton>
        )}
        <MenuButton label="More" icon={<MoreHorizontal size={18} />} items={moreItems} />
      </header>

      {trashed && (
        <div className="alert alert-warn">
          <Trash2 size={15} />
          <span>This note is in the trash and will be deleted 30 days after it was moved there.</span>
          <button type="button" className="btn btn-sm" onClick={() => void restoreNote(noteId)}>
            Restore
          </button>
        </div>
      )}

      {/* The find bar goes here (see Editor): above what scrolls, and clear of a phone's keyboard. */}
      {/* Safari focuses no button or tick box on a click: focus would leave the find bar, and Esc stop closing it. */}
      {/* Android turns Enter in its boxes into "next field" (no key reaches CodeMirror) unless they have a hint. */}
      <div
        className="find-slot"
        ref={findSlot}
        onMouseDown={(e) => (e.target as Element).closest('button, label') && e.preventDefault()}
        onFocus={(e) => e.target instanceof HTMLInputElement && (e.target.enterKeyHint = 'search')}
      />

      <div className={`note-body mode-${effectiveMode}`}>
        <div className={`pane-scroll${effectiveMode === 'read' ? ' print-area' : ''}`} ref={scrollRef} onScroll={updateScrollState}>
          <div className="doc-row">
            <div className="doc">
              {titleBlock}
              {effectiveMode === 'edit' ? editor : preview}
              {emptyRead}
              {effectiveMode === 'read' && backlinks.length > 0 && (
                <aside className="backlinks" aria-label="Linked from">
                  <h3>Linked from {backlinks.length} {backlinks.length === 1 ? 'note' : 'notes'}</h3>
                  <ul>
                    {backlinks.map((b) => (
                      <li key={b.id}>
                        <a
                          href={`/note/${b.id}`}
                          onClick={(e) => {
                            e.preventDefault();
                            openNote(b.id);
                          }}
                        >
                          <FileText size={15} />
                          <span>
                            <strong>{noteTitle(b.title)}</strong>
                            {b.excerpt && <span>{b.excerpt}</span>}
                          </span>
                        </a>
                      </li>
                    ))}
                  </ul>
                </aside>
              )}
            </div>
          </div>
        </div>

        {!isPhone && effectiveMode !== 'read' && (
          <div className="dock-wrap">
            <Toolbar host={hostRef} editor={editorRef} />
          </div>
        )}
      </div>

      {isPhone && effectiveMode === 'edit' && (
        <div className="dock-bar">
          <Toolbar compact host={hostRef} editor={editorRef} />
        </div>
      )}
    </section>
  );
}

function SaveIndicator({ status, error }: { status: SaveStatus; error: string | null }) {
  const map: Record<SaveStatus, { icon: React.ReactNode; text: string; cls: string; tip: string }> = {
    saved: { icon: <Check size={15} aria-hidden="true" />, text: '', cls: 'is-saved', tip: 'All changes saved' },
    pending: { icon: <Loader size={14} className="spin" />, text: 'Saving', cls: 'is-pending', tip: 'Saving your changes' },
    saving: { icon: <Loader size={14} className="spin" />, text: 'Saving', cls: 'is-pending', tip: 'Saving your changes' },
    offline: { icon: <CloudOff size={15} />, text: 'Offline', cls: 'is-offline', tip: 'Saved on this device. Syncs when you reconnect.' },
    error: {
      icon: <CircleAlert size={15} />,
      text: 'Retrying',
      cls: 'is-error',
      tip: `${error ?? 'Couldn’t save yet.'} Retrying automatically.`,
    },
    failed: {
      icon: <CircleAlert size={15} />,
      text: 'Not saved',
      cls: 'is-error',
      tip: `${error ?? 'Couldn’t save.'} Your text is kept on this device; keep editing or press ${modKey()} S to try again.`,
    },
  };
  const s = map[status];
  // Announced only on trouble: "Saving… saved" on every typing pause would talk over the writing.
  const trouble = status === 'offline' || status === 'error' || status === 'failed';
  return (
    <span className={`save-state ${s.cls}`} data-tip={s.tip}>
      {s.icon}
      {s.text && <span aria-hidden="true">{s.text}</span>}
      <span className="sr-only">{s.tip}</span>
      <span className="sr-only" role="status">
        {trouble ? s.tip : ''}
      </span>
    </span>
  );
}
