// @vitest-environment jsdom
/**
 * Mermaid diagrams (src/lib/mermaid.ts). Mermaid itself needs a real layout engine, so it's replaced
 * here by a stand-in that returns whatever SVG a test gives it: what's under test is what Lumen does
 * with that output (showing it as a picture, caching, filling in reading view's placeholders).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

let svgFor: (id: string, source: string) => string = (id) => `<svg id="${id}" xmlns="http://www.w3.org/2000/svg"><g><text>ok</text></g></svg>`;
const renderCalls: string[] = [];
/** What mermaid was set up with, each time. */
const configs: Array<Record<string, any>> = [];

vi.mock('mermaid', () => ({
  default: {
    initialize: (config: Record<string, any>) => {
      configs.push(config);
    },
    render: async (id: string, source: string) => {
      renderCalls.push(source);
      if (source.includes('syntax error')) throw new Error('Parse error on line 2:\n<img src=x onerror=alert(1)>');
      return { svg: svgFor(id, source) };
    },
  },
}));

/** Each picture's SVG, by its blob: address. */
const blobs = new Map<string, Blob>();
URL.createObjectURL = (blob: Blob) => {
  const url = `blob:http://localhost/${blobs.size + 1}`;
  blobs.set(url, blob);
  return url;
};
URL.revokeObjectURL = vi.fn();

import { renderMarkdown } from '../../src/lib/markdown';
import { decodeMermaidSource, GANTT_WIDTH, hydrateMermaid, renderMermaid } from '../../src/lib/mermaid';

let unique = 0;
/** A diagram source no earlier test rendered (renderMermaid caches by source). */
const fresh = (body = 'graph TD\n  A --> B') => `${body}\n%% ${++unique}`;

/** The <img> a diagram is drawn as, and the SVG it shows. */
async function picture(html: string) {
  const box = document.createElement('div');
  box.innerHTML = html;
  const img = box.querySelector('img')!;
  return { box, img, svg: await blobs.get(img.getAttribute('src')!)!.text() };
}

beforeEach(() => {
  renderCalls.length = 0;
  svgFor = (id) => `<svg id="${id}" xmlns="http://www.w3.org/2000/svg"><g><text>ok</text></g></svg>`;
});

describe('how mermaid is set up', () => {
  it('lays a Gantt chart out about as wide as a note, not as wide as the window, so its text isn’t shrunk to nothing', async () => {
    await renderMermaid(fresh('gantt\n  title A plan'), 'light');
    expect(configs.length).toBeGreaterThan(0);
    expect(configs.at(-1)!.gantt).toEqual({ useWidth: GANTT_WIDTH });
    // Within a note's normal reading width (44rem), so it's shown at its own size there.
    expect(GANTT_WIDTH).toBeLessThanOrEqual(44 * 16);
  });

  it('draws labels as SVG text in its own fonts, which a picture can show', async () => {
    await renderMermaid(fresh(), 'light');
    expect(configs.at(-1)!.htmlLabels).toBe(false);
    expect(configs.at(-1)!.fontFamily).toBeUndefined();
    expect(configs.at(-1)!.themeVariables.fontFamily).toBeUndefined();
  });
});

