/**
 * What phones and low vision need from the stylesheet (src/styles/app.css, prose.css): tick boxes whose
 * edge stands out at least 3:1 from every surface they sit on (WCAG 1.4.11), in both themes and on
 * paper, and taps 44px across on touch screens (WCAG 2.5.5) without moving any button. Also: a focus
 * ring that shows on every surface, text on danger buttons that can be read, what iPhones need
 * (fields that don't zoom the page, sheets and toasts above the keyboard, the notch on either side),
 * and what has no hover there.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const APP = readFileSync(new URL('../../src/styles/app.css', import.meta.url), 'utf8');
const PROSE = readFileSync(new URL('../../src/styles/prose.css', import.meta.url), 'utf8');
const MERMAID = readFileSync(new URL('../../src/lib/mermaid.ts', import.meta.url), 'utf8');

/** The declarations of the first rule whose selector is exactly `selector` (after `from`, if given). */
function rule(selector: string, from = 0): string {
  const at = APP.indexOf(`\n${selector} {`, from);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  return APP.slice(APP.indexOf('{', at) + 1, APP.indexOf('}', at));
}

/** The text of the first `@media (…) {` block of that query, after `from`. */
function media(query: string, from = 0): string {
  const at = APP.indexOf(`@media ${query} {`, from);
  expect(at, query).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = APP.indexOf('{', at); i < APP.length; i++) {
    if (APP[i] === '{') depth++;
    else if (APP[i] === '}' && --depth === 0) return APP.slice(at, i + 1);
  }
  throw new Error(`Unclosed ${query}`);
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const toHex = (c: number[]) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
/** color-mix(in srgb, a p%, b), as the browser works it out. */
const mix = (a: string, p: number, b: string) => toHex(rgb(a).map((v, i) => v * p + rgb(b)[i] * (1 - p)));

