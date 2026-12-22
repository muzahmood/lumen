// @vitest-environment jsdom
/**
 * Reading view's clicks not covered by render-preview.test.ts (src/components/Preview.tsx): a code
 * block's Copy button, pictures and diagrams opening full size, drawings opening in the drawing editor
 * (by their Edit button or a double-click, never in a read-only view), and the headings it reports for
 * the outline.
 */
import { byName, clipboard, click, mount, settle, unmountAll } from './ui-note-helpers';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('mermaid', () => ({
  default: { initialize: () => {}, render: async (id: string) => ({ svg: `<svg id="${id}" xmlns="http://www.w3.org/2000/svg"><g><text>drawn</text></g></svg>` }) },
}));

import { Preview } from '../../src/components/Preview';
import type { Heading } from '../../src/lib/markdown';
import { noteCache, useApp } from '../../src/lib/store';

afterEach(async () => {
  await act(async () => useApp.setState({ lightbox: null, toasts: [] }));
  await unmountAll();
  clipboard.written.length = 0;
  clipboard.fail = false;
});

async function show(source: string, props: Record<string, unknown> = {}) {
  const calls: unknown[][] = [];
  const { container } = await mount(
    <Preview
      source={source}
      onToggleTask={(line: number) => calls.push(['toggle', line])}
      onEditDrawing={(id: string) => calls.push(['drawing', id])}
      {...props}
    />,
  );
  await settle();
  return { root: container, calls };
}

const toasts = () => useApp.getState().toasts.map((t) => t.message);

describe('a code block’s Copy button', () => {
  it('copies just the code, with no line break at the end to run a pasted command by itself', async () => {
    const p = await show('```js\nconst a = 1;\nconsole.log(a);\n```\n\n```sh\ndocker compose down\n\n\n```');
    await click(byName('Copy', 'button', p.root));
    await settle();
    await click(p.root.querySelectorAll('button[data-action="copy-code"]')[1]);
    await settle();
    expect(clipboard.written).toEqual(['const a = 1;\nconsole.log(a);', 'docker compose down']);
    expect(toasts()).toContain('Code copied');
  });

  it('says so when the clipboard refuses', async () => {
    clipboard.fail = true;
    const p = await show('```\nsecret sauce\n```');
    await click(byName('Copy', 'button', p.root));
    await settle();
    expect(toasts()).toContain('Couldn’t copy to the clipboard');
  });
});

