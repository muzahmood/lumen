// @vitest-environment jsdom
/**
 * Find and replace in a note: CodeMirror's own panel, as the Editor component sets it up (in the slot
 * it's given above the note, in the app's words). Ctrl/⌘ F opens it, it replaces, Escape closes it.
 */
import { act, createElement, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { EditorView } from '@codemirror/view';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Editor, type EditorHandle } from '../../src/components/Editor';
import type { HostRef } from '../../src/lib/editorExtensions';

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom lays nothing out: what CodeMirror measures to scroll a match into view.
  Range.prototype.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

async function mount(value: string) {
  const slot = document.createElement('div');
  const container = document.createElement('div');
  document.body.append(slot, container);
  const ref = createRef<EditorHandle>();
  const host = { current: { noteTitles: () => [], templates: () => [], noteExists: () => false } } as unknown as HostRef;
  root = createRoot(container);
  await act(async () => {
    root!.render(
      createElement(Editor, { ref, docKey: 'n', value, onChange: () => {}, host, spellcheck: false, livePreview: false, findSlot: { current: slot } }),
    );
  });
  return { slot, view: () => ref.current!.view() as EditorView };
}

const press = (el: Element, key: string, init: KeyboardEventInit = {}) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
function type(el: HTMLInputElement, value: string) {
  el.value = value;
  el.dispatchEvent(new Event('keyup', { bubbles: true }));
}

describe('find and replace', () => {
  it('opens with Ctrl F above the note, replaces all, and Escape closes it', async () => {
    const { slot, view } = await mount('A cat sat. The cat ran.');
    press(view().contentDOM, 'f', { ctrlKey: true, keyCode: 70 });
    const find = slot.querySelector<HTMLInputElement>('input[aria-label="Find in note"]')!;
    // (Focus goes to it by select(), which jsdom doesn't do; the e2e tests check it.)
    expect(find).not.toBeNull();
    type(find, 'cat');
    type(slot.querySelector<HTMLInputElement>('input[aria-label="Replace with"]')!, 'dog');
    const button = (name: string) => [...slot.querySelectorAll('button')].find((b) => b.textContent === name)!;
    button('Replace all').click();
    expect(view().state.doc.toString()).toBe('A dog sat. The dog ran.');
    expect(slot.querySelector('button[aria-label="Close find"]')).not.toBeNull();
    press(find, 'Escape');
    expect(slot.querySelector('.cm-search')).toBeNull();
  });
});
