import { useId, useMemo, useRef, useState } from 'react';
import { Hash, X } from 'lucide-react';
import { cleanTags } from '../../shared/noteText';
import { setFilter, useApp } from '../lib/store';
import { tagCounts } from '../lib/titles';

/** Enter (or another key) that's part of composing text with an input method (Chinese, Japanese, Korean). */
const composing = (e: React.KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;

interface Props {
  tags: string[];
  onChange: (tags: string[]) => void;
  readOnly?: boolean;
}

export function TagEditor({ tags, onChange, readOnly }: Props) {
  const [draft, setDraft] = useState('');
  const [focused, setFocused] = useState(false);
  // The suggestion picked with the arrow keys (-1: none), which Enter adds.
  const [active, setActive] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);
  const listId = useId();
  const notes = useApp((s) => s.notes);

  const allTags = useMemo(() => [...tagCounts(notes)].sort((a, b) => b.count - a.count).map((t) => t.tag), [notes]);

  const lower = new Set(tags.map((t) => t.toLowerCase()));
  const q = draft.trim().replace(/^#/, '').toLowerCase();
  const suggestions = focused
    ? allTags
        .filter((t) => !lower.has(t.toLowerCase()) && (!q || t.toLowerCase().includes(q)))
        // Those starting with what's typed before those only containing it (each still by use).
        .sort((a, b) => (q ? Number(b.toLowerCase().startsWith(q)) - Number(a.toLowerCase().startsWith(q)) : 0))
        .slice(0, 6)
    : [];

  /** Adds each of `raw` (one tag, or several pasted with commas or on lines of their own). */
  const add = (...raw: string[]) => {
    setDraft('');
    setActive(-1);
    // Cleaned as every tag is ("# job" is "job"), so what's shown is what's saved.
    const fresh = cleanTags(raw).filter((t) => !lower.has(t.toLowerCase()));
    if (fresh.length) onChange([...tags, ...fresh]);
  };
  const activeId = active >= 0 && active < suggestions.length ? `${listId}-${active}` : undefined;

  if (readOnly && !tags.length) return null;

  return (
    <div className="tags-row">
      {tags.map((t) => (
        <span key={t} className="tag">
          <button type="button" className="tag-open" aria-label={`${t}: show notes with this tag`} onClick={() => setFilter({ kind: 'tag', tag: t })}>
            <Hash size={12} aria-hidden="true" />
            {t}
          </button>
          {!readOnly && (
            <button type="button" className="tag-remove" aria-label={`Remove tag ${t}`} onClick={() => onChange(tags.filter((x) => x !== t))}>
              <X size={12} />
            </button>
          )}
        </span>
      ))}
      {!readOnly && (
        <span className="tag-input-wrap">
          <input
            ref={inputRef}
            className="tag-input"
            name="note-tag"
            value={draft}
            placeholder={tags.length ? 'Add tag' : 'Add tags'}
            aria-label="Add tag"
            // Without a hint, Android turns Enter into "next field" and no key reaches the page.
            enterKeyHint="done"
            autoCapitalize="none"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={suggestions.length > 0}
            aria-controls={suggestions.length > 0 ? listId : undefined}
            aria-activedescendant={activeId}
            onChange={(e) => {
              const v = e.target.value;
              // A comma or a line break ends a tag: typed at the end, or pasted with several tags at once.
              const parts = v.split(/[,\n]/);
              if (parts.length > 1) {
                const rest = parts.pop()!;
                add(...parts);
                setDraft(rest.trimStart());
              } else {
                setDraft(v);
                setActive(-1);
              }
            }}
            onPaste={(e) => {
              // Tags on lines of their own (copied from a list): a one-line box would run them together.
              const text = e.clipboardData.getData('text/plain');
              if (!/[,\r\n]/.test(text)) return;
              e.preventDefault();
              const parts = `${draft}${text}`.split(/[,\r\n]/);
              const rest = parts.pop()!;
              add(...parts);
              setDraft(rest.trimStart());
            }}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setTimeout(() => setFocused(false), 150);
              // Escape drops what was typed; leaving the box any other way keeps it as a tag.
              if (cancelled.current) cancelled.current = false;
              else if (draft.trim()) add(draft);
            }}
            onKeyDown={(e) => {
              // Enter that picks a word while typing Chinese, Japanese or Korean belongs to the input method.
              if (composing(e)) return;
              if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && suggestions.length) {
                e.preventDefault();
                const step = e.key === 'ArrowDown' ? 1 : -1;
                setActive((a) => Math.max(-1, Math.min(suggestions.length - 1, a + step)));
              } else if (e.key === 'Enter' && activeId) {
                e.preventDefault();
                add(suggestions[active]);
              } else if (e.key === 'Enter' || e.key === 'Tab') {
                if (draft.trim()) {
                  e.preventDefault();
                  add(draft);
                }
              } else if (e.key === 'Backspace' && !draft && tags.length && !e.repeat) {
                // Not on key repeat: holding Backspace to clear the box would then take every tag with it.
                onChange(tags.slice(0, -1));
              } else if (e.key === 'Escape') {
                cancelled.current = true;
                setDraft('');
                inputRef.current?.blur();
              }
            }}
          />
          {suggestions.length > 0 && (
            <span className="tag-suggest" role="listbox" id={listId} aria-label="Tags in use">
              {suggestions.map((s, i) => (
                <button
                  key={s}
                  id={`${listId}-${i}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={i === active}
                  className={i === active ? 'is-active' : undefined}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    add(s);
                    inputRef.current?.focus();
                  }}
                >
                  #{s}
                </button>
              ))}
            </span>
          )}
        </span>
      )}
    </div>
  );
}
