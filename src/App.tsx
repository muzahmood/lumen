import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { CircleAlert, CloudOff, FileText, House, Library, Plus, Search } from 'lucide-react';
import { SetUpScreen, UnlockScreen } from './components/Encryption';
import { ErrorBoundary, LazyDialog } from './components/ErrorBoundary';
import { Home } from './components/Home';
import { NoteList } from './components/NoteList';
import { BrandMark, newItems, Sidebar } from './components/Sidebar';
import { DialogHost, Lightbox, MenuPopover, modalOpen, Spinner, Toasts, TooltipHost, trapTab, usePressMenu } from './components/ui';
import { recoverDrafts, useUnsynced } from './lib/saver';
import {
  DEFAULT_LIST_WIDTH,
  DEFAULT_SIDEBAR_WIDTH,
  useResolvedTheme,
  useSettings,
} from './lib/settings';
import { useBackLayer } from './lib/backLayers';
import { retryableLazy, warmInTurn } from './lib/lazy';
import { warmNote } from './lib/library';
import { takeLaunchAction } from './lib/launch';
import { reloadFromServer, reloadOnce } from './lib/recovery';
import { goHome, loadAll, newNote, showNotes, useApp } from './lib/store';
import { isMac } from './lib/utils';
import { initVault, isLocking, useVault } from './lib/vault';
import { recordViews } from './lib/viewed';

/** A text field or editable area, where a key typed is text rather than a shortcut. */
function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT');
}

/**
 * The key of a shortcut, as on the keyboard's printed Latin letters. A layout that types another
 * script there (Arabic, Urdu, Russian, Greek) reports its own letter as the key ("л" for K), so the
 * key's place on the keyboard is taken instead. A Latin layout keeps its own letters (a Dvorak K is K).
 */
function shortcutKey(e: KeyboardEvent): string {
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (key.length !== 1 || /^[\x20-\x7e]$/.test(key)) return key;
  if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3).toLowerCase();
  if (e.code === 'Backslash') return '\\';
  if (e.code === 'Comma') return ',';
  return key;
}

// Split out of the first download: the editor, Markdown/math/code rendering and backups are only
// needed once a note or dialog opens, so Home and the note list appear sooner, especially on phones.
const loadNoteView = () => import('./components/NoteView');
const loadSettings = () => import('./components/SettingsDialog');
const loadHistory = () => import('./components/HistoryDialog');
const NoteView = retryableLazy(() => loadNoteView().then((m) => ({ default: m.NoteView })));
const HistoryDialog = retryableLazy(() => loadHistory().then((m) => ({ default: m.HistoryDialog })));
const SettingsDialog = retryableLazy(() => loadSettings().then((m) => ({ default: m.SettingsDialog })));
// Not fetched ahead of time: Excalidraw is large, and is only needed once someone draws.
const DrawingEditor = retryableLazy(() => import('./components/DrawingEditor'));
// Out of the first download too, each needed only once opened: the switcher (Ctrl K) and the Tasks
// view. Fetched once the browser is idle (see warmUp), so they open at once.
const loadPalette = () => import('./components/CommandPalette');
const loadTasks = () => import('./components/TasksView');
const CommandPalette = retryableLazy(() => loadPalette().then((m) => ({ default: m.CommandPalette })));
const TasksView = retryableLazy(() => loadTasks().then((m) => ({ default: m.TasksView })));

// Start fetching the editor right away when the app opens on a note, otherwise once the browser is idle,
// so opening a note never waits on the network (and once fetched, one is made unseen: the first costs most). The other screens follow, one per idle moment (not all
// at once, just as the app starts being used), so the service worker has them for offline use too. A
// failure here is harmless: the screen tries again when opened.
const loadExport = () => import('./lib/exportNote');
if (location.pathname.startsWith('/note/')) void loadNoteView().catch(() => undefined);
warmInTurn([() => loadNoteView().then((m) => m.warmEditor()), loadPalette, loadTasks, loadSettings, loadHistory, loadExport]);

function NoteLoading({ label = 'Opening note' }: { label?: string }) {
  return (
    <section className="note-pane" aria-busy="true">
      <div className="note-message">
        <Spinner label={label} />
      </div>
    </section>
  );
}

const FONTS = {
  sans: { family: 'var(--font-ui)', leading: '1.72' },
  serif: { family: 'var(--font-serif)', leading: '1.78' },
  mono: { family: 'var(--font-mono)', leading: '1.7' },
} as const;

