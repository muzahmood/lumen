// @vitest-environment jsdom
/**
 * Editor commands (src/lib/editorCommands.ts) beyond editorCommands.test.ts: several lines at once,
 * nested lists, quotes and callouts, Windows line endings, the last line, and the toolbar's wrap and
 * list buttons.
 */
import { EditorSelection, EditorState, type SelectionRange, type TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { describe, expect, it, vi } from 'vitest';
import { renderMarkdown } from '../../src/lib/markdown';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { ensureSyntaxTree } from '@codemirror/language';
import {
  insertBlock,
  insertCodeBlock,
  insertFootnote,
  insertLink,
  insertTable,
  indentListItem,
  moveTableCell,
  setHeading,
  toggleLinePrefix,
  toggleTask,
  toggleWrap,
} from '../../src/lib/editorCommands';

/** Just enough of an editor for the commands: its state, and applying a change. */
function editor(doc: string, ...ranges: Array<[number, number?]>) {
  const selection = ranges.length
    ? EditorSelection.create(ranges.map(([a, b]) => EditorSelection.range(a, b ?? a)))
    : EditorSelection.single(0);
  const view = {
    state: EditorState.create({ doc, selection, extensions: [EditorState.allowMultipleSelections.of(true), markdown({ base: markdownLanguage })] }),
    dispatch(...specs: TransactionSpec[]) {
      view.state = view.state.update(...specs).state;
    },
    focus() {},
  };
  return {
    view: view as unknown as EditorView,
    text: () => view.state.doc.toString(),
    selected: () => view.state.selection.ranges.map((r: SelectionRange) => view.state.sliceDoc(r.from, r.to)),
    head: () => view.state.selection.main.head,
  };
}

/** The whole document selected. */
const all = (doc: string) => editor(doc, [0, doc.length]);

describe('Ctrl/⌘ Enter on several lines', () => {
  it('makes each selected line a task, keeping indents and quotes', () => {
    const e = all('call Sam\n  - nested bullet\n> quoted line\n> 3. numbered in a quote');
    toggleTask(e.view);
    expect(e.text()).toBe('- [ ] call Sam\n  - [ ] nested bullet\n> - [ ] quoted line\n> - [ ] numbered in a quote');
  });

  it('ticks tasks on the last line of a note with no line break after it', () => {
    const e = editor('intro\n- [ ] last', [8]);
    toggleTask(e.view);
    expect(e.text()).toBe('intro\n- [x] last');
  });

  it('dates tasks with a due date, and brings each repeating one back above it', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 20, 12) });
    try {
      const e = all('- [ ] a 🔁 every week 📅 2026-11-20\n- [ ] b 📅 2026-11-22');
      toggleTask(e.view);
      expect(e.text()).toBe('- [ ] a 🔁 every week 📅 2026-11-27\n- [x] a 🔁 every week 📅 2026-11-20 ✅ 2026-11-20\n- [x] b 📅 2026-11-22 ✅ 2026-11-20');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ticks a task with extra spaces after its marker, as the Tasks view reads it, without adding a second box', () => {
    const e = editor('-  [ ] buy milk', [10]);
    toggleTask(e.view);
    expect(e.text()).toBe('-  [x] buy milk');
  });

  it('works on each line of several separate selections', () => {
    const e = editor('- [ ] a\nb\n- [ ] c', [2], [16]);
    toggleTask(e.view);
    expect(e.text()).toBe('- [x] a\nb\n- [x] c');
  });

  it('acts on the lines of a note written with Windows line endings, leaving no stray \\r', () => {
    const e = editor('- [ ] one\r\n- [ ] two\r\n', [12]);
    toggleTask(e.view);
    expect(e.text()).toBe('- [ ] one\n- [x] two\n');
  });

  it('leaves the next line alone when a selection ends at its very start', () => {
    const e = editor('Plans\nNotes', [0, 6]);
    setHeading(e.view, 1);
    expect(e.text()).toBe('# Plans\nNotes');
    const t = editor('call Sam\nbuy milk', [0, 9]);
    toggleTask(t.view);
    expect(t.text()).toBe('- [ ] call Sam\nbuy milk');
  });
});

