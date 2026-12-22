// @vitest-environment jsdom
/**
 * The Editor component (src/components/Editor.tsx) as NoteView uses it: the text it's given, edits it
 * reports, the selection it reports for the word count, the README's keyboard shortcuts, and changes
 * made outside it (a task ticked in reading view, a restore) applied without disturbing the cursor.
 */
import { act, createElement, createRef, Fragment, useLayoutEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Editor, type EditorHandle } from '../../src/components/Editor';
import type { HostRef } from '../../src/lib/editorExtensions';
import { wordCount } from '../../src/lib/utils';

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom has no layout; CodeMirror measures after scrolling a change into view.
  Range.prototype.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});

const roots: Root[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
});

async function mount(value: string) {
  const changes: string[] = [];
  const selections: string[] = [];
  const ref = createRef<EditorHandle>();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const host = { current: { noteTitles: () => [], templates: () => [], noteExists: () => false } } as unknown as HostRef;
  const render = (v: string) =>
    act(async () => {
      root.render(
        createElement(Editor, {
          ref,
          docKey: 'note-1',
          value: v,
          onChange: (text: string) => changes.push(text),
          host,
          spellcheck: false,
          livePreview: false,
          onSelectionText: (text: string) => selections.push(text),
        }),
      );
    });
  await render(value);
  const view = () => ref.current!.view() as EditorView;
  return { view, handle: () => ref.current!, changes, selections, rerender: render, text: () => view().state.doc.toString(), unmount: () => act(async () => root.unmount()) };
}

const KEY_CODES: Record<string, number> = { Enter: 13, '0': 48, '1': 49, '2': 50, b: 66, i: 73, h: 72, k: 75 };

function press(view: EditorView, key: string, mods: { ctrl?: boolean; alt?: boolean; shift?: boolean } = {}) {
  const k = mods.shift && key.length === 1 ? key.toUpperCase() : key;
  view.contentDOM.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: k,
      keyCode: KEY_CODES[key],
      ctrlKey: !!mods.ctrl,
      altKey: !!mods.alt,
      shiftKey: !!mods.shift,
      bubbles: true,
      cancelable: true,
    }),
  );
}

describe('the editor', () => {
  it('opens a note as it is, without reporting an edit', async () => {
    const e = await mount('# Plans\n\n- [ ] one\n- [x] two');
    expect(e.text()).toBe('# Plans\n\n- [ ] one\n- [x] two');
    expect(e.changes).toEqual([]);
  });

  it('opens a note written with Windows line endings without changing it', async () => {
    const e = await mount('| a | b |\r\n|---|---|\r\n| 1 | 2 |\r\n| 3 | 4 |');
    expect(e.view().state.doc.lines).toBe(4);
    expect(e.text()).toBe('| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |');
    expect(e.changes).toEqual([]);
  });

  it('reports each edit with the whole text', async () => {
    const e = await mount('Hello');
    await act(async () => e.view().dispatch({ changes: { from: 5, insert: ' world' } }));
    expect(e.changes).toEqual(['Hello world']);
  });

  it('applies a change made elsewhere as the smallest edit, keeping the cursor in place', async () => {
    const e = await mount('- [ ] one\n- [ ] two\nend');
    await act(async () => e.view().dispatch({ selection: EditorSelection.cursor(22) }));
    // Reading view ticks the first task.
    await e.rerender('- [x] one\n- [ ] two\nend');
    expect(e.text()).toBe('- [x] one\n- [ ] two\nend');
    expect(e.view().state.selection.main.head).toBe(22);
  });

  it('keeps a letter typed between a redraw and its effects (fast typing, a busy phone)', async () => {
    const ref = createRef<EditorHandle>();
    const type = (text: string) => ref.current!.view()!.dispatch({ changes: { from: ref.current!.view()!.state.doc.length, insert: text } });
    const host = { current: { noteTitles: () => [], templates: () => [], noteExists: () => false } } as unknown as HostRef;
    let saved = '';
    function Note() {
      const [text, setText] = useState('');
      // Layout effects run once the page is redrawn, before the editor's own (passive) effects.
      useLayoutEffect(() => {
        if (text === 'a') type('b');
      }, [text]);
      return createElement(Fragment, null, createElement(Editor, { ref, docKey: 'n', value: text, onChange: (t: string) => ((saved = t), setText(t)), host, spellcheck: false, livePreview: false }));
    }
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    roots.push(root);
    await act(async () => root.render(createElement(Note)));
    await act(async () => type('a'));
    expect(ref.current!.view()!.state.doc.toString()).toBe('ab');
    expect(saved).toBe('ab');
  });

  it('takes a change made elsewhere as an edit when asked: reported, and a step to undo', async () => {
    const e = await mount('one ![Uploading](x) two');
    await act(async () => e.handle().replaceAll('one ![pic](y) two', true));
    expect(e.text()).toBe('one ![pic](y) two');
    expect(e.changes).toEqual(['one ![pic](y) two']);
    await act(async () => e.handle().undo());
    expect(e.text()).toBe('one ![Uploading](x) two');
  });

  it('reports the selected text for the word count, and nothing once it’s gone', async () => {
    const e = await mount('One **two** three\n- [x] four five');
    await act(async () => e.view().dispatch({ selection: EditorSelection.range(4, 28) }));
    const last = e.selections.at(-1)!;
    expect(last).toBe('**two** three\n- [x] four');
    expect(wordCount(last)).toBe(3);
    await act(async () => e.view().dispatch({ selection: EditorSelection.cursor(3) }));
    expect(e.selections.at(-1)).toBe('');
    await act(async () => e.view().dispatch({ selection: EditorSelection.range(0, 3) }));
    await e.unmount();
    expect(e.selections.at(-1)).toBe('');
  });
});