/** Drag handle on a pane's right edge. Updates a CSS variable live and saves on release. */
function Resizer({
  cssVar,
  min,
  max,
  value,
  fallback,
  onCommit,
  label,
}: {
  cssVar: string;
  min: number;
  max: number;
  value: number;
  fallback: number;
  onCommit: (v: number) => void;
  label: string;
}) {
  const start = useRef<{ x: number; w: number } | null>(null);
  const set = (w: number) => document.documentElement.style.setProperty(cssVar, `${w}px`);
  // A drag the browser took over (a touch turned into a scroll, the window lost the pointer) ends
  // where it began: nothing saved, and text can be selected again.
  const abandon = () => {
    if (!start.current) return;
    set(start.current.w);
    start.current = null;
    document.body.classList.remove('is-resizing');
  };
  return (
    <div
      className="resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      tabIndex={0}
      onPointerDown={(e) => {
        e.preventDefault();
        start.current = { x: e.clientX, w: value };
        document.body.classList.add('is-resizing');
        try {
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          /* capture is a nicety; dragging still works without it */
        }
      }}
      onPointerMove={(e) => {
        if (!start.current) return;
        set(Math.min(max, Math.max(min, start.current.w + e.clientX - start.current.x)));
      }}
      onPointerUp={(e) => {
        if (!start.current) return;
        const w = Math.min(max, Math.max(min, start.current.w + e.clientX - start.current.x));
        start.current = null;
        document.body.classList.remove('is-resizing');
        onCommit(Math.round(w));
      }}
      onPointerCancel={abandon}
      onLostPointerCapture={abandon}
      onDoubleClick={() => onCommit(fallback)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') onCommit(Math.max(min, value - 16));
        if (e.key === 'ArrowRight') onCommit(Math.min(max, value + 16));
      }}
    />
  );
}

function MobileTabBar() {
  const noteId = useApp((s) => s.noteId);
  const unsynced = useUnsynced().length;
  const tab = useApp((s) => s.mobileTab);
  const drawerOpen = useApp((s) => s.drawerOpen);
  const screen = useApp((s) => s.screen);
  // Held, the + offers what else can be made.
  const [making, setMaking] = useState<{ x: number; y: number } | null>(null);
  const stopMaking = useCallback(() => setMaking(null), []);
  const press = usePressMenu((_, at) => {
    setMaking(at);
    return true;
  });
  if (noteId) return null;
  const onHome = tab === 'home' && screen === 'home' && !drawerOpen;
  const onNotes = tab === 'notes' && !drawerOpen;
  return (
    <nav className="tabbar" aria-label="Sections">
      <button type="button" className={`tab${onHome ? ' is-active' : ''}`} aria-current={onHome ? 'page' : undefined} onClick={goHome}>
        <House size={21} />
        <span>Home</span>
      </button>
      <button
        type="button"
        className={`tab${onNotes ? ' is-active' : ''}`}
        aria-current={onNotes ? 'page' : undefined}
        onClick={showNotes}
      >
        <FileText size={21} />
        <span>Notes</span>
      </button>
      <button type="button" className="tab tab-new" aria-label="New note" onClick={() => void newNote()} {...press}>
        <span className="tab-new-btn">
          <Plus size={24} strokeWidth={2.25} />
        </span>
      </button>
      {making && <MenuPopover anchor={making} items={newItems()} onClose={stopMaking} label="Create something else" />}
      <button type="button" className="tab" onClick={() => useApp.setState({ paletteOpen: true })}>
        <Search size={21} />
        <span>Search</span>
      </button>
      <button
        type="button"
        className={`tab${drawerOpen ? ' is-active' : ''}`}
        aria-current={drawerOpen ? 'page' : undefined}
        aria-label={unsynced > 0 ? `Library, ${unsynced} ${unsynced === 1 ? 'note' : 'notes'} not synced` : undefined}
        onClick={() => useApp.setState({ drawerOpen: true })}
      >
        <span className="tab-icon">
          <Library size={21} />
          {unsynced > 0 && <span className="tab-dot" />}
        </span>
        <span>Library</span>
      </button>
    </nav>
  );
}

