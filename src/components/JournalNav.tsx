import { useMemo } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { isJournalEntry, journalEntries, journalFolderId, openJournal } from '../lib/journal';
import { promptDialog, useApp } from '../lib/store';
import { parseIsoDate } from '../lib/templateText';
import type { NoteMeta } from '../lib/types';
import { dateFormat, todayIso } from '../lib/utils';

// With formatters kept from one call to the next (toLocaleDateString with options makes a new one each time).
const dated = (iso: string, opts: Intl.DateTimeFormatOptions) => {
  const d = parseIsoDate(iso);
  return d ? dateFormat(opts).format(d) : iso;
};
const short = (iso: string) => dated(iso, { month: 'short', day: 'numeric' });
const long = (iso: string) => dated(iso, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

/** Above a journal entry: the entries before and after it, and any other day to open (or start). */
export function JournalNav({ note }: { note: NoteMeta }) {
  const notes = useApp((s) => s.notes);
  const folders = useApp((s) => s.folders);
  // Drawn again when the date moves on: "Today" is then the next day.
  useApp((s) => s.day);
  // Recomputed when notes or folders change (the functions read them from the store); every entry's
  // date only for a note that is one (most aren't, and that means reading the whole note list).
  const { entry, dates } = useMemo(() => {
    const isEntry = isJournalEntry(note, journalFolderId());
    return { entry: isEntry, dates: isEntry ? [...journalEntries().keys()].sort() : [] };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note, notes, folders]);
  if (!entry) return null;

  const date = note.title.trim();
  const today = todayIso(new Date());
  const i = dates.indexOf(date);
  const prev = i > 0 ? dates[i - 1] : undefined;
  const next = i >= 0 && i < dates.length - 1 ? dates[i + 1] : undefined;
  // Past the last entry, "next" goes to today (and starts it).
  const forward = next ?? (date < today ? today : undefined);
  const pick = () =>
    void promptDialog({ title: 'Pick a date', date: true, initial: date, confirmLabel: 'Open' }).then((picked) => {
      if (picked && /^\d{4}-\d{2}-\d{2}$/.test(picked)) void openJournal(picked);
    });

  return (
    <div className="journal-nav">
      <button type="button" className="journal-step" disabled={!prev} onClick={() => prev && void openJournal(prev)} aria-label={prev ? `${short(prev)}: previous entry, ${long(prev)}` : 'No earlier entry'}>
        <ChevronLeft size={15} aria-hidden="true" />
        {prev && <span>{short(prev)}</span>}
      </button>
      <button type="button" className="journal-date" aria-label={`${long(date)}: pick a date`} data-tip="Pick a date" onClick={pick}>
        <CalendarDays size={14} aria-hidden="true" />
        <span>{long(date)}</span>
      </button>
      <button
        type="button"
        className="journal-step"
        disabled={!forward}
        onClick={() => forward && void openJournal(forward)}
        aria-label={forward ? `${next ? `${short(next)}: next entry` : 'Today'}, ${long(forward)}` : 'No later entry'}
      >
        {forward && <span>{next ? short(next) : 'Today'}</span>}
        <ChevronRight size={15} aria-hidden="true" />
      </button>
    </div>
  );
}
