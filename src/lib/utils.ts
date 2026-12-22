import { texToText } from '../../shared/noteText';

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function newId(length = 14): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (const b of bytes) out += ALPHABET[b % 62];
  return out;
}

/**
 * Asks the browser not to evict this site's storage (unsent edits live there). Called only where it
 * matters, since Firefox prompts the person about it.
 */
export function keepStorage(): void {
  try {
    const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
    if (!storage?.persist || !storage.persisted) return;
    void storage
      .persisted()
      .then((kept) => (kept ? undefined : storage.persist()))
      .catch(() => undefined);
  } catch {
    /* not offered here */
  }
}

/**
 * A stable id derived from `base`, so a retry after a lost reply finds the first copy instead of making
 * a second. Never collides with newId (no "_").
 */
export function idFor(base: string, purpose: string): string {
  const id = `${base}_${purpose}`;
  return /^[A-Za-z0-9_-]{6,64}$/.test(id) ? id : newId();
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      // One dash per run, so a link's "--" still reaches a heading whose "--" became "–".
      .replace(/[\s-]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 80) || 'section'
  );
}

const rtf = typeof Intl !== 'undefined' ? new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }) : null;

/** Cached formatters: toLocaleDateString builds one per call, which costs a long list hundreds of ms. */
const formatters = new Map<string, Intl.DateTimeFormat>();
export function dateFormat(opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = JSON.stringify(opts);
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(undefined, opts);
    formatters.set(key, f);
  }
  return f;
}

/** Sorting by title: one shared collator (localeCompare with options builds one per comparison). */
export const titleCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

export function relativeTime(ts: number, now = Date.now()): string {
  const diff = ts - now;
  const abs = Math.abs(diff);
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;
  if (abs < min) return 'just now';
  if (!rtf) return new Date(ts).toLocaleString();
  if (abs < hour) return rtf.format(Math.round(diff / min), 'minute');
  if (abs < day) return rtf.format(Math.round(diff / hour), 'hour');
  if (abs < 7 * day) return rtf.format(Math.round(diff / day), 'day');
  const d = new Date(ts);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return dateFormat({ month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) }).format(d);
}

function startOfDay(ts: number) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Midnight `days` calendar days before the midnight `day` (not days × 24 hours: clocks change). */
function daysBefore(day: number, days: number) {
  const d = new Date(day);
  d.setDate(d.getDate() - days);
  return d.getTime();
}

/** Compact timestamp for list rows: "2:14 PM", "Yesterday", "Mon", "Nov 3". */
export function shortTime(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const today = startOfDay(now);
  if (ts >= today) return dateFormat({ hour: 'numeric', minute: '2-digit' }).format(d);
  if (ts >= daysBefore(today, 1)) return 'Yesterday';
  if (ts >= daysBefore(today, 6)) return dateFormat({ weekday: 'short' }).format(d);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return dateFormat({ month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) }).format(d);
}

/** The section a note list falls under when sorted by date, for a whole list: boundaries and month labels worked out once. */
export function dateGrouper(now = Date.now()): (ts: number) => string {
  const today = startOfDay(now);
  const yesterday = daysBefore(today, 1);
  const week = daysBefore(today, 7);
  const month = daysBefore(today, 30);
  const year = new Date(now).getFullYear();
  const labels = new Map<number, string>();
  return (ts) => {
    if (ts >= today) return 'Today';
    if (ts >= yesterday) return 'Yesterday';
    if (ts >= week) return 'Previous 7 days';
    if (ts >= month) return 'Previous 30 days';
    const d = new Date(ts);
    const key = d.getFullYear() * 12 + d.getMonth();
    let label = labels.get(key);
    if (label === undefined) {
      label = dateFormat({ month: 'long', ...(d.getFullYear() === year ? {} : { year: 'numeric' }) }).format(d);
      labels.set(key, label);
    }
    return label;
  };
}

export function greeting(d = new Date()): string {
  const h = d.getHours();
  if (h < 5) return 'Working late';
  if (h < 12) return 'Good morning';
  if (h >= 12 && h < 18) return 'Good afternoon';
  return 'Good evening';
}

export function initialOf(text: string | null | undefined): string {
  const t = (text ?? '').trim();
  return t ? t[0].toUpperCase() : 'K';
}

export function readingMinutes(words: number): number {
  return Math.max(1, Math.round(words / 230));
}