export function App() {
  const status = useApp((s) => s.status);
  const loadError = useApp((s) => s.loadError);
  const noteId = useApp((s) => s.noteId);
  const drawerOpen = useApp((s) => s.drawerOpen);
  const authExpired = useApp((s) => s.authExpired);
  const online = useApp((s) => s.online);
  const drawing = useApp((s) => s.drawing);
  const reloadToken = useApp((s) => s.reloadToken);
  const mobileTab = useApp((s) => s.mobileTab);
  const screen = useApp((s) => s.screen);
  const settingsOpen = useApp((s) => s.settingsOpen);
  const historyFor = useApp((s) => s.historyFor);
  const paletteOpen = useApp((s) => s.paletteOpen);
  // The switcher is loaded the first time it opens, then kept: it closes itself, putting focus back
  // where it was. (Reset if it failed to load, so opening it again tries again.)
  const paletteUsed = useRef(false);
  paletteUsed.current ||= paletteOpen;
  // Each note opened, for the switcher's recent notes (see viewed.ts). The switcher itself is fetched
  // now rather than once the browser is idle: Ctrl K and a word typed straight after must land in it,
  // not in the note, even just after the app opens.
  useEffect(() => {
    void loadPalette().catch(() => undefined);
    return recordViews();
  }, []);
  const theme = useResolvedTheme();
  // Only the settings the shell uses: a change to any other (a tag list folded, a sort picked) then
  // redraws only what shows it, not the sidebar and note list along with the whole app.
  const fontSize = useSettings((s) => s.fontSize);
  const noteFont = useSettings((s) => s.noteFont);
  const sidebarWidth = useSettings((s) => s.sidebarWidth);
  const listWidth = useSettings((s) => s.listWidth);
  const sidebarCollapsed = useSettings((s) => s.sidebarCollapsed);
  const updateSettings = useSettings((s) => s.update);
  const vault = useVault((s) => s.state);
  // Back (a phone's back gesture) closes the drawer, as it does anything else open over the page.
  useBackLayer(drawerOpen, () => useApp.setState({ drawerOpen: false }));
  // Open over the page (the sidebar as a drawer, on a phone or tablet), the drawer takes focus as a
  // dialog would: to its Close button, Tab going round inside it, and back to what opened it after.
  useEffect(() => {
    const slot = document.querySelector<HTMLElement>('.sidebar-slot');
    const isDrawer = () => !(typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 1100px)').matches);
    if (!drawerOpen || !slot || !isDrawer()) return;
    const active = document.activeElement;
    const opener = active instanceof HTMLElement && active !== document.body && !slot.contains(active) ? active : null;
    const frame = requestAnimationFrame(() => {
      if (!slot.contains(document.activeElement)) slot.querySelector<HTMLElement>('.drawer-close')?.focus({ preventScroll: true });
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || !isDrawer() || modalOpen()) return;
      // What's open over the drawer (a menu from it) keeps its own keys.
      const at = document.activeElement;
      if (at && !slot.contains(at) && at.closest('.menu, [role="dialog"]')) return;
      trapTab(e, slot);
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKey, true);
      // Unless something else took focus meanwhile (Settings, opened from the drawer, say).
      const now = document.activeElement;
      if (opener?.isConnected && (!now || now === document.body || slot.contains(now))) opener.focus({ preventScroll: true });
    };
  }, [drawerOpen]);

  // Notes load once this device can decrypt them.
  useEffect(() => {
    void initVault();
  }, []);
  const started = useRef(false);
  useEffect(() => {
    if (vault !== 'unlocked' || started.current) return;
    started.current = true;
    void loadAll();
    recoverDrafts();
    // Opened on a note: its copy on this device is read now, alongside the note list and the editor's
    // download, rather than once the editor has loaded.
    const opening = useApp.getState().noteId;
    if (opening) warmNote(opening);
  }, [vault]);
  // Lumen opens from the device without asking the server, so an ended session shows only now: straight to
  // signing in, as the server's page would have gone, unless it's in use already (then the banner offers it).
  useEffect(() => {
    if (authExpired && !useApp.getState().lastSync && !navigator.userActivation?.hasBeenActive) reloadOnce();
  }, [authExpired]);
  // A home-screen shortcut or something shared into Lumen, once the notes are here (see launch.ts).
  useEffect(() => {
    if (status === 'ready') takeLaunchAction();
  }, [status]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    const color = theme === 'dark' ? '#141B22' : '#F0F3F6';
    document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute('content', color));
  }, [theme]);

  useEffect(() => {
    const s = document.documentElement.style;
    s.setProperty('--note-size', `${fontSize}px`);
    s.setProperty('--font-note', FONTS[noteFont].family);
    s.setProperty('--note-leading', FONTS[noteFont].leading);
    s.setProperty('--sidebar-w', `${sidebarWidth}px`);
    s.setProperty('--list-w', `${listWidth}px`);
  }, [fontSize, noteFont, sidebarWidth, listWidth]);

  // Track the visible viewport so docked toolbars stay above the on-screen keyboard.
  useEffect(() => {
    const vv = window.visualViewport;
    // The height with no keyboard up, taken whenever nothing that's typed into has focus: Android Chrome
    // (interactive-widget=resizes-content) shrinks the window itself with the keyboard, so comparing
    // with innerHeight (which works in Safari, where the keyboard covers the page) never sees it.
    let full = 0;
    let width = 0;
    const apply = () => {
      // Pinch-zoomed in, the visible part is smaller for that, not for a keyboard: the layout stays as
      // it was (the tab bar too), and panning around isn't pulled back to the top. Zoomed out, it's
      // brought up to date again.
      if (vv && vv.scale > 1.01) return;
      const h = vv ? vv.height : window.innerHeight;
      const el = document.activeElement as HTMLElement | null;
      const typing = !!el && (el.isContentEditable || el.matches('textarea, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=button]):not([type=file])'));
      if (!typing || h > full || window.innerWidth !== width) full = h;
      width = window.innerWidth;
      document.documentElement.style.setProperty('--app-height', `${Math.round(h)}px`);
      document.documentElement.classList.toggle('keyboard-open', !!vv && (window.innerHeight - vv.height > 140 || full - h > 140));
      if (vv && vv.offsetTop > 0) window.scrollTo(0, 0);
    };
    apply();
    vv?.addEventListener('resize', apply);
    vv?.addEventListener('scroll', apply);
    window.addEventListener('resize', apply);
    return () => {
      vv?.removeEventListener('resize', apply);
      vv?.removeEventListener('scroll', apply);
      window.removeEventListener('resize', apply);
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // ⌘ on a Mac, Ctrl elsewhere: on a Mac, Ctrl is for editing text (Ctrl K deletes to the end of
      // the line), so it's left to that. Not with Alt: Windows reports AltGr as Ctrl Alt, and AltGr
      // types characters (\ on German, French or Nordic keyboards), including in text fields such as
      // the passphrase.
      const mod = (isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey;
      const key = mod ? shortcutKey(e) : e.key;
      const s = useApp.getState();
      if (s.drawing) return;
      // A dialog is open (a question, Settings, history, a picture, the switcher): the keys are
      // its own. The switcher opened under it would take the typing out of sight, a new note would open
      // behind it. Only Ctrl/⌘ K, which opened the switcher, closes it again.
      const covered = !!(s.dialog || s.settingsOpen || s.historyFor || s.lightbox) || modalOpen();
      const paletteKey = mod && key === 'k' && !e.shiftKey;
      if (covered && e.key !== 'Escape' && !(paletteKey && s.paletteOpen)) return;
      if (paletteKey) {
        e.preventDefault();
        useApp.setState({ paletteOpen: !s.paletteOpen });
      } else if (mod && key === '\\') {
        e.preventDefault();
        const st = useSettings.getState();
        st.update({ sidebarCollapsed: !st.sidebarCollapsed });
      } else if (mod && key === ',') {
        e.preventDefault();
        useApp.setState({ settingsOpen: true });
      } else if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e.target) && !document.querySelector('.menu')) {
        e.preventDefault();
        useApp.setState({ settingsOpen: true, settingsSection: 'shortcuts' });
      } else if (
        e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        // On a Mac, Option N types a letter (ñ, ń): matched by key position only outside text fields.
        (e.key.toLowerCase() === 'n' || (e.code === 'KeyN' && !isTypingTarget(e.target)))
      ) {
        e.preventDefault();
        void newNote();
      } else if (
        e.key === 'Escape' &&
        // Already used, e.g. by the editor to close a formula or its autocomplete.
        !e.defaultPrevented &&
        !covered
      ) {
        if (s.drawerOpen) useApp.setState({ drawerOpen: false });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (vault === 'checking') {
    return (
      <main className="splash" aria-busy="true">
        <Spinner label={isLocking() ? 'Locking' : 'Opening Lumen'} size={22} />
      </main>
    );
  }
  if (vault === 'locked' || vault === 'off') {
    return (
      <>
        {vault === 'locked' ? <UnlockScreen /> : <SetUpScreen />}
        <DialogHost />
        <Toasts />
      </>
    );
  }

  if (status === 'error') {
    return (
      <main className="splash">
        <BrandMark size={44} />
        <h1>{authExpired ? 'Your session has ended' : 'Your notes didn’t load'}</h1>
        <p>{authExpired ? 'Sign in again through Cloudflare Access to keep going.' : loadError}</p>
        <button type="button" className="btn btn-primary" onClick={reloadFromServer}>
          {authExpired ? 'Sign in again' : 'Try again'}
        </button>
      </main>
    );
  }

  const classes = [
    'app',
    noteId ? 'has-note' : `mobile-${mobileTab}`,
    drawerOpen ? 'drawer-open' : '',
    sidebarCollapsed ? 'sidebar-collapsed' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={classes}>
      <div className="sidebar-slot">
        <Sidebar />
        <Resizer
          cssVar="--sidebar-w"
          min={200}
          max={360}
          value={sidebarWidth}
          fallback={DEFAULT_SIDEBAR_WIDTH}
          label="Resize sidebar"
          onCommit={(v) => updateSettings({ sidebarWidth: v })}
        />
      </div>
      {drawerOpen && <div className="scrim" onClick={() => useApp.setState({ drawerOpen: false })} aria-hidden="true" />}
      <div className="list-slot">
        <NoteList />
        <Resizer
          cssVar="--list-w"
          min={260}
          max={520}
          value={listWidth}
          fallback={DEFAULT_LIST_WIDTH}
          label="Resize note list"
          onCommit={(v) => updateSettings({ listWidth: v })}
        />
      </div>
      <main className="main-slot">
        {noteId ? (
          <ErrorBoundary scope="pane" label="The note editor" resetKey={`${noteId}:${reloadToken}`} onReset={NoteView.reset}>
            <Suspense fallback={<NoteLoading />}>
              <NoteView key={`${noteId}:${reloadToken}`} noteId={noteId} />
            </Suspense>
          </ErrorBoundary>
        ) : screen === 'tasks' ? (
          <ErrorBoundary scope="pane" label="The Tasks view" onReset={TasksView.reset}>
            <Suspense fallback={<NoteLoading label="Opening tasks" />}>
              <TasksView />
            </Suspense>
          </ErrorBoundary>
        ) : (
          <Home />
        )}
      </main>
      <MobileTabBar />

      {authExpired && (
        <div className="banner banner-danger" role="alert">
          <CircleAlert size={16} />
          <span>Your Cloudflare Access session ended. Edits are kept on this device.</span>
          <button type="button" className="btn btn-sm" onClick={reloadFromServer}>
            Sign in again
          </button>
        </div>
      )}
      {!online && !authExpired && (
        <div className="banner" role="status">
          <CloudOff size={16} />
          <span>You’re offline. Edits are saved here and sync when you reconnect.</span>
        </div>
      )}

      {paletteUsed.current && (
        <LazyDialog
          label="Search"
          close={() => {
            paletteUsed.current = false;
            useApp.setState({ paletteOpen: false });
          }}
          retry={CommandPalette.reset}
        >
          <CommandPalette />
        </LazyDialog>
      )}
      {settingsOpen && (
        <LazyDialog label="Settings" close={() => useApp.setState({ settingsOpen: false })} retry={SettingsDialog.reset}>
          <SettingsDialog />
        </LazyDialog>
      )}
      {historyFor && (
        <LazyDialog label="Version history" close={() => useApp.setState({ historyFor: null })} retry={HistoryDialog.reset}>
          <HistoryDialog />
        </LazyDialog>
      )}
      <DialogHost />
      <Lightbox />
      <Toasts />
      <TooltipHost />
      {drawing && (
        <LazyDialog
          label="The drawing editor"
          close={() => {
            // Whoever asked for the drawing is still waiting on an answer.
            useApp.getState().drawing?.resolve(null);
            useApp.setState({ drawing: null });
          }}
          retry={DrawingEditor.reset}
          fallback={
            <div className="drawing-overlay">
              <div className="note-message">
                <Spinner label="Opening the drawing editor" />
              </div>
            </div>
          }
        >
          <DrawingEditor />
        </LazyDialog>
      )}
    </div>
  );
}
