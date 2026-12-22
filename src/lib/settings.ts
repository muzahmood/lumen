import { create } from 'zustand';
import { useEffect, useState } from 'react';
import type { SortKey } from './types';

export interface Settings {
  theme: 'system' | 'light' | 'dark';
  noteFont: 'sans' | 'serif' | 'mono';
  fontSize: number;
  livePreview: boolean;
  spellcheck: boolean;
  sort: SortKey;
  listPreviews: boolean;
  expandedFolders: string[];
  foldersOpen: boolean;
  tagsOpen: boolean;
  sidebarWidth: number;
  listWidth: number;
  sidebarCollapsed: boolean;
  /** 0: never auto-lock. */
  autoLockMinutes: number;
  /** 'ask': each remote image request tells that site you opened the note. */
  remoteImages: 'load' | 'ask';
}

export const DEFAULT_SIDEBAR_WIDTH = 252;
export const DEFAULT_LIST_WIDTH = 336;

const DEFAULTS: Settings = {
  theme: 'system',
  noteFont: 'sans',
  fontSize: 16,
  livePreview: true,
  spellcheck: true,
  sort: 'updated',
  listPreviews: true,
  expandedFolders: [],
  foldersOpen: true,
  tagsOpen: true,
  sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
  listWidth: DEFAULT_LIST_WIDTH,
  sidebarCollapsed: false,
  autoLockMinutes: 0,
  remoteImages: 'load',
};

type Rule<T> = (v: unknown) => T | undefined;
const oneOf =
  <T extends string>(...values: readonly T[]): Rule<T> =>
  (v) =>
    values.includes(v as T) ? (v as T) : undefined;
const bool: Rule<boolean> = (v) => (typeof v === 'boolean' ? v : undefined);
const between =
  (min: number, max: number): Rule<number> =>
  (v) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : undefined;

/** A value that doesn't fit (another version's, or damaged) is dropped rather than break a screen. */
const RULES: { [K in keyof Settings]: Rule<Settings[K]> } = {
  theme: oneOf('system', 'light', 'dark'),
  noteFont: oneOf('sans', 'serif', 'mono'),
  fontSize: between(14, 21),
  livePreview: bool,
  spellcheck: bool,
  // A stored 'created' (no longer offered) is dropped, so it reads as last edited.
  sort: oneOf('updated', 'title'),
  listPreviews: bool,
  expandedFolders: (v) => (Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : undefined),
  foldersOpen: bool,
  tagsOpen: bool,
  sidebarWidth: between(200, 360),
  listWidth: between(260, 520),
  sidebarCollapsed: bool,
  autoLockMinutes: between(0, 7 * 24 * 60),
  remoteImages: oneOf('load', 'ask'),
};

export function validSettings(values: unknown): Partial<Settings> {
  const out: Partial<Record<keyof Settings, unknown>> = {};
  if (!values || typeof values !== 'object' || Array.isArray(values)) return out as Partial<Settings>;
  for (const key of Object.keys(RULES) as (keyof Settings)[]) {
    if (!Object.hasOwn(values, key)) continue;
    const v = RULES[key]((values as Record<string, unknown>)[key]);
    if (v !== undefined) out[key] = v;
  }
  return out as Partial<Settings>;
}

const KEY = 'kb.settings';

try {
  // Saved searches were removed; their queries say what notes are about, so they don't stay behind.
  localStorage.removeItem('kb.saved-searches');
} catch {
  /* no storage */
}

function load(): Settings {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) || '{}') as unknown;
    const merged = { ...DEFAULTS, ...validSettings(stored) };
    // Called editorFont before it applied to reading view too.
    const legacyFont = stored && typeof stored === 'object' ? RULES.noteFont((stored as { editorFont?: unknown }).editorFont) : undefined;
    if (legacyFont && !Object.hasOwn(stored as object, 'noteFont')) merged.noteFont = legacyFont;
    return merged;
  } catch {
    return { ...DEFAULTS };
  }
}

type SettingsStore = Settings & { update: (patch: Partial<Settings>) => void };

export const useSettings = create<SettingsStore>((set) => ({
  ...load(),
  update(patch) {
    set(patch);
    // Merge only the changes: writing this tab's whole copy would undo another tab's changes.
    let stored: Partial<Settings> = {};
    try {
      stored = (JSON.parse(localStorage.getItem(KEY) || '{}') as Partial<Settings>) ?? {};
    } catch {
      /* unreadable: start from the changes */
    }
    try {
      localStorage.setItem(KEY, JSON.stringify({ ...stored, ...patch }));
    } catch {
      /* storage may be unavailable (private mode); settings stay in memory */
    }
  },
}));

/** True while settings come from storage (another tab, or the vault), so they aren't synced again from here. */
export let settingsFromStorage = false;

/** In an encrypted library, remote images wait for a click unless the person chose otherwise. */
export function holdRemoteImages() {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) || '{}') as Partial<Settings> | null;
    if (stored && Object.hasOwn(stored, 'remoteImages')) return;
  } catch {
    /* unreadable: as if nothing were chosen */
  }
  if (useSettings.getState().remoteImages !== 'ask') fromStorage(() => useSettings.setState({ remoteImages: 'ask' }));
}

function fromStorage(apply: () => void) {
  settingsFromStorage = true;
  try {
    apply();
  } finally {
    settingsFromStorage = false;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === KEY) fromStorage(() => useSettings.setState(load()));
  });
}

// jsdom has no matchMedia.
const darkQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;

export function useResolvedTheme(): 'light' | 'dark' {
  const theme = useSettings((s) => s.theme);
  const [systemDark, setSystemDark] = useState(() => darkQuery?.matches ?? false);
  useEffect(() => {
    if (!darkQuery) return;
    const fn = () => setSystemDark(darkQuery.matches);
    darkQuery.addEventListener('change', fn);
    return () => darkQuery.removeEventListener('change', fn);
  }, []);
  if (theme === 'system') return systemDark ? 'dark' : 'light';
  return theme;
}

/** False where there's no matchMedia (an embedded view). */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window.matchMedia === 'function' && window.matchMedia(query).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(query);
    const fn = () => setMatches(mq.matches);
    fn();
    mq.addEventListener('change', fn);
    return () => mq.removeEventListener('change', fn);
  }, [query]);
  return matches;
}