describe('Ctrl/⌘ Alt and a digit on several lines', () => {
  it('makes every selected line that heading, stripping list markers', () => {
    const e = all('One\n- Two\n3. Three\n- [x] Four');
    setHeading(e.view, 3);
    expect(e.text()).toBe('### One\n### Two\n### Three\n### Four');
    setHeading(e.view, 0);
    expect(e.text()).toBe('One\nTwo\nThree\nFour');
  });

  it('turns plain text back to plain text without touching it', () => {
    const e = all('- [ ] task\n> quote\nplain');
    setHeading(e.view, 0);
    expect(e.text()).toBe('- [ ] task\n> quote\nplain');
  });

  it('makes every line the heading even when one of them already is', () => {
    const e = all('## Already\nNot yet');
    setHeading(e.view, 2);
    expect(e.text()).toBe('## Already\n## Not yet');
  });

  it('keeps a line inside its quote or callout', () => {
    const e = editor('> [!note] Plan\n> Next steps', [17]);
    setHeading(e.view, 2);
    expect(e.text()).toBe('> [!note] Plan\n> ## Next steps');
  });
});

describe('wrapping a selection (bold, italic, highlight, code)', () => {
  it('wraps, and unwraps from inside or outside the markers', () => {
    const e = editor('make this bold', [5, 9]);
    toggleWrap(e.view, '**');
    expect(e.text()).toBe('make **this** bold');
    expect(e.selected()).toEqual(['this']);
    toggleWrap(e.view, '**');
    expect(e.text()).toBe('make this bold');
    const outer = editor('make **this** bold', [5, 13]);
    toggleWrap(outer.view, '**');
    expect(outer.text()).toBe('make this bold');
    expect(outer.selected()).toEqual(['this']);
  });

  it('inserts a placeholder to type over when nothing is selected', () => {
    const e = editor('x ', [2]);
    toggleWrap(e.view, '==');
    expect(e.text()).toBe('x ==text==');
    expect(e.selected()).toEqual(['text']);
    const code = editor('', [0]);
    toggleWrap(code.view, '`', '`', 'code');
    expect(code.text()).toBe('`code`');
    expect(code.selected()).toEqual(['code']);
  });

  it('formats the word the cursor touches, leaving the cursor at its letter', () => {
    const e = editor('one two three', [5]);
    toggleWrap(e.view, '**');
    expect(e.text()).toBe('one **two** three');
    expect(e.head()).toBe(7);
    toggleWrap(e.view, '**');
    expect(e.text()).toBe('one two three');
    expect(e.head()).toBe(5);
    const end = editor('one two', [7]);
    toggleWrap(end.view, '==');
    expect(end.text()).toBe('one ==two==');
    expect(end.head()).toBe(11);
    toggleWrap(end.view, '==');
    expect(end.text()).toBe('one two');
  });

  it('steps out of the markers at the end of what was typed in them, so the rest is plain', () => {
    const e = editor('', [0]);
    toggleWrap(e.view, '**');
    e.view.dispatch({ changes: { from: 2, to: 6, insert: 'hello' }, selection: { anchor: 7 } });
    toggleWrap(e.view, '**');
    expect(e.text()).toBe('**hello**');
    expect(e.head()).toBe(9);
  });

  it('takes the markers off when the cursor is inside several words in them', () => {
    const cases: Array<[string, string, string]> = [
      ['a **one two three** b', '**', 'a one two three b'],
      ['a *one two* b', '*', 'a one two b'],
      ['a ~~one two~~ b', '~~', 'a one two b'],
      ['a ==one two== b ==c==', '==', 'a one two b ==c=='],
      ['a ***one two*** b', '*', 'a **one two** b'],
    ];
    for (const [doc, marker, want] of cases) {
      const e = editor(doc, [doc.indexOf('one') + 5]);
      toggleWrap(e.view, marker);
      expect(e.text()).toBe(want);
    }
  });

  it('wraps each of several selections', () => {
    const e = editor('one two three', [0, 3], [8, 13]);
    toggleWrap(e.view, '*');
    expect(e.text()).toBe('*one* two *three*');
    expect(e.selected()).toEqual(['one', 'three']);
  });

  it('makes a bold word bold italic with Ctrl/⌘ I, rather than italic only', () => {
    const inside = editor('a **bold** word', [4, 8]);
    toggleWrap(inside.view, '*');
    expect(inside.text()).toBe('a ***bold*** word');
    const whole = editor('a **bold** word', [2, 10]);
    toggleWrap(whole.view, '*');
    expect(whole.text()).toBe('a ***bold*** word');
  });
});

