import { useApp } from './store';

/**
 * Notes opened last on this device, in any tab, newest first, for the switcher (CommandPalette) to offer
 * before anything is typed. Kept by id alone: with encryption on, nothing kept on the device may say what
 * a note is called. Recorded from the app's start (recordViews, which App starts), so the switcher itself
 * is loaded only once it's first used.
 */
const VIEWED_KEY = 'kb.viewed';
const VIEWED_MAX = 30;

/** As last read or written here: all there is without storage. */
let viewed: string[] = [];

export function viewedNotes(): readonly string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(VIEWED_KEY) ?? '[]');
    if (Array.isArray(raw)) viewed = raw.filter((id): id is string => typeof id === 'string').slice(0, VIEWED_MAX);
  } catch {
    /* this tab's own */
  }
  return viewed;
}

export function noteViewed(id: string) {
  const before = viewedNotes();
  if (before[0] === id) return;
  viewed = [id, ...before.filter((x) => x !== id)].slice(0, VIEWED_MAX);
  try {
    localStorage.setItem(VIEWED_KEY, JSON.stringify(viewed));
  } catch {
    /* kept in memory only */
  }
}

/** Records each note as it opens, the one open now included, until the function returned is called. */
export function recordViews(): () => void {
  const open = useApp.getState().noteId;
  if (open) noteViewed(open);
  return useApp.subscribe((s, prev) => {
    if (s.noteId && s.noteId !== prev.noteId) noteViewed(s.noteId);
  });
}