describe('drawing a diagram', () => {
  it('shows it as a picture: nothing of its SVG, script or styles enters the page', async () => {
    svgFor = (id) =>
      `<svg id="${id}" width="100%" viewBox="-8 -8 352.5 430.2" xmlns="http://www.w3.org/2000/svg"><style>body{display:none}</style><script>alert(1)</script><image href="https://evil.example/x.png"/><g><text>Idea</text><text>Ship &amp; tell</text></g></svg>`;
    const { box, img, svg } = await picture(await renderMermaid(fresh(), 'light'));
    expect(box.children).toHaveLength(1);
    expect(img.getAttribute('src')).toMatch(/^blob:/);
    expect(blobs.get(img.getAttribute('src')!)!.type).toBe('image/svg+xml');
    // At the size it was drawn, with what it says for a screen reader.
    expect([img.getAttribute('width'), img.getAttribute('height')]).toEqual(['353', '431']);
    expect(img.alt).toBe('Diagram: Idea, Ship & tell');
    expect(svg).toMatch(/^<svg[^>]* width="353"/);
    expect(svg).toMatch(/^<svg[^>]* height="431"/);
  });

  it('gives a dark diagram its own dark ground, so it reads enlarged on white too', async () => {
    const source = fresh();
    expect((await picture(await renderMermaid(source, 'light'))).svg).not.toContain('background-color');
    expect((await picture(await renderMermaid(source, 'dark'))).svg).toMatch(/background-color: (#171E26|rgb\(23, 30, 38\))/i);
  });

  it('draws each source once per theme', async () => {
    const source = fresh();
    const first = await renderMermaid(source, 'light');
    expect(await renderMermaid(source, 'light')).toBe(first);
    expect(renderCalls).toEqual([source]);
    await renderMermaid(source, 'dark');
    expect(renderCalls).toEqual([source, source]);
  });

  it('lets go of a picture’s address once 200 newer ones are drawn', async () => {
    const { img } = await picture(await renderMermaid(fresh(), 'light'));
    for (let i = 0; i < 200; i++) await renderMermaid(fresh(), 'light');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(img.getAttribute('src'));
  });

  it('draws one diagram at a time, and a failure doesn’t hold up the next', async () => {
    const [a, broken, b] = [fresh(), fresh('graph TD\nsyntax error'), fresh()];
    const results = await Promise.allSettled([renderMermaid(a, 'light'), renderMermaid(broken, 'light'), renderMermaid(b, 'light')]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(renderCalls).toEqual([a, broken, b]);
  });
});

describe('reading view’s diagram placeholders', () => {
  function placeholders(md: string) {
    const root = document.createElement('article');
    root.innerHTML = renderMarkdown(md);
    document.body.appendChild(root);
    return root;
  }

  it('fill in with the drawing, and aren’t drawn again unchanged', async () => {
    const source = fresh();
    const root = placeholders(`\`\`\`mermaid\n${source}\n\`\`\``);
    const block = root.querySelector<HTMLElement>('.kb-mermaid')!;
    expect(decodeMermaidSource(block.dataset.src!)).toBe(`${source}\n`);
    await hydrateMermaid(root, 'light');
    expect(block.querySelector('.kb-mermaid-svg img')).not.toBeNull();
    expect(block.querySelector('pre')).toBeNull();
    const img = block.querySelector('img');
    await hydrateMermaid(root, 'light');
    expect(block.querySelector('img')).toBe(img);
    root.remove();
  });

  it('say how wide they were drawn, so a phone can scroll a wide one rather than shrink it past reading', async () => {
    svgFor = (id) => `<svg id="${id}" viewBox="0 0 812 300" xmlns="http://www.w3.org/2000/svg"><g/></svg>`;
    const root = placeholders(`\`\`\`mermaid\n${fresh()}\n\`\`\``);
    await hydrateMermaid(root, 'light');
    expect(root.querySelector<HTMLElement>('.kb-mermaid-svg')!.style.getPropertyValue('--w')).toBe('812px');
    root.remove();
  });

  it('show a syntax error as text, with the code', async () => {
    const source = fresh('graph TD\nsyntax error <b>here</b>');
    const root = placeholders(`\`\`\`mermaid\n${source}\n\`\`\``);
    await hydrateMermaid(root, 'light');
    const block = root.querySelector<HTMLElement>('.kb-mermaid')!;
    expect(block.classList.contains('is-error')).toBe(true);
    expect(block.querySelector('.kb-mermaid-error')!.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(block.querySelector('img, b')).toBeNull();
    expect(block.querySelector('pre.kb-mermaid-pending')!.textContent).toBe(`${source}\n`);
    root.remove();
  });

  it('come from the note’s own fences only, never from HTML written to look like one', async () => {
    const source = fresh();
    const root = placeholders(`<div class="kb-mermaid" data-src="${encodeURIComponent(source)}">x</div>`);
    await hydrateMermaid(root, 'light');
    expect(renderCalls).toEqual([]);
    root.remove();
  });
});