describe('the toolbar’s list buttons', () => {
  it('number the selected lines in order, keeping quotes and indents', () => {
    const e = all('first\n> second\n  third');
    toggleLinePrefix(e.view, 'number');
    expect(e.text()).toBe('1. first\n> 2. second\n  3. third');
    toggleLinePrefix(e.view, 'number');
    expect(e.text()).toBe('first\n> second\n  third');
  });

  it('turn one kind of list into another', () => {
    // Every selected line becomes a bullet (the one that was already stays one).
    const e = all('- a\n1. b\n- [x] c');
    toggleLinePrefix(e.view, 'bullet');
    expect(e.text()).toBe('- a\n- b\n- c');
    const t = all('- a\n1) b');
    toggleLinePrefix(t.view, 'task');
    expect(t.text()).toBe('- [ ] a\n- [ ] b');
  });

  it('quote and unquote lines', () => {
    const e = all('a\nb');
    toggleLinePrefix(e.view, 'quote');
    expect(e.text()).toBe('> a\n> b');
    toggleLinePrefix(e.view, 'quote');
    expect(e.text()).toBe('a\nb');
  });

  it('leave the cursor after the marker on an empty line or at a line’s start, ready to type', () => {
    for (const [kind, marker] of [['bullet', '- '], ['task', '- [ ] '], ['number', '1. '], ['quote', '> ']] as const) {
      const empty = editor('above\n', [6]);
      toggleLinePrefix(empty.view, kind);
      expect(empty.text()).toBe(`above\n${marker}`);
      expect(empty.head()).toBe(6 + marker.length);
      const start = editor('milk', [0]);
      toggleLinePrefix(start.view, kind);
      expect(start.text()).toBe(`${marker}milk`);
      expect(start.head()).toBe(marker.length);
    }
    // Ctrl/⌘ Enter on an empty line makes a task the same way.
    const e = editor('', [0]);
    toggleTask(e.view);
    expect(e.head()).toBe('- [ ] '.length);
  });

  it('extend a list to the selected lines that aren’t in it yet', () => {
    const e = all('1. first\n2. second\nthird');
    toggleLinePrefix(e.view, 'number');
    expect(e.text()).toBe('1. first\n2. second\n3. third');
    const b = all('- a\nb');
    toggleLinePrefix(b.view, 'bullet');
    expect(b.text()).toBe('- a\n- b');
  });
});

describe('inserting blocks', () => {
  it('puts a block on its own lines with a blank line around it', () => {
    const mid = editor('Para one\nmore', [3]);
    insertBlock(mid.view, '---');
    expect(mid.text()).toBe('Para one\n\n---\n\nmore');
    const blank = editor('Para\n\n\n\nNext', [6]);
    insertBlock(blank.view, '---');
    expect(blank.text()).toBe('Para\n\n---\n\nNext');
    const start = editor('', [0]);
    insertBlock(start.view, '---');
    expect(start.text()).toBe('---\n');
  });

  it('makes a table with the first header selected to type over', () => {
    const e = editor('', [0]);
    insertTable(e.view);
    expect(e.text()).toBe('| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n|     |     |     |\n|     |     |     |\n');
    expect(e.selected()).toEqual(['Column 1']);
  });

  it('makes code inline for one line and a fenced block for several', () => {
    const one = editor('call foo() now', [5, 10]);
    insertCodeBlock(one.view);
    expect(one.text()).toBe('call `foo()` now');
    const many = editor('a = 1\nb = 2', [0, 11]);
    insertCodeBlock(many.view);
    expect(many.text()).toBe('```\na = 1\nb = 2\n```');
    // Its fences on lines of their own, wherever in its lines the selection starts and ends.
    const part = editor('hello a = 1\nb = 2 line\nafter', [6, 17]);
    insertCodeBlock(part.view);
    expect(part.text()).toBe('```\nhello a = 1\nb = 2 line\n```\nafter');
    const whole = editor('a = 1\nb = 2\nafter', [0, 12]);
    insertCodeBlock(whole.view);
    expect(whole.text()).toBe('```\na = 1\nb = 2\n```\nafter');
    const empty = editor('Text', [4]);
    insertCodeBlock(empty.view);
    expect(empty.text()).toBe('Text\n\n```\n\n```\n');
    expect(empty.head()).toBe('Text\n\n```\n'.length);
  });

  it('numbers footnotes after the ones already used, with the note at the end', () => {
    const e = editor('Claim[^1] and more.\n\n[^1]: Source.', [18]);
    insertFootnote(e.view);
    expect(e.text()).toBe('Claim[^1] and more[^2].\n\n[^1]: Source.\n\n[^2]: ');
    expect(e.head()).toBe(e.text().length);
  });

  it('makes links from a selected address or selected words', () => {
    const url = editor('see https://example.com', [4, 23]);
    insertLink(url.view);
    expect(url.text()).toBe('see [link text](https://example.com)');
    expect(url.selected()).toEqual(['link text']);
    const words = editor('see the docs', [8, 12]);
    insertLink(words.view);
    expect(words.text()).toBe('see the [docs](https://)');
    expect(words.selected()).toEqual(['https://']);
  });
});