export function fullDate(ts: number): string {
  return dateFormat({ weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(
    new Date(ts),
  );
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  // Compare the rounded value, so "1024 KB" shows as "1.0 MB".
  const kb = (bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0);
  if (Number(kb) < 1024) return `${kb} KB`;
  const mb = (bytes / 1024 ** 2).toFixed(1);
  if (Number(mb) < 1024) return `${mb} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/** Text to match as it is inside a RegExp. */
export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function todayIso(d = new Date()): string {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

export function wordCount(md: string): number {
  const text = md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\]\([^)\s]*(?:\s+"[^"]*")?\)/g, '] ')
    .replace(/<?\b(?:https?:\/\/|mailto:)[^\s<>]+>?/gi, ' link ')
    // List markers and a ticked box's "x" aren't words.
    .replace(/^[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\](?=[ \t]|$))?)?/gm, ' ')
    .replace(/[#>*_`~=[\]()|-]/g, ' ');
  // Combining marks (Hindi, Arabic vowels, separate accents) belong to their word.
  const word = /[\p{L}\p{N}][\p{L}\p{N}\p{M}'’]*/gu;
  let n = 0;
  while (word.exec(text)) n++;
  return n;
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** Tabs showing a decrypted file, which would go on showing it after Lumen locks. */
const fileTabs = new Set<Window>();

/** From a click: a tab cut off from Lumen, but closed along with the device's key (vault.ts). */
export function openFileTab(url = 'about:blank'): Window | null {
  const tab = window.open(url, '_blank');
  if (tab) {
    tab.opener = null;
    fileTabs.add(tab);
  }
  return tab;
}

// shortcut: a tab opened before this page last reloaded isn't known here and stays open (docs/security.md says so); track them in the service worker if that matters.
export function closeFileTabs() {
  fileTabs.forEach((tab) => tab.close());
  fileTabs.clear();
}

export function isMac(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

export const modKey = () => (isMac() ? '⌘' : 'Ctrl');
export const altKey = () => (isMac() ? '⌥' : 'Alt');

/** Plain-file-system-safe name. */
export function safeName(name: string, fallback = 'Untitled'): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|#^[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  // Names made only of dots ("..") would act as path steps inside a backup .zip.
  return cleaned && !/^\.+$/.test(cleaned) ? cleaned : fallback;
}

export { uploadSafeName } from '../../shared/fileName';

/** Search snippet (with \u0001 / \u0002 match markers) as safe HTML without Markdown punctuation. */
// Quote markers, callout [!kind], heading or list marker, task box; each part has a distinct first char.
const LINE_START = /^[ \t]*(?:>[ \t]*)*(?:\[![^\]\n]*\][+-]?[ \t]*)?(?:(?:#{1,6}|[-*+]|\d{1,9}[.)])[ \t]+)?(?:\[[ xX]\](?:[ \t]+|$))?/gm;

export function snippetToHtml(snippet: string): string {
  // Formulas as readable text, as in note-list previews ("e^(iπ)"), unless a match is marked inside one.
  const tex = (s: string) => (/[\u0001\u0002]/.test(s) ? s : texToText(s));
  const plain = snippet
    .replace(/\$\$([^$]+?)\$\$/g, (_m, t: string) => ` ${tex(t)} `)
    .replace(/(^|[^\\$\w])\$(?=\S)([^$\n]*?\S)\$(?![\w$])/g, (_m, before: string, t: string) => `${before}${tex(t)}`)
    // Line breaks are kept until the end, so these work per line; a mid-line start begins with "…".
    .replace(/^[ \t]*\|[ \t|:-]+$/gm, '')
    .replace(/^(?:[ \t]*\|.*|.*\|[ \t]*…?)$/gm, (row) => row.replace(/\\\|/g, '\u0000').replace(/\|/g, ' ').replace(/\u0000/g, '|'))
    // A code fence's own line ("```ts") says nothing; the code inside can be what matched.
    .replace(/^[ \t]*(?:>[ \t]*)*(?:`{3,}|~{3,}).*$/gm, '')
    .replace(LINE_START, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[\[([^\]|#]*)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g, (_m, a: string, b?: string) => b || a)
    .replace(/(\*\*|__|~~|==|`{1,3})/g, '')
    // Single-star or underscore emphasis around words, not a star or underscore used as text.
    .replace(/(^|[\s(\u0001])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?\u0002]|$)/gm, '$1$2')
    // Headings in snippets made before line breaks were kept.
    .replace(/(^|\s)#{1,6}\s+/g, '$1')
    // Backslash escapes, last: "\*" stays a star.
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return escapeHtml(plain).replace(/\u0001/g, '<mark>').replace(/\u0002/g, '</mark>');
}

export function noteTitle(title: string | undefined | null): string {
  return title && title.trim() ? title : 'Untitled';
}

/** A task's dates as they're written in a note: "due:2026-11-20" or "📅 2026-11-20", and ✅ or done: the same. */
const TASK_DATE = /(📅️?|✅️?|\b(?:due|done):)[ \t]*(\d{4})-(\d{2})-(\d{2})\b/gu;

/** A note's preview without a leading repeat of its title, its tasks' dates in words ("due Nov 20"); done at display so existing notes benefit too. */
export function previewOf(title: string | undefined | null, excerpt: string | undefined | null): string {
  return withoutTitle(title, excerpt).replace(TASK_DATE, (written, field: string, y: string, m: string, d: string) => {
    const date = new Date(Number(y), Number(m) - 1, Number(d));
    // Not a day on the calendar (2026-02-30): as written, so it can be put right.
    if (todayIso(date) !== `${y}-${m}-${d}`) return written;
    const thisYear = date.getFullYear() === new Date().getFullYear();
    return `${field.replace(':', '')} ${dateFormat({ month: 'short', day: 'numeric', ...(thisYear ? {} : { year: 'numeric' }) }).format(date)}`;
  });
}

function withoutTitle(title: string | undefined | null, excerpt: string | undefined | null): string {
  const text = excerpt ?? '';
  const t = (title ?? '').trim();
  if (!t || text.length < t.length) return text;
  if (titleCollator.compare(text.slice(0, t.length), t) !== 0) return text;
  const rest = text.slice(t.length);
  // Only a whole title: "Plan" doesn't come off "Planning the week".
  if (rest && !/^[\s.:,;!?\-–—]/.test(rest)) return text;
  return rest.replace(/^[\s.:,;!?\-–—]+/, '');
}
