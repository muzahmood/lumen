/**
 * Searching notes, from the list's search box and Ctrl/⌘ K (the query language is in searchQuery.ts),
 * on this device: the server can't read them.
 */
import { currentCodec } from './api';
import { isJournalEntry, isTemplate, journalFolderId } from './journal';
import { hasWordStart, isEmpty, loose, noteFilter, parseQuery, type ParsedQuery } from './searchQuery';
import { useApp } from './store';
import type { NoteMeta, SearchHit } from './types';

const hitOf = (n: NoteMeta): SearchHit => ({ id: n.id, title: n.title, folder_id: n.folder_id, updated_at: n.updated_at, tags: n.tags, snippet: n.excerpt });

/**
 * When the notes' text can't be had (locked, or the search failed), and for the trash: the notes `keep` lets
 * through, newest first, searched in the titles, tags and previews the note list has. A word matches the
 * start of a word, as the full search does.
 */
function onDevice(query: ParsedQuery, keep: (n: NoteMeta) => boolean, limit: number): SearchHit[] {
  return Object.values(useApp.getState().notes)
    .filter(keep)
    .sort((a, b) => b.updated_at - a.updated_at)
    .filter((n) => {
      const text = loose(`${n.title} ${n.tags.join(' ')} ${n.excerpt}`).replace(/\s+/g, ' ');
      return [...query.words, ...query.phrases].every((w) => hasWordStart(text, loose(w))) && !query.without.some((w) => hasWordStart(text, loose(w)));
    })
    .slice(0, limit)
    .map(hitOf);
}

export async function searchNotes(
  q: string,
  opts: { signal?: AbortSignal; limit?: number; trash?: boolean } = {},
): Promise<SearchHit[]> {
  const query = parseQuery(q);
  if (isEmpty(query)) return [];
  const limit = opts.limit ?? 40;
  const { folders } = useApp.getState();
  const journal = journalFolderId();
  const filter = noteFilter(query, { folders, isJournal: (n) => isJournalEntry(n, journal), isTemplate: (n) => isTemplate(n, folders) });
  if (opts.trash) return onDevice(query, (n) => !!n.deleted_at && filter(n), limit);
  const keep = (n: NoteMeta) => !n.deleted_at && filter(n);

  const codec = currentCodec();
  if (!codec) return onDevice(query, keep, limit);
  return codec.search(query, limit, opts.signal, keep).catch((err) => {
    if ((err as Error).name === 'AbortError') throw err;
    return onDevice(query, keep, limit);
  });
}
