// @vitest-environment jsdom
/**
 * Notes, diagrams and drawings written by someone else: nothing in them may load from another site, look
 * at the rest of the page through a stylesheet, or take Lumen's own tab anywhere. (That the browser itself
 * refuses the loads under Ask first is tested in a real one: tests/e2e/18-hostile-notes.spec.ts.)
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectQuick } from './timing';

window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;

const rule = () => document.head.querySelector<HTMLMetaElement>('meta[data-kb-image-rule]');

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  rule()?.remove();
});
afterEach(() => {
  rule()?.remove();
  vi.restoreAllMocks();
});

describe('the browser’s own rule against images from other websites', () => {
  const THEME = readFileSync('public/theme-init.js', 'utf8');
  const start = () => new Function(THEME)();

  it('is set before the page starts when Ask first is chosen', () => {
    localStorage.setItem('kb.settings', JSON.stringify({ remoteImages: 'ask' }));
    start();
    expect(rule()!.httpEquiv).toBe('Content-Security-Policy');
    expect(rule()!.content).toMatch(/^img-src /);
    expect(rule()!.content).not.toMatch(/https?:(?!\/\/localhost)|\*|'self'/);
    // Only these of Lumen's own addresses: not one that acts when loaded.
    expect(rule()!.content.split(' ').filter((s) => s.startsWith('http')).map((s) => new URL(s).pathname)).toEqual(
      ['/api/files/', '/api/drawings/', '/assets/', '/excalidraw-assets/', '/icon.svg', '/icon-192.png', '/icon-512.png', '/icon-maskable-192.png', '/icon-maskable-512.png'],
    );
  });

  it('and when nothing (or nothing readable) was chosen, unless loading them was', () => {
    for (const settings of [null, '{not json']) {
      if (settings) localStorage.setItem('kb.settings', settings);
      start();
      expect(rule(), String(settings)).not.toBeNull();
      rule()!.remove();
    }
    localStorage.setItem('kb.settings', JSON.stringify({ remoteImages: 'load' }));
    start();
    expect(rule()).toBeNull();
  });

  it('is the same rule the app sets when the setting changes, and stays until the page opens again', async () => {
    localStorage.setItem('kb.settings', JSON.stringify({ remoteImages: 'ask' }));
    start();
    const first = rule()!.content;
    rule()!.remove();
    localStorage.clear();
    const { useSettings } = await import('../../src/lib/settings');
    const policy = await import('../../src/lib/imagePolicy');
    expect(policy.remoteImagesNow()).toBe('load');
    expect(policy.imagesRestricted()).toBe(false);
    useSettings.getState().update({ remoteImages: 'ask' });
    expect(rule()!.content).toBe(first);
    expect(policy.remoteImagesNow()).toBe('ask');
    useSettings.getState().update({ remoteImages: 'load' });
    expect(policy.imagesRestricted()).toBe(true);
    expect(policy.remoteImagesNow()).toBe('ask');
    expect(document.head.querySelectorAll('meta[data-kb-image-rule]')).toHaveLength(1);
  });

  it('holds on a new device of an encrypted library, until this person’s own choice is known', async () => {
    const { holdRemoteImages, useSettings } = await import('../../src/lib/settings');
    const policy = await import('../../src/lib/imagePolicy');
    holdRemoteImages();
    expect(useSettings.getState().remoteImages).toBe('ask');
    expect(policy.imagesRestricted()).toBe(true);
    // Not a choice made here: it isn't kept, nor sent to other devices.
    expect(localStorage.getItem('kb.settings') ?? '').not.toContain('remoteImages');
    useSettings.getState().update({ remoteImages: 'load' });
    holdRemoteImages();
    expect(useSettings.getState().remoteImages).toBe('load');
  });

  it('an image that waits opens by itself, telling its site nothing, and only a web address', async () => {
    const { openRemoteImage } = await import('../../src/lib/imagePolicy');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    openRemoteImage('https://img.example/a.png');
    expect(open).toHaveBeenCalledWith('https://img.example/a.png', '_blank', 'noopener,noreferrer');
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'http://[', 'blob:x']) openRemoteImage(bad);
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('styles written in a note', () => {
  const HOSTILE = [
    '--a: ;cursor:url(data:,),auto;background:var(--a) url(https://evil.example/x',
    `--a: ;background: var(--a) /*'data:,*/ image-set("https://evil.example/x" 1x) /*'*/`,
    `--a: ;background: var(--a, \\'data:,) image-set("https://evil.example/x" 1x) var(--a, \\')`,
    '--u:url(https://evil.example/x);background:var(--u)',
    'background:var(--a,url(data:,)) url("https://evil.example/x")',
    'background:env(x, url(https://evil.example/x))',
    'background:attr(data-x type(<url>), url(https://evil.example/x))',
    'background:if(style(--a: 1): url(https://evil.example/x); else: url(data:,))',
    'background:--pick(url(data:,), url(https://evil.example/x))',
    'background:url(data:,) , url(https://evil.example/x',
    'background:u\\72 l(https://evil.example/x)',
    'background:image-set("https://evil.example/x" 1x)',
    // The address parser drops tabs, so this is //evil.example; and spaces before it change nothing.
    'background:url(   "/\t/evil.example/x")',
  ];

  it('load nothing from another site under Ask first, however they’re put together', async () => {
    const { renderMarkdown } = await import('../../src/lib/markdown');
    for (const css of HOSTILE) {
      const html = renderMarkdown(`<div style="${css.replace(/"/g, '&quot;')}">x</div>`, {}, { remoteImages: 'ask' });
      expect(html, css).not.toContain('evil.example');
    }
  });

  it('never load this site’s own acting addresses, under either setting', async () => {
    const { renderMarkdown } = await import('../../src/lib/markdown');
    for (const css of HOSTILE) {
      const own = css.replaceAll('https://evil.example/x', '/cdn-cgi/access/logout');
      expect(renderMarkdown(`<div style="${own.replace(/"/g, '&quot;')}">x</div>`), own).not.toContain('cdn-cgi');
    }
  });

});