describe('Tab in a table', () => {
  const TABLE = '| Name | Qty |\n| --- | --- |\n| tea | 2 |\n| milk |  |';
  /** The cursor at `marker`'s first character in TABLE (or after it, with `after`). */
  const at = (marker: string, after = false) => {
    const i = TABLE.indexOf(marker);
    return editor(TABLE, [after ? i + marker.length : i]);
  };
  const lineAndCol = (e: ReturnType<typeof editor>) => {
    const line = e.view.state.doc.lineAt(e.head());
    return [line.number, e.head() - line.from];
  };

  it('moves to the next cell, the end of its text, row after row past the delimiter row', () => {
    const e = at('Name');
    expect(moveTableCell(e.view, 1)).toBe(true);
    expect(lineAndCol(e)).toEqual([1, '| Name | Qty'.length]);
    moveTableCell(e.view, 1);
    expect(lineAndCol(e)).toEqual([3, '| tea'.length]);
    moveTableCell(e.view, 1);
    moveTableCell(e.view, 1);
    expect(lineAndCol(e)).toEqual([4, '| milk'.length]);
    // An empty cell: inside it, past one space.
    moveTableCell(e.view, 1);
    expect(lineAndCol(e)).toEqual([4, '| milk | '.length]);
    expect(e.text()).toBe(TABLE);
  });

  it('adds a row from the last cell, and lands in its first cell', () => {
    const e = at('|  |', true);
    moveTableCell(e.view, 1);
    expect(e.text()).toBe(`${TABLE}\n|  |  |`);
    expect(lineAndCol(e)).toEqual([5, 2]);
  });

  it('goes back with Shift Tab, to the end of the row above, and stays put in the first cell', () => {
    const e = at('tea');
    moveTableCell(e.view, -1);
    expect(lineAndCol(e)).toEqual([1, '| Name | Qty'.length]);
    moveTableCell(e.view, -1);
    moveTableCell(e.view, -1);
    expect(lineAndCol(e)).toEqual([1, '| Name'.length]);
    expect(moveTableCell(e.view, -1)).toBe(true);
    expect(e.text()).toBe(TABLE);
  });

  it('leaves Tab to indenting outside a table, in a code block, and with several cursors', () => {
    expect(moveTableCell(editor('- item', [3]).view, 1)).toBe(false);
    const code = '```\n| a | b |\n|---|---|\n```';
    expect(moveTableCell(editor(code, [code.indexOf('a')]).view, 1)).toBe(false);
    expect(moveTableCell(editor(TABLE, [2], [TABLE.indexOf('tea')]).view, 1)).toBe(false);
  });
});