/** The custom properties set directly in the first block whose selector line matches. */
function tokens(selector: RegExp): Record<string, string> {
  const start = APP.search(selector);
  expect(start, String(selector)).toBeGreaterThanOrEqual(0);
  const body = APP.slice(APP.indexOf('{', start) + 1, APP.indexOf('}', start));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

describe('tick boxes', () => {
  it('stand out at least 3:1 from every surface, light and dark', () => {
    for (const [theme, t] of [
      ['light', tokens(/^:root \{/m)],
      ['dark', tokens(/^\[data-theme='dark'\] \{/m)],
    ] as const) {
      for (const surface of ['--bg', '--bg-elevated', '--bg-sunken']) {
        expect(contrast(t['--control-edge'], t[surface]), `${theme} ${surface}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('use that edge everywhere they’re drawn (editor, reading view, Tasks), and on paper', () => {
    for (const rule of ['.cm-lp-task {', '.task-box {']) {
      const at = APP.indexOf(rule);
      expect(APP.slice(at, APP.indexOf('}', at)), rule).toContain('var(--control-edge)');
    }
    const at = PROSE.indexOf('.kb-prose .kb-task-box {');
    expect(PROSE.slice(at, PROSE.indexOf('}', at))).toContain('var(--control-edge');
    expect(APP).toMatch(/\n {4}--control-edge: #737d88;/);
  });
});

describe('taps on a touch screen', () => {
  const coarse = APP.slice(APP.indexOf('@media (pointer: coarse) {'));

  it('reach 44px round icon buttons (28px drawn, 8px each side) without moving one placed elsewhere', () => {
    expect(coarse).toMatch(/:where\(\.icon-btn, \.seg-btn\) \{\s*position: relative;/);
    expect(coarse).toMatch(/\.icon-btn::after \{\s*inset: -8px;/);
    expect(coarse).toMatch(/\.seg-btn::after \{\s*inset: -7px 0;/);
  });

  it('make places in stacked lists 44px tall, on a phone or a tablet', () => {
    const places = APP.slice(APP.indexOf('Lists of places (the drawer'));
    expect(places).toMatch(/^[^}]*\.nav-item \{\s*min-height: 44px;/);
  });

  it('make buttons, boxes to type in and a menu’s items 44px tall', () => {
    expect(coarse).toMatch(/\.btn:not\(\.btn-sm\) \{\s*height: 44px;/);
    expect(coarse).toMatch(/\.search-trigger,\s*\.input,\s*\.input-sm \{\s*height: 44px;/);
    expect(coarse).toMatch(/\.menu-item \{\s*min-height: 44px;/);
  });

  it('never spread over what’s beside them: everything with a bigger area is what that area is placed in', () => {
    // An ::after placed in something further out (the whole dialog) would take every tap in it.
    const lists = [...media('(pointer: coarse)').matchAll(/\n {2}((?:\.[\w-]+(?:::after)?,\s*)+\.[\w-]+(?:::after)?) \{\s*([^}]*)\}/g)];
    const grown = new Set(lists.filter((m) => m[2].includes("content: ''")).flatMap((m) => [...m[1].matchAll(/\.([\w-]+)::after/g)].map((x) => x[1])));
    expect(grown.size).toBeGreaterThan(10);
    const placed = new Set(lists.filter((m) => /position: relative;/.test(m[2])).flatMap((m) => [...m[1].matchAll(/\.([\w-]+)(?!::)/g)].map((x) => x[1])));
    // These are placed (relative or absolute) by their own rules.
    const own = new Set(['switch', 'secret-toggle', 'kb-block-edit', 'kb-code-copy', 'task-box', 'icon-btn', 'seg-btn']);
    for (const name of grown) expect(placed.has(name) || own.has(name), name).toBe(true);
    for (const name of ['.switch', '.secret-toggle', '.task-box']) expect(rule(name), name).toMatch(/position: (relative|absolute);/);
  });

  it('reach the search box’s clear button 44px across', () => {
    expect(coarse).toMatch(/\.clear-btn::after \{\s*content: '';\s*position: absolute;\s*inset: -12px;/);
  });

  it('show a folder’s chevron where nothing hovers, and take it 44px across, so subfolders can be opened', () => {
    const touch = media('(hover: none)', APP.indexOf('Touch screens, where nothing hovers.'));
    expect(touch).toMatch(/\.folder-toggle\.has-kids \.folder-chevron \{\s*opacity: 1;/);
    expect(touch).toMatch(/\.folder-toggle\.has-kids::after \{\s*content: '';\s*position: absolute;\s*inset: -13px;/);
  });

  it('let a long press open a row’s, folder’s or tag’s menu, not the browser’s link preview', () => {
    const touch = media('(hover: none)', APP.indexOf('Touch screens, where nothing hovers.'));
    expect(touch).toMatch(/\.row,\s*\.recent,\s*\.tab-new,\s*\.nav-row,\s*\.tag-pill \{\s*-webkit-touch-callout: none;/);
  });
});

const SURFACES = ['--bg', '--bg-sidebar', '--bg-list', '--bg-elevated', '--bg-sunken', '--bg-active'];
const THEMES = () =>
  [
    ['light', tokens(/^:root \{/m)],
    ['dark', tokens(/^\[data-theme='dark'\] \{/m)],
  ] as const;

describe('focus', () => {
  it('is a ring at least 3:1 against every surface, light and dark (WCAG 1.4.11)', () => {
    expect(rule(':focus-visible')).toMatch(/outline: 2px solid var\(--text\);/);
    for (const [theme, t] of THEMES()) for (const s of SURFACES) expect(contrast(t['--text'], t[s]), `${theme} on ${s}`).toBeGreaterThanOrEqual(3);
  });

  it('shows in menus as a ring, not only a faint tint', () => {
    const at = APP.indexOf('The tint alone is barely there');
    expect(rule('.menu-item:focus-visible', at)).toMatch(/outline: 2px solid var\(--text\);/);
  });
});

describe('the palette', () => {
  it('keeps grey and accent text at least 4.5:1 on every surface, the highlighted row too', () => {
    for (const [theme, t] of THEMES())
      for (const s of SURFACES) for (const fg of ['--text-2', '--text-3', '--accent-text']) expect(contrast(t[fg], t[s]), `${theme} ${fg} on ${s}`).toBeGreaterThanOrEqual(4.5);
  });

  it('draws ticks and switches in the accent at least 3:1 against the surfaces they sit on, with labels on it at 4.5:1', () => {
    for (const [theme, t] of THEMES()) {
      for (const s of ['--bg', '--bg-sidebar', '--bg-list', '--bg-elevated', '--bg-sunken']) expect(contrast(t['--accent'], t[s]), `${theme} accent on ${s}`).toBeGreaterThanOrEqual(3);
      for (const fill of ['--accent', '--accent-hover']) expect(contrast(t['--on-accent'], t[fill]), `${theme} label on ${fill}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('what has to be read or seen', () => {
  it('puts text on danger buttons (Delete forever) at least 4.5:1, light and dark', () => {
    expect(rule('.btn-danger')).toMatch(/color: var\(--on-danger\);/);
    const light = tokens(/^:root \{/m);
    const dark = tokens(/^\[data-theme='dark'\] \{/m);
    expect(contrast(light['--on-danger'], light['--danger'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark['--on-danger'], dark['--danger'])).toBeGreaterThanOrEqual(4.5);
    // Under the pointer too.
    expect(contrast(light['--on-danger'], mix(light['--danger'], 0.88, '#000000'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark['--on-danger'], mix(dark['--danger'], 0.88, '#ffffff'))).toBeGreaterThanOrEqual(4.5);
  });

  it('draws a dark-theme diagram on its own dark ground (enlarged on white too), the same as the box it sits in', () => {
    const dark = MERMAID.slice(MERMAID.indexOf('dark: {'));
    const text = /textColor: '(#[0-9A-F]{6})'/.exec(dark)![1];
    const ground = /background: '(#[0-9A-F]{6})'/.exec(dark)![1];
    expect(contrast(text, ground)).toBeGreaterThanOrEqual(4.5);
    expect(ground.toLowerCase()).toBe(tokens(/^\[data-theme='dark'\] \{/m)['--bg-sunken']);
  });

  it('draws the note list’s tick boxes and the search box’s clear button with the control edge (3:1)', () => {
    expect(rule('.row-check')).toContain('var(--control-edge)');
    expect(rule('.clear-btn')).toMatch(/background: var\(--control-edge\);\s*color: var\(--bg\);/);
    for (const t of [tokens(/^:root \{/m), tokens(/^\[data-theme='dark'\] \{/m)]) {
      // The cross on the circle, and the circle on the box.
      expect(contrast(t['--bg'], t['--control-edge'])).toBeGreaterThanOrEqual(3);
      expect(contrast(t['--control-edge'], t['--bg-sunken'])).toBeGreaterThanOrEqual(3);
    }
  });

  it('cuts long tag and folder names short (…) rather than letting them run out of their place', () => {
    expect(rule('.tag-name')).toMatch(/overflow: hidden;\s*text-overflow: ellipsis;\s*white-space: nowrap;/);
    expect(rule('.tag-pill')).toContain('max-width: 100%;');
    expect(rule('.recent-folder')).toMatch(/min-width: 0;[\s\S]*text-overflow: ellipsis;/);
    expect(rule('.journal-date span')).toContain('text-overflow: ellipsis;');
  });

  it('stops a row the arrow keys scroll to below its section’s sticky label', () => {
    const label = rule('.group-label');
    expect(label).toContain('position: sticky;');
    expect(rule('.row')).toMatch(/scroll-margin-top: 36px;/);
  });
});

describe('on an iPhone', () => {
  const coarse = media('(pointer: coarse)');

  it('gives text fields 16px or more on touch screens, so focusing one doesn’t zoom the page', () => {
    expect(coarse).toMatch(/textarea,\s*select \{\s*font-size: max\(16px, 1em\);/);
    // Those set smaller elsewhere, each named.
    for (const small of ['.search-field input', '.tag-input', '.menu-filter input', '.recovery-input', '.capture textarea']) {
      expect(coarse, small).toContain(`  ${small},\n`);
    }
    expect(coarse).toMatch(/\.cm-search \.cm-textfield \{\s*font-size: 16px;/);
    // Tick boxes keep their size (theirs is set in em).
    expect(coarse).not.toMatch(/input\[type='checkbox'\]/);
  });

  it('sizes dialogs and sheets, toasts and the offline banner to what’s visible above the keyboard', () => {
    expect(rule('.overlay')).toMatch(/inset: 0;[\s\S]*bottom: auto;\s*height: var\(--app-height, 100dvh\);/);
    for (const sel of ['.toasts', '.banner']) expect(rule(sel), sel).toMatch(/bottom: calc\(100% - var\(--app-height, 100%\) \+ 20px \+ var\(--safe-bottom\)\);/);
  });

  it('keeps the notch clear on its side: the drawer, the tab bar, the pages, sheets and the drawing editor’s bar', () => {
    const root = tokens(/^:root \{/m);
    expect(root['--safe-left']).toBe('env(safe-area-inset-left, 0px)');
    expect(root['--safe-right']).toBe('env(safe-area-inset-right, 0px)');
    const tablet = media('(max-width: 1099px)');
    expect(tablet).toMatch(/\.sidebar-slot \{[^}]*padding-left: var\(--safe-left\);/);
    const phones = media('(max-width: 759px)', APP.indexOf('Phones\n'));
    expect(phones).toMatch(/\.tabbar \{[^}]*padding: 0 var\(--safe-right\) var\(--safe-bottom\) var\(--safe-left\);/);
    expect(phones).toMatch(/\.main-slot \{[^}]*padding-left: var\(--safe-left\);\s*padding-right: var\(--safe-right\);/);
    expect(rule('.drawing-bar')).toContain('calc(12px + var(--safe-left))');
    expect(rule('.overlay')).toContain('max(24px, var(--safe-left))');
  });

  it('heads the Settings sheet with its Close, and gives the switcher a Cancel', () => {
    const phones = media('(max-width: 759px)', APP.indexOf('.settings-nav-title {'));
    expect(phones).not.toMatch(/\.settings-head \{\s*display: none;/);
    expect(phones).toMatch(/\.settings-head \{\s*order: -1;/);
    const palette = media('(max-width: 759px)', APP.indexOf('.palette-foot span'));
    expect(palette).toMatch(/\.palette-cancel \{\s*display: block;/);
  });
});