describe('links in a note', () => {
  const links = async (markdown: string) => {
    const { renderMarkdown } = await import('../../src/lib/markdown');
    const box = document.createElement('div');
    box.innerHTML = renderMarkdown(markdown);
    return [...box.querySelectorAll('a, area')];
  };

  it('to other sites open in a tab of their own, whatever made them', async () => {
    const found = await links(
      [
        '[a](https://evil.example/fake)',
        '<a href="https://evil.example/fake" style="position:absolute;inset:0;opacity:0">b</a>',
        '<a href="//evil.example/fake" target="_self">c</a>',
        '<a href="https:\\\\evil.example" target="_top">d</a>',
        // No <area> or SVG is kept, but a link in one is.
        '<map name="m"><area href="https://evil.example/fake"></map>',
        '<svg><a href="https://evil.example/fake"><text>e</text></a></svg>',
      ].join('\n\n'),
    );
    expect(found.length).toBe(5);
    // Its address read as a Markdown link's is, https:\\host is no address at all.
    expect(found.filter((a) => !a.hasAttribute('href')).map((a) => a.textContent)).toEqual(['d']);
    for (const a of found.filter((a) => a.hasAttribute('href'))) {
      expect(a.getAttribute('target'), a.outerHTML).toBe('_blank');
      expect(a.getAttribute('rel'), a.outerHTML).toBe('noopener noreferrer');
    }
  });

  it('to this site go only to what a note links to: never where opening them acts', async () => {
    for (const gone of ['/cdn-cgi/access/logout', '/?do=new', '/?share=x', '/api/export/notes', '/api/backups/x', '/share', '/__setup', '/tasks?do=new', `${location.origin}/cdn-cgi/access/logout`, '/note/../cdn-cgi/access/logout', '/api/files/../../cdn-cgi/access/logout']) {
      const [a] = await links(`<a href="${gone}">x</a>`);
      expect(a.getAttribute('href'), gone).toBeNull();
    }
    for (const kept of ['/notes?folder=abcdef12', '/?tag=work', '/tasks?folder=abcdef12', '/?view=pinned&q=x', '/note/abcdef12?folder=f1', '/note/abcdef12', '/note/abcdef12#h-x', '/api/files/abcdef12/x.pdf', '/api/drawings/abcdef12.svg', '#h-part', '/tasks', '/', 'mailto:a@b.example', 'tel:123']) {
      const [a] = await links(`<a href="${kept}">x</a>`);
      expect(a.getAttribute('href'), kept).toBe(kept);
      expect(a.getAttribute('target'), kept).toBeNull();
    }
  });
});