describe('keyboard shortcuts from the README', () => {
  it('Ctrl/⌘ Enter ticks a task, or makes the line one', async () => {
    const e = await mount('call Sam');
    await act(async () => e.view().dispatch({ selection: EditorSelection.cursor(2) }));
    press(e.view(), 'Enter', { ctrl: true });
    expect(e.text()).toBe('- [ ] call Sam');
    press(e.view(), 'Enter', { ctrl: true });
    expect(e.text()).toBe('- [x] call Sam');
  });

  it('Ctrl/⌘ Alt 1–6 makes a heading, and Ctrl/⌘ Alt 0 plain text again', async () => {
    const e = await mount('Plans');
    press(e.view(), '2', { ctrl: true, alt: true });
    expect(e.text()).toBe('## Plans');
    press(e.view(), '1', { ctrl: true, alt: true });
    expect(e.text()).toBe('# Plans');
    press(e.view(), '0', { ctrl: true, alt: true });
    expect(e.text()).toBe('Plans');
  });

  it('leaves Ctrl Alt \\ to type a backslash: it’s AltGr on Windows keyboards such as German or French', async () => {
    const e = await mount('  indented');
    const ev = new KeyboardEvent('keydown', { key: '\\', keyCode: 220, ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
    e.view().contentDOM.dispatchEvent(ev);
    // Not taken by "indent selection" (CodeMirror's Mod-Alt-\), so the browser types the character.
    expect(ev.defaultPrevented).toBe(false);
    expect(e.text()).toBe('  indented');
  });

  it('Ctrl/⌘ B, I and Shift H format the selection; Shift K makes a link', async () => {
    const e = await mount('word');
    const select = () => act(async () => e.view().dispatch({ selection: EditorSelection.range(0, e.text().length) }));
    await select();
    press(e.view(), 'b', { ctrl: true });
    expect(e.text()).toBe('**word**');
    await select();
    press(e.view(), 'b', { ctrl: true });
    expect(e.text()).toBe('word');
    await select();
    press(e.view(), 'i', { ctrl: true });
    expect(e.text()).toBe('*word*');
    await select();
    press(e.view(), 'i', { ctrl: true });
    await select();
    press(e.view(), 'h', { ctrl: true, shift: true });
    expect(e.text()).toBe('==word==');
    await select();
    press(e.view(), 'h', { ctrl: true, shift: true });
    await select();
    press(e.view(), 'k', { ctrl: true, shift: true });
    expect(e.text()).toBe('[word](https://)');
  });
});

describe('code in the editor', () => {
  it('is left alone by the spelling check and a phone’s autocorrect', async () => {
    const e = await mount('Some prose\n\n```js\nconst fooBar = 1;\n```\n');
    const line = [...e.view().dom.querySelectorAll<HTMLElement>('.cm-line')].find((l) => l.textContent === 'const fooBar = 1;')!;
    expect(line.getAttribute('spellcheck')).toBe('false');
    expect(line.getAttribute('autocorrect')).toBe('off');
    const prose = [...e.view().dom.querySelectorAll<HTMLElement>('.cm-line')].find((l) => l.textContent === 'Some prose')!;
    expect(prose.hasAttribute('spellcheck')).toBe(false);
  });
});

describe('warming up', () => {
  it('makes one editor unseen and takes it away after a frame; none once a note has had one', async () => {
    // A fresh copy of the module, which hasn't made an editor yet (the tests above made theirs).
    vi.resetModules();
    const fresh = await import('../../src/components/Editor');
    const editors = () => document.querySelectorAll('.cm-editor').length;
    const before = editors();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    try {
      fresh.warmEditor();
      expect(editors()).toBe(before + 1);
      expect([...document.querySelectorAll('.cm-editor')].at(-1)!.closest('[aria-hidden="true"]')).not.toBeNull();
      await new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0)));
      expect(editors()).toBe(before);
      fresh.warmEditor();
      expect(editors()).toBe(before);
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    }
  });
});