describe('Tab on a list item', () => {
  it('nests it under the item above as far as that item’s text starts, so it reads as nested', () => {
    const doc = '1. first\n2. second\n- a\n- b';
    const numbered = editor(doc, [doc.indexOf('second')]);
    expect(indentListItem(numbered.view, 1)).toBe(true);
    // The first of a new, deeper numbered list is numbered 1: only then does it read as a list there.
    expect(numbered.text()).toBe('1. first\n   1. second\n- a\n- b');
    const shown = document.createElement('div');
    shown.innerHTML = renderMarkdown(numbered.text());
    expect(shown.querySelector('ol > li > ol > li')?.textContent).toBe('second');
    const wide = editor('10. ten\n11. eleven', ['10. ten\n11. el'.length]);
    indentListItem(wide.view, 1);
    expect(wide.text()).toBe('10. ten\n    1. eleven');
    // A later one under it keeps its number.
    const later = editor('1. a\n   1. b\n2. c', ['1. a\n   1. b\n2. '.length]);
    indentListItem(later.view, 1);
    expect(later.text()).toBe('1. a\n   1. b\n   2. c');
    const bullets = editor(doc, [doc.indexOf('- b') + 2]);
    indentListItem(bullets.view, 1);
    expect(bullets.text()).toBe('1. first\n2. second\n- a\n  - b');
    // The cursor stays on the same text.
    expect(bullets.view.state.sliceDoc(bullets.head(), bullets.head() + 1)).toBe('b');
  });

  it('brings a nested item back out to its parent’s place with Shift Tab', () => {
    const doc = '1. first\n   - inner\n     - deeper';
    const e = editor(doc, [doc.indexOf('deeper')]);
    expect(indentListItem(e.view, -1)).toBe(true);
    expect(e.text()).toBe('1. first\n   - inner\n   - deeper');
    indentListItem(e.view, -1);
    expect(e.text()).toBe('1. first\n   - inner\n- deeper');
  });

  it('leaves Tab to indenting as usual on a first item, outside a list, or across several lines', () => {
    expect(indentListItem(editor('- only', [3]).view, 1)).toBe(false);
    expect(indentListItem(editor('plain text', [3]).view, 1)).toBe(false);
    expect(indentListItem(editor('- a\n- b', [0, 7]).view, 1)).toBe(false);
  });
});

describe('Ctrl/⌘ Enter keeping the cursor’s place', () => {
  it('dates a task without moving the cursor along its line', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 20, 12) });
    try {
      const doc = '- [ ] call Sam due:2026-11-20';
      const e = editor(doc, [doc.indexOf('Sam')]);
      toggleTask(e.view);
      expect(e.text()).toBe('- [x] call Sam due:2026-11-20 ✅ 2026-11-20');
      expect(e.view.state.sliceDoc(e.head(), e.head() + 3)).toBe('Sam');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the cursor on the task ticked when its next one goes in above it', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 20, 12) });
    try {
      const doc = '- [ ] water 🔁 every day 📅 2026-11-20';
      const e = editor(doc, [doc.indexOf('water')]);
      toggleTask(e.view);
      const [next, ticked] = e.text().split('\n');
      expect(next).toBe('- [ ] water 🔁 every day 📅 2026-11-21');
      expect(ticked.startsWith('- [x] water')).toBe(true);
      expect(e.view.state.doc.lineAt(e.head()).number).toBe(2);
      expect(e.view.state.sliceDoc(e.head(), e.head() + 5)).toBe('water');
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a line of code alone, for the usual new line below', () => {
    const doc = '```js\nconst a = 1;\n```';
    const view = {
      state: EditorState.create({ doc, selection: EditorSelection.single(doc.indexOf('const')), extensions: markdown({ base: markdownLanguage }) }),
      dispatch() {
        throw new Error('nothing should change');
      },
      focus() {},
    } as unknown as EditorView;
    ensureSyntaxTree(view.state, doc.length, 5000);
    expect(toggleTask(view)).toBe(false);
  });
});

describe('formatting several lines', () => {
  it('wraps each line’s own text, after its list marker, box or quote, so the list stays a list', () => {
    const doc = '- one\n- [ ] two\n> three\n\n## four';
    const e = all(doc);
    toggleWrap(e.view, '**');
    expect(e.text()).toBe('- **one**\n- [ ] **two**\n> **three**\n\n## **four**');
    // Again: every line is bold, so it all comes off.
    e.view.dispatch({ selection: { anchor: 0, head: e.text().length } });
    toggleWrap(e.view, '**');
    expect(e.text()).toBe(doc);
  });

  it('wraps from where the selection starts on its first line to where it ends on its last', () => {
    const doc = 'keep this and\nthat but not this';
    const e = editor(doc, [doc.indexOf('this'), doc.indexOf(' but')]);
    toggleWrap(e.view, '==');
    expect(e.text()).toBe('keep ==this and==\n==that== but not this');
  });

  it('bolds only the lines not bold yet when some are', () => {
    const e = all('**one**\ntwo');
    toggleWrap(e.view, '**');
    expect(e.text()).toBe('**one**\n**two**');
  });
});
