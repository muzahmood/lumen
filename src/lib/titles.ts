import type { NoteMeta } from './types';

const indexes = new WeakMap<Record<string, NoteMeta>, Map<string, string>>();
const recent = new WeakMap<Record<string, NoteMeta>, Array<{ id: string; title: string }>>();
const tagUsage = new WeakMap<Record<string, NoteMeta>, ReadonlyArray<{ tag: string; count: number }>>();

/** Whether `tag` is `top` or a tag under it (work/clients is under work). */
export const isUnder = (tag: string, top: string) => `${tag.toLowerCase()}/`.startsWith(`${top.toLowerCase()}/`);

/** Whether a note has the tag or one under it: what a tag's list, count and search all mean. */
export function hasTag(note: NoteMeta, tag: string): boolean {
  return note.tags.some((t) => isUnder(t, tag));
}

/**
 * Every tag in use (the trash left out) with how many notes hasTag finds for it, in any case: "Work" and
 * "work" are one tag, named as first seen. Worked out once per note list; each caller sorts a copy its own way.
 */
export function tagCounts(notes: Record<string, NoteMeta>): ReadonlyArray<{ tag: string; count: number }> {
  let list = tagUsage.get(notes);
  if (!list) {
    const names = new Map<string, string>();
    const counts = new Map<string, number>();
    for (const n of Object.values(notes)) {
      if (n.deleted_at) continue;
      // Each once, however many of the note's tags are under it.
      const on = new Set<string>();
      for (const t of n.tags) {
        const key = t.toLowerCase();
        if (!names.has(key)) names.set(key, t);
        for (let end = key.length; end > 0; end = key.lastIndexOf('/', end - 1)) on.add(key.slice(0, end));
      }
      for (const key of on) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    list = [...names].map(([key, tag]) => ({ tag, count: counts.get(key)! }));
    tagUsage.set(notes, list);
  }
  return list;
}

/**
 * Every note's title, the most recently edited first (trash and untitled left out): what [[ offers as
 * you type, worked out once per note list rather than sorted again on every keystroke.
 */
export function titlesByRecent(notes: Record<string, NoteMeta>): Array<{ id: string; title: string }> {
  let list = recent.get(notes);
  if (!list) {
    list = Object.values(notes)
      .filter((n) => !n.deleted_at && n.title.trim())
      .sort((a, b) => b.updated_at - a.updated_at)
      .map((n) => ({ id: n.id, title: n.title }));
    recent.set(notes, list);
  }
  return list;
}

/**
 * Note titles (trimmed, lower case) to note ids, for [[links]]. With two notes of one title, the one
 * edited last: the same note wherever a link is followed from (the editor, reading view, a preview).
 * Worked out in one pass, once per note list (the store makes a new one on every change).
 */
export function titleIndex(notes: Record<string, NoteMeta>): Map<string, string> {
  const known = indexes.get(notes);
  if (known) return known;
  const map = new Map<string, string>();
  const edited = new Map<string, number>();
  for (const n of Object.values(notes)) {
    if (n.deleted_at) continue;
    const key = n.title.trim().toLowerCase();
    if (!key) continue;
    const at = edited.get(key);
    // Ties keep the first one listed.
    if (at === undefined || n.updated_at > at) {
      map.set(key, n.id);
      edited.set(key, n.updated_at);
    }
  }
  indexes.set(notes, map);
  return map;
}