describe('diagrams', () => {
  it('stay quick on many blank lines, and one too long to draw is refused before any work on it', async () => {
    const { plainStyles, renderMermaid } = await import('../../src/lib/mermaid');
    const blank = `flowchart TD\n${'\n'.repeat(40_000)}%% a comment\nA-->B`;
    const start = performance.now();
    plainStyles(blank);
    expectQuick(performance.now() - start, 100);
    await expect(renderMermaid(`flowchart TD\n${'\n'.repeat(80_000)}A-->B`, 'light')).rejects.toThrow(/too long to draw/);
  });

  it('a class definition can’t write rules of its own, and everything else is drawn as written', async () => {
    const { plainStyles } = await import('../../src/lib/mermaid');
    expect(plainStyles('stateDiagram-v2\nclassDef x fill:red}html:has(.y) p{background:url(https://evil.example)\nA --> B')).not.toMatch(/classDef[^\n]*[{}]/);
    expect(plainStyles('classDef x fill:u\\72l(x), @import')).toBe('classDef x fill:u72l(x), import');
    // Over the next lines, past comments and settings put in the way, and in either case.
    const rule = 'fill:red} :is(html:has([aria-label*=Divorce]) *){background:url(https://evil.example/x)';
    for (const source of [
      `stateDiagram-v2\nclassDef\nx ${rule}\n[*] --> S`,
      `stateDiagram-v2\nclassDef x\n${rule}\n[*] --> S`,
      `block-beta\nclassDef\n\n  x\n\n ${rule}\n  a`,
      `stateDiagram-v2\nclassDef\n%% a comment\nx ${rule}\nS`,
      `stateDiagram-v2\nclassDef %%{init: {"theme":"dark"}}%% x ${rule}\nS`,
      `stateDiagram-v2\nCLASSDEF x ${rule}\nS`,
      `stateDiagram-v2\nclassDef %%{ x ${rule}\nS`,
    ]) {
      expect(plainStyles(source), source).not.toMatch(/[{}](?![^\n]*%%)/);
    }
    // Theme values that would end one rule and start another: those settings are left out, the rest kept.
    const bad = 'red} :is(html:has(.x) *){background:url(https://evil.example/x)} .y{fill:red';
    for (const source of [
      `---\ntitle: My chart\nconfig:\n  themeVariables:\n    treemap:\n      titleColor: "${bad}"\n---\ntreemap-beta\n"A": 1`,
      `---\nconfig: { themeVariables: { primaryColor: "${bad}" } }\n---\nflowchart TD\n  A-->B`,
      `%%{init: {"themeVariables": {"primaryColor": "${bad}"}}}%%\nflowchart TD\n  A-->B`,
      `%%{init: {'themeVariables': {'primaryColor': '${bad}'}}}%%\nflowchart TD\n  A-->B`,
      `%%{init: {"themeVariables": {"primaryColor": "\\u007d html{"}}}%%\nflowchart TD\n  A-->B`,
    ]) {
      expect(plainStyles(source), source).not.toMatch(/evil|u007d/);
    }
    expect(plainStyles(`---\ntitle: My chart\nconfig:\n  themeCSS: "${bad}"\n---\npie\n"a": 1`)).toBe('---\ntitle: My chart\n---\npie\n"a": 1');
    for (const good of [
      '---\ntitle: T\nconfig:\n  theme: forest\n  themeVariables:\n    primaryColor: "#ff0000"\n---\nflowchart TD\n  A-->B',
      '%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#ff0000"}}}%%\nflowchart TD\n  A{Yes?} --> B',
    ]) {
      expect(plainStyles(good)).toBe(good);
    }
    const plain = 'flowchart TD\n  A{Yes or no?} --> B["a \\ b @ c"]\n  classDef big fill:#f9f,stroke:#333\n  class A big';
    expect(plainStyles(plain)).toBe(plain);
  });

});

describe('drawings', () => {
  it('keep their shapes, text and own pictures, and bring no pages or addresses to load', async () => {
    const { hasPages, safeElements, safeFiles } = await import('../../src/lib/sceneSafety');
    const kept = [{ type: 'rectangle' }, { type: 'text', text: 'x' }, { type: 'image', fileId: 'f' }, { type: 'freedraw' }, { type: 'arrow' }, { type: 'frame' }];
    expect(safeElements([...kept, { type: 'iframe', customData: { generationData: { html: '<img src=https://evil.example>' } } }, { type: 'magicframe' }, null as never])).toEqual(kept);
    // A pasted video or page link isn't shown as a page by the editor; it's part of the drawing, and stays.
    expect(safeElements([{ type: 'embeddable', link: 'https://youtu.be/x' }])).toHaveLength(1);
    expect([hasPages(kept), hasPages([...kept, { type: 'iframe' }])]).toEqual([false, true]);
    expect(safeElements(undefined)).toEqual([]);
    expect(safeElements('x' as never)).toEqual([]);
    const own = { id: 'f', dataURL: 'data:image/png;base64,AAAA' };
    expect(safeFiles({ f: own, g: { dataURL: 'https://evil.example/x' }, h: { dataURL: '/cdn-cgi/access/logout' }, i: { dataURL: 'data:text/html,x' }, j: null as never, k: {} as never })).toEqual({ f: own });
    expect(safeFiles(undefined)).toEqual({});
  });

  it('send a link on a shape to a tab of its own, and none to an address of this site that acts', async () => {
    const { sceneLinkTarget } = await import('../../src/lib/sceneSafety');
    const away = `https://evil.example/unlock?${location.origin}`;
    expect(sceneLinkTarget(away)).toBe(away);
    expect(sceneLinkTarget('/note/abcdef12')).toBe(`${location.origin}/note/abcdef12`);
    for (const gone of ['/cdn-cgi/access/logout', '/?do=new', `${location.origin}/api/backups/x`, 'javascript:alert(1)', 'data:text/html,x', '', null, undefined]) {
      expect(sceneLinkTarget(gone)).toBeNull();
    }
  });
});