describe('pictures, diagrams and drawings', () => {
  it('opens a picture full size, with its description', async () => {
    const p = await show('![A red bike](https://example.com/bike.png)');
    await click(p.root.querySelector('img'));
    expect(useApp.getState().lightbox).toEqual({ kind: 'image', src: 'https://example.com/bike.png', alt: 'A red bike' });
  });

  it('follows a linked picture’s link instead of enlarging it', async () => {
    const p = await show('[![logo](https://example.com/logo.png)](https://example.com)');
    await click(p.root.querySelector('img'));
    expect(useApp.getState().lightbox).toBeNull();
  });

  it('opens a diagram full size on a click', async () => {
    const p = await show('Intro\n\n```mermaid\ngraph TD\n  A-->B\n```\n');
    await settle();
    const drawn = p.root.querySelector<HTMLImageElement>('.kb-mermaid-svg img')!;
    await click(drawn);
    expect(useApp.getState().lightbox).toEqual({ kind: 'image', src: drawn.src, alt: 'Diagram: drawn' });
  });

  it('edits a drawing from its Edit button or a double-click', async () => {
    const p = await show('![Drawing](/api/drawings/abcdef123.svg)');
    await click(byName('Edit drawing', 'button', p.root));
    await act(async () => void p.root.querySelector('.kb-drawing img')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(p.calls).toEqual([
      ['drawing', 'abcdef123'],
      ['drawing', 'abcdef123'],
    ]);
  });

  it('edits nothing in a read-only view (version history, the trash)', async () => {
    const p = await show('![Drawing](/api/drawings/abcdef123.svg)\n\n```mermaid\ngraph TD\n  A-->B\n```\n', { readOnly: true });
    await settle();
    await click(p.root.querySelector('[data-action="edit-drawing"]'));
    await act(async () => void p.root.querySelector('.kb-drawing img')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(p.calls).toEqual([]);
  });
});

describe('another note shown in this one (“![[Note]]”)', () => {
  afterEach(() => {
    useApp.setState({ notes: {} });
    noteCache.clear();
  });

  it('stays read-only once its diagram has drawn: nothing in it opens an editor for this note', async () => {
    const meta = { id: 'garden1234', title: 'Garden', folder_id: null, excerpt: '', tags: [], pinned: false, version: 1, created_at: 1, updated_at: 1 };
    useApp.setState({ notes: { garden1234: meta as never } });
    noteCache.set('garden1234', { ...meta, content: '```mermaid\ngraph TD\n  A-->B\n```\n\n![Drawing](/api/drawings/abcdef123.svg)' } as never);
    const p = await show('Mine\n\n![[Garden]]', { noteId: 'host12345' });
    await settle(40);
    const body = p.root.querySelector('.kb-embed-body')!;
    expect(body.querySelector('.kb-mermaid-svg img')).not.toBeNull();
    expect(body.querySelector('[data-action="edit-drawing"]')).toBeNull();
    await act(async () => void body.querySelector('.kb-drawing img')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    // Nor would an Edit button put back there: its drawing is the other note's.
    const block = body.querySelector('.kb-mermaid')!;
    block.insertAdjacentHTML('beforeend', '<button data-action="edit-drawing" data-drawing-id="abcdef123">Edit drawing</button>');
    await click(block.querySelector('[data-action="edit-drawing"]'));
    expect(p.calls).toEqual([]);
  });
});

describe('the outline', () => {
  it('reports the note’s headings as they change', async () => {
    const seen: Heading[][] = [];
    const { rerender } = await mount(<Preview source={'# One\n\ntext\n\n## Two'} onHeadings={(h: Heading[]) => seen.push(h)} />);
    expect(seen.at(-1)!.map((h) => [h.level, h.text])).toEqual([
      [1, 'One'],
      [2, 'Two'],
    ]);
    await rerender(<Preview source={'# One\n\n## Two\n\n### Three'} onHeadings={(h: Heading[]) => seen.push(h)} />);
    expect(seen.at(-1)!.map((h) => h.text)).toEqual(['One', 'Two', 'Three']);
  });
});

describe('what’s too wide for the page', () => {
  it('can be Tabbed to and scrolled from the keyboard, each named; what fits isn’t a stop', async () => {
    const wide = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
      return this.matches('pre, .kb-table-wrap') && this.textContent!.includes('wide') ? 900 : 300;
    });
    const client = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(300);
    try {
      const p = await show('```js\nwide()\n```\n\n```js\nfits()\n```\n\n| wide | b |\n|---|---|\n| 1 | 2 |\n');
      await act(async () => new Promise<void>((r) => setTimeout(r, 450)));
      const stops = Array.from(p.root.querySelectorAll<HTMLElement>('[tabindex="0"]')).filter((el) => el.matches('pre, .kb-table-wrap'));
      expect(stops.map((el) => [el.getAttribute('aria-label'), el.getAttribute('role')])).toEqual([
        ['Code', 'group'],
        ['Table', 'group'],
      ]);
      // It fits after all (a wider window): no longer a stop.
      wide.mockReturnValue(300);
      window.dispatchEvent(new Event('resize'));
      await act(async () => new Promise<void>((r) => setTimeout(r, 450)));
      expect(p.root.querySelectorAll('pre[tabindex], .kb-table-wrap[tabindex]')).toHaveLength(0);
    } finally {
      wide.mockRestore();
      client.mockRestore();
    }
  });
});
