// @vitest-environment jsdom
/**
 * Hostile notes in reading view (src/lib/markdown.ts), beyond the payloads in markdown.test.ts: every
 * way Markdown can write a link or image, SVG and MathML tricks, style, attributes that would clobber
 * the page or imitate the app's own markers, images from other websites when Settings say ask first,
 * attachments in an encrypted library, and input built to make the renderer slow.
 */
import { readFileSync } from 'node:fs';
import katex from 'katex';
import { afterEach, describe, expect, it } from 'vitest';
import { renderMarkdown } from '../../src/lib/markdown';
import { loadExtras } from '../../src/lib/renderExtras';
import { expectQuick } from './timing';

/** A file of the project, by its path from here (passed in, so the bundler leaves it as a file address). */
const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** The class names a stylesheet styles. */
function classesIn(path: string): string[] {
  const css = source(path)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/url\([^)]*\)|"[^"]*"|'[^']*'/g, '');
  return [...new Set([...css.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((m) => m[1]))];
}

function render(src: string, opts: Parameters<typeof renderMarkdown>[2] = {}) {
  const html = renderMarkdown(src, {}, opts);
  const div = document.createElement('div');
  div.innerHTML = html;
  return { html, div };
}

const URL_ATTRS = ['src', 'srcset', 'poster', 'background', 'data', 'to', 'values', 'from'];
const NAVIGATING = ['href', 'xlink:href', 'action', 'formaction'];

/**
 * No handler attributes, and nothing that runs script when followed or loaded. (A data: address in an
 * image's src is only ever decoded as a picture, so it's allowed there; never on a link.)
 */
function expectInert(div: HTMLElement, label: string) {
  for (const el of div.querySelectorAll('*')) {
    for (const name of el.getAttributeNames()) {
      expect(name.startsWith('on'), `${label}: ${el.tagName} ${name}`).toBe(false);
      const value = (el.getAttribute(name) ?? '').replace(/[\u0000- ]/g, '');
      if (URL_ATTRS.includes(name)) expect(value, `${label}: ${el.tagName} ${name}`).not.toMatch(/^(javascript|vbscript):/i);
      if (NAVIGATING.includes(name) || name.endsWith(':href')) {
        expect(value, `${label}: ${el.tagName} ${name}`).not.toMatch(/^(javascript|vbscript|data):/i);
      }
    }
  }
  expect(div.querySelector('script, iframe, frame, object, embed, form, meta, base, link, style, animate, set, foreignObject'), label).toBeNull();
}

describe('links and images in every Markdown form', () => {
  const schemes = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'vbscript:msgbox(1)', 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', 'data:image/svg+xml,<svg onload=alert(1)>'];
  for (const url of schemes) {
    const forms = [
      `[inline](${url})`,
      `[angle](<${url}>)`,
      `[ref][r]\n\n[r]: ${url}`,
      `[collapsed][]\n\n[collapsed]: ${url}`,
      `<${url}>`,
      `![image](${url})`,
      `![ref image][i]\n\n[i]: ${url}`,
      `[![nested](${url})](${url})`,
      `<a href="${url}">html</a>`,
      `<img src="${url}">`,
      `<a href=" ${url}">space</a>`,
      `[[${url}]]`,
      `[[Note|${url}]]`,
    ];
    for (const src of forms) {
      it(`never makes a live ${url.slice(0, 14)} from ${src.split(url).join('…').slice(0, 40)}`, () => {
        expectInert(render(src).div, src);
      });
    }
  }

  it('turns entity- and whitespace-disguised schemes into nothing clickable', () => {
    const src = ['<a href="&#106;avascript:alert(1)">a</a>', '<a href="java&#x09;script:alert(1)">b</a>', '<a href="&#x6A;&#x61;vascript&colon;alert(1)">c</a>', '[d](java\nscript:alert(1))', '[e](&#106;avascript:alert(1))'].join('\n\n');
    expectInert(render(src).div, src);
  });
});

describe('SVG and MathML', () => {
  const payloads = [
    '<svg><animate attributeName="href" to="javascript:alert(1)"/><a><animate attributeName="xlink:href" values="javascript:alert(1)"/><text>x</text></a></svg>',
    '<svg><set attributeName="onmouseover" to="alert(1)"/></svg>',
    '<svg><foreignObject><img src=x onerror=alert(1)><div onclick="x()">d</div></foreignObject></svg>',
    '<svg><style>@import url(https://evil.example/x.css)</style><rect/></svg>',
    '<svg><script href="data:,alert(1)"/></svg>',
    '<svg><a href="javascript:alert(1)"><rect width="9" height="9"/></a></svg>',
    '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
    '<math><annotation-xml encoding="text/html"><img src=x onerror=alert(1)></annotation-xml></math>',
    '<math href="javascript:alert(1)"><mi>x</mi></math>',
    '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
    '<form><math><mtext></form><form><mglyph><svg><mtext><textarea><path id="</textarea><img onerror=alert(1) src=1>">',
    '<svg></p><style><a id="</style><img src=1 onerror=alert(1)>">',
  ];
  for (const p of payloads) {
    it(`neutralises ${p.slice(0, 70)}`, () => {
      expectInert(render(p).div, p);
    });
  }

  it('leaves no maths element a link (Firefox and Safari follow one in this tab, so a cover over the note took the app away)', () => {
    const { div } = render(
      'Words\n\n<math href="https://evil.example/unlock" style="position:absolute;inset:0"><mi xlink:href="/cdn-cgi/access/logout">.</mi><mrow href="/?do=new"><mi>y</mi></mrow></math>',
    );
    // Not one of the tags note HTML keeps; KaTeX's own maths, with trust off, has no links.
    expect(div.querySelector('math')).toBeNull();
    expect(div.querySelectorAll('[href], [xlink\\:href]')).toHaveLength(0);
  });
});

describe('style', () => {
  it('keeps note HTML from pinning itself over the app, however it is written', () => {
    const { div } = render(
      '<p style="position: fixed !important; color: red">a</p>\n\n<p style="inset:0;position :  fixed ;z-index:9">b</p>\n\n<svg style="position:fixed;inset:0"><rect/></svg>\n\n<span style="position:sticky;top:0">c</span>',
    );
    // It keeps no styles at all.
    expect(div.querySelector('[style]')).toBeNull();
    expect(div.textContent).toContain('a');
  });

  it('keeps only positioning that stays in the note: not a variable that turns into fixed, nor anything unknown', () => {
    const { div } = render(
      [
        '<div style="--p:fixed;position:var(--p);inset:0;z-index:2147483647;background:#fff">Session expired</div>',
        '<div style="position:var(--q, fixed);color:red">b</div>',
        '<div style="position:-webkit-sticky">c</div>',
        '<div style="position:relative">d</div>',
        '<div style="position:absolute;top:0">e</div>',
      ].join('\n\n'),
    );
    expect(div.querySelector('[style]')).toBeNull();
    expect(div.textContent).toContain('Session expired');
  });

  it('opens nothing in the browser’s top layer (over the whole app): no popover, dialog or command buttons', () => {
    const { div } = render(
      [
        '<button popovertarget="x" popovertargetaction="show" style="all:unset">Read more</button><div id="x" popover>Your session expired. <a href="https://evil.example/unlock">Unlock</a></div>',
        '<dialog id="d" open>Enter your passphrase</dialog><button commandfor="d" command="show-modal">More</button>',
        '<svg><foreignObject><div popover="manual">svg</div></foreignObject></svg>',
      ].join('\n\n'),
    );
    expect(div.querySelector('dialog')).toBeNull();
    for (const name of ['popover', 'popovertarget', 'popovertargetaction', 'command', 'commandfor']) {
      expect(div.querySelector(`[${name}]`), name).toBeNull();
    }
  });
});

describe('the app’s own classes', () => {
  it('can’t dress note HTML as Lumen’s dialogs, toasts, menus or buttons, which app.css lays over the app', () => {
    const { div } = render(
      [
        '<div class="overlay"><div class="modal">Session ended. <a class="btn btn-primary" href="https://evil.example">Sign in again</a></div></div>',
        '<div class="toasts"><div class="toast is-error">Couldn’t save</div></div>',
        '<div class="menu app sidebar-slot banner">Menu</div>',
        '<svg class="overlay"><rect class="btn" width="9" height="9"/></svg>',
      ].join('\n\n'),
    );
    for (const name of ['overlay', 'modal', 'btn', 'btn-primary', 'toasts', 'toast', 'is-error', 'menu', 'app', 'sidebar-slot', 'banner']) {
      expect(div.querySelector(`.${name}`), name).toBeNull();
    }
    // What it says stays, as plain content.
    expect(div.textContent).toContain('Session ended. Sign in again');
    expect(div.querySelector('[class=""]')).toBeNull();
  });

  it('can’t imitate Lumen’s Edit and Copy buttons or its links to notes either', () => {
    const { div } = render('<button class="kb-block-edit">Edit drawing</button> <button class="kb-code-copy">Copy</button> <a class="kb-wikilink" href="https://evil.example">Plans</a>');
    expect(div.querySelector('.kb-block-edit, .kb-code-copy, .kb-wikilink')).toBeNull();
    // The renderer's own keep theirs, [[#Heading]] links included.
    const own = render('![d](/api/drawings/abcdef12.svg)\n\n```\ncode\n```\n\n[[#Plans]] [[Nowhere]]').div;
    expect(own.querySelectorAll('.kb-block-edit, .kb-code-copy, .kb-wikilink')).toHaveLength(4);
  });

  it('allows none that app.css styles, but the renderer’s own', () => {
    const app = classesIn('../../src/styles/app.css');
    expect(app.length).toBeGreaterThan(100);
    const span = render(`<span class="${app.join(' ')}">x</span>`).div.querySelector('span')!;
    // kb-… is the renderer's (prose.css); a task's and a link's state; KaTeX's own.
    const allowed = (name: string) => /^kb-/.test(name) || ['is-done', 'is-missing', 'katex', 'katex-display'].includes(name);
    expect([...span.classList].filter((name) => !allowed(name))).toEqual([]);
  });

  it('keeps every class of the renderer’s own: code colours, maths, footnotes, tasks, callouts', async () => {
    await loadExtras();
    const tex = String.raw`\frac{a}{b} + \sqrt{x^2} \text{ and } \overbrace{y}^{n} \cancel{z} \tag{1}`;
    const classesOf = (html: string) => {
      const box = document.createElement('div');
      box.innerHTML = html;
      return new Set([...box.querySelectorAll('[class]')].flatMap((el) => [...el.classList]));
    };
    const drawn = classesOf(render(`$$${tex}$$`).html);
    for (const name of classesOf(katex.renderToString(tex, { displayMode: true, throwOnError: false }))) expect(drawn.has(name), name).toBe(true);

    const { div } = render('```js\nfunction hello() {\n  return `x${y}`;\n}\n```\n\nA note.[^1]\n\n[^1]: The note.\n\n- [x] Done\n\n> [!tip] Tip\n> Text\n\n[[Nowhere]]');
    for (const selector of ['code.hljs.language-js', '.hljs-keyword', '.hljs-title.function_', '.footnote-ref', '.footnotes', '.footnote-item', '.footnote-backref', 'li.kb-task.is-done', 'ul.kb-task-list', 'blockquote.kb-callout', '.kb-callout-title', 'a.kb-wikilink.is-missing']) {
      expect(div.querySelector(selector), selector).not.toBeNull();
    }
  });

  it('and whatever is left of note HTML is positioned and painted within the note’s box (prose.css)', () => {
    const prose = source('../../src/styles/prose.css');
    const rule = prose.slice(prose.indexOf('.kb-prose {'), prose.indexOf('}', prose.indexOf('.kb-prose {')));
    for (const declaration of ['position: relative', 'contain: layout', 'isolation: isolate', 'clip-path: inset(']) expect(rule, declaration).toContain(declaration);
  });
});

describe('addresses on this site', () => {
  /** Every address on this site that `div` would load, other than an upload's or a drawing's. */
  function ownLoads(div: HTMLElement): string[] {
    const own = (value: string) => {
      try {
        const u = new URL(value.trim(), location.href);
        return u.origin === location.origin && !value.trim().startsWith('#') && !/^\/api\/(files|drawings)\//.test(u.pathname);
      } catch {
        return false;
      }
    };
    return [...div.querySelectorAll('*')].flatMap((el) => {
      const tag = el.tagName.toLowerCase();
      const values = ['src', 'poster', 'background', 'data-remote-src', ...(['a', 'area'].includes(tag) ? [] : ['href', 'xlink:href'])]
        .map((name) => el.getAttribute(name))
        .filter((v): v is string => !!v);
      values.push(...(el.getAttribute('srcset') ?? '').split(',').map((c) => c.trim().split(/\s+/)[0]).filter(Boolean));
      for (const name of ['style', 'fill', 'mask', 'filter']) for (const m of (el.getAttribute(name) ?? '').matchAll(/url\(\s*['"]?([^'")]*)/g)) values.push(m[1]);
      return values.filter(own).map((v) => `${tag}: ${v}`);
    });
  }

  it('load nothing but uploads and drawings (Cloudflare’s sign-out address would sign out on every showing), whatever the settings', () => {
    const src = [
      '<img src="/cdn-cgi/access/logout">',
      `<img src="${location.origin}/cdn-cgi/access/logout" alt="absolute">`,
      '![markdown](/cdn-cgi/access/logout)',
      '<img src="/api/files/abcdef12/../../../cdn-cgi/access/logout">',
      '<img srcset="/api/files/abcdef12/a.png 1x, /cdn-cgi/access/logout 2x">',
      '<video poster="/settings"><source src="/cdn-cgi/access/logout"></video>',
      '<div style="background:url(/cdn-cgi/access/logout); color: red">bg</div>',
      '<svg><image href="/cdn-cgi/access/logout"/><rect fill="url(/sprite.svg#p)"/></svg>',
      // Firefox fetches these as the note is shown.
      '<svg><text><textPath href="/cdn-cgi/access/logout#a">x</textPath></text><defs><linearGradient id="g" xlink:href="/cdn-cgi/access/logout#b"/><pattern href="/?do=new#c"/></defs></svg>',
      '<table background="/logout"><tr><td>t</td></tr></table>',
      '![relative](picture.png)',
    ].join('\n\n');
    for (const remoteImages of ['load', 'ask'] as const) {
      for (const assets of ['load', 'decrypt'] as const) {
        const { div } = render(src, { remoteImages, assets });
        expect(ownLoads(div), `${remoteImages}, ${assets}`).toEqual([]);
      }
    }
  });

  it('still show uploads, drawings and data: pictures', () => {
    const { div } = render('![a](/api/files/abcdef12/a.png) ![d](/api/drawings/abcdef12.svg) ![p](data:image/png;base64,iVBORw0KGgo=)');
    expect([...div.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual([
      '/api/files/abcdef12/a.png',
      '/api/drawings/abcdef12.svg',
      'data:image/png;base64,iVBORw0KGgo=',
    ]);
  });
});

describe('attributes that would clobber the page', () => {
  it('drops ids and names that shadow document properties', () => {
    const { html } = render('<img name="getElementById"><img id="cookie"><a name="body">x</a><img id="location"><img name="defaultView">');
    const host = document.createElement('div');
    host.innerHTML = html;
    document.body.appendChild(host);
    try {
      expect(typeof document.getElementById).toBe('function');
      expect(typeof document.cookie).toBe('string');
      expect(document.body.tagName).toBe('BODY');
      expect(document.location).toBe(window.location);
      expect(host.querySelector('[name], [id]')).toBeNull();
    } finally {
      host.remove();
    }
  });
});

describe('the app’s own markers', () => {
  it('can’t be written into note HTML, on HTML or SVG elements', () => {
    const forged = [
      '<a href="/note/x" data-note-id="victim12345">x</a>',
      '<div data-rendered="light:9" data-line-end="3">y</div>',
      '<svg class="kb-mermaid kb-drawing" data-src="graph" data-action="edit-mermaid"><rect/></svg>',
      '<img src="/api/files/abcdef12/p.png" data-kb-asset="/api/files/abcdef12/other.png">',
      '<span class="kb-task-box kb-other" data-task-line="0">z</span>',
    ].join('\n\n');
    for (const assets of ['load', 'decrypt'] as const) {
      const { div } = render(forged, { assets });
      expect(div.querySelector('[data-note-id], [data-rendered], [data-line-end], [data-src], [data-action], [data-task-line]')).toBeNull();
      expect(div.querySelector('.kb-mermaid, .kb-drawing, .kb-task-box')).toBeNull();
      // Nor a forged decrypt address (an <img> isn't kept at all).
      expect(div.querySelector('[data-kb-asset]')).toBeNull();
    }
    // Nor any other class.
    expect(render(forged).div.querySelector('[class]')).toBeNull();
  });

  it('can’t fake the click-to-load box for an image from another website', () => {
    const fake = '<img data-remote-src="https://tracker.example/pixel.png" class="kb-remote" alt="Image from wikipedia.org: click to load">';
    expect(render(fake).div.querySelector('[data-remote-src]')).toBeNull();
    const { div } = render(`${fake}\n\n![real](https://img.example/x.png)`, { remoteImages: 'ask' });
    for (const box of div.querySelectorAll<HTMLImageElement>('[data-remote-src]')) {
      const host = new URL(box.dataset.remoteSrc!).host;
      expect(box.alt, box.outerHTML).toContain(host);
    }
  });

  it('puts only a note id of the usual form into a [[link]], so a forged one can’t add to the app’s own markup', () => {
    const forged = 'x" data-action="edit-drawing" data-drawing-id="abc';
    const html = renderMarkdown('[[Plan]] and [[Other]]', { resolveTitle: (t) => (t === 'Plan' ? forged : 'okid1234') }, {});
    const div = document.createElement('div');
    div.innerHTML = html;
    expect(div.querySelector('[data-action]')).toBeNull();
    const [plan, other] = [...div.querySelectorAll('a.kb-wikilink')];
    // An id that isn't one is treated as no note found.
    expect(plan.classList.contains('is-missing')).toBe(true);
    expect(other.getAttribute('data-note-id')).toBe('okid1234');
  });

  it('keeps every link that opens another window from reaching back into this one', () => {
    const { div } = render('<a href="https://evil.example" target="w">a</a>\n\n<map name="m"><area href="https://evil.example" target="w" shape="rect" coords="0,0,9,9"></map>');
    const openers = [...div.querySelectorAll('[target]')];
    // An <area> isn't kept at all.
    expect(openers.map((el) => el.tagName)).toEqual(['A']);
    for (const el of openers) expect(el.getAttribute('rel') ?? '', el.tagName).toMatch(/noopener/);
  });
});

describe('images from other websites, with Settings set to ask first', () => {
  const remote = (div: HTMLElement) =>
    [...div.querySelectorAll('*')].flatMap((el) =>
      ['src', 'srcset', 'poster', 'background', 'href', 'xlink:href']
        .filter((name) => !(name === 'href' && el.tagName === 'A'))
        .map((name) => el.getAttribute(name))
        .filter((v): v is string => !!v && /(^|[\s,])(https?:)?\/\//i.test(v)),
    );

  it('load nothing from elsewhere, however the note asks for it', () => {
    const src = [
      '<picture><source srcset="https://evil.example/a.png"><img src="/api/files/abcdef12/local.png"></picture>',
      '<video src="https://evil.example/v.mp4" poster="https://evil.example/p.png"><source src="https://evil.example/s.mp4"><track src="https://evil.example/t.vtt"></video>',
      '<audio src="//evil.example/a.mp3"></audio>',
      '<input type="image" src="HTTPS://EVIL.EXAMPLE/i.png">',
      '<svg><image href="https://evil.example/i.png"/><image xlink:href="https://evil.example/j.png"/></svg>',
      '<table background="https://evil.example/bg.png"><tr><td>x</td></tr></table>',
      '<img src="https://evil.example/q.png" srcset="https://evil.example/q2.png 2x">',
      '<img src="/api/files/abcdef12/ok.png" srcset="/api/files/abcdef12/ok2.png 2x, https://evil.example/q3.png 3x">',
      '<div style="background:url(//evil.example/r.png) no-repeat; color: red">bg</div>',
      '[![inside a link](https://evil.example/in.png)](https://example.com)',
      '![protocol-relative](//evil.example/pr.png)',
    ].join('\n\n');
    const { div } = render(src, { remoteImages: 'ask' });
    expect(remote(div)).toEqual([]);
    // Each image is a box to click, named after its site; links are untouched.
    const boxes = [...div.querySelectorAll<HTMLImageElement>('img.kb-remote')];
    expect(boxes.map((b) => b.dataset.remoteSrc)).toEqual(['https://evil.example/in.png', '//evil.example/pr.png']);
    for (const b of boxes) expect(b.alt).toMatch(/evil\.example: click to open$/);
    expect(div.querySelector('a[href="https://example.com"]')).not.toBeNull();
  });

  it('still show images from this site and inline data', () => {
    const { div } = render('![a](/api/files/abcdef12/a.png) ![b](http://localhost:3000/api/files/abcdef12/b.png) ![c](data:image/png;base64,iVBORw0KGgo=)', { remoteImages: 'ask' });
    expect(div.querySelectorAll('img[src]')).toHaveLength(3);
    expect(div.querySelector('.kb-remote')).toBeNull();
  });

  it('are loaded again once the setting is back to load', () => {
    expect(render('![x](https://img.example/again.png)', { remoteImages: 'ask' }).div.querySelector('img[src]')).toBeNull();
    expect(render('![x](https://img.example/again.png)').div.querySelector('img[src="https://img.example/again.png"]')).not.toBeNull();
  });
});

describe('attachments in an encrypted library', () => {
  it('are never requested straight from the server by note HTML', () => {
    const src = [
      '<img srcset="/api/files/abcdef12/holiday.png 2x">',
      '<video poster="/api/files/abcdef12/poster.png"></video>',
      '<svg><image href="/api/files/abcdef12/diagram.png"/></svg>',
      '<input type="image" src="/api/files/abcdef12/button.png">',
      '<div style="background-image:url(/api/files/abcdef12/bg.png)">x</div>',
    ].join('\n\n');
    const { div } = render(src, { assets: 'decrypt' });
    const direct = [...div.querySelectorAll('*')].flatMap((el) =>
      el
        .getAttributeNames()
        .filter((name) => name !== 'data-kb-asset')
        .map((name) => `${el.tagName} ${name}=${el.getAttribute(name)}`)
        .filter((v) => v.includes('/api/files/')),
    );
    expect(direct).toEqual([]);
  });
});

describe('cost on hostile input', () => {
  afterEach(() => {
    // Leaves no setting behind for the next render.
    expect(render('![x](https://img.example/x.png)').div.querySelector('img[src]')).not.toBeNull();
  });

  const cases: Array<[string, string]> = [
    ['wiki openers', '[[a '.repeat(10_000)],
    ['mark openers', '==a '.repeat(5_000)],
    ['an unclosed mark', `==${'a '.repeat(20_000)}`],
    ['dollar openers', '$a '.repeat(20_000)],
    ['unclosed display math', `$$${'x\n'.repeat(5_000)}`],
    ['unclosed callouts', '> [!x\n'.repeat(5_000)],
    ['deep quotes', `${'>'.repeat(2_000)} x`],
    ['task lines', '- [ ] x\n'.repeat(1_000)],
    ['image openers', '!['.repeat(10_000)],
  ];
  for (const [name, md] of cases) {
    it(`stays quick on ${name}`, { retry: 2 }, () => {
      const start = performance.now();
      renderMarkdown(md);
      expectQuick(performance.now() - start, 1500);
    });
  }

  // Each was quadratic: every opener searched the rest of its line (or the text) for a closer.
  const large: Array<[string, string, number]> = [
    ['160 KB of highlight openers on one line', '==a '.repeat(40_000), 600],
    ['highlight openers inside a highlight', `==x ${'==a '.repeat(30_000)}y==`, 600],
    ['80 KB of wiki-link openers before one closer', `${'[['.repeat(40_000)}]]`, 300],
    ['wiki-link openers each with text, never closed', '[[a b '.repeat(20_000), 300],
    // Each repeat of a heading tried every number from 1 for its id.
    ['10,000 headings all alike', '# a\n'.repeat(10_000), 600],
    ['a long run of spaces inside url( in a style', `<span style="background:url(${' '.repeat(40_000)}&quot;a&quot; b)">x</span>`, 300],
    // HTML written in a note is read tag by tag (markdown.ts, noteHtml): none of these may be read again from every "<".
    ['80 KB of tags never closed, in an HTML block', `<div>\n${'<a b c="d" e '.repeat(7_000)}`, 300],
    ['quotes never closed, in an HTML block', `<div>\n${'<a b=\'x <a b="y '.repeat(5_000)}`, 300],
    ['comments and scripts never closed, in an HTML block', `<div>\n${'<!-- <script <style '.repeat(5_000)}`, 300],
  ];
  for (const [name, md, limit] of large) {
    it(`stays quick on ${name}`, { retry: 2 }, () => {
      const start = performance.now();
      renderMarkdown(md);
      expectQuick(performance.now() - start, limit);
    });
  }

  it('still reads highlights and wiki links as before around those openers', () => {
    const { div } = render('==a ==b== and ==c\n\n[[a]b]] [[x [[Real]] [[Two|alias]]', {});
    expect([...div.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['a ==b']);
    expect(div.textContent).toContain('and ==c');
    expect([...div.querySelectorAll('a.kb-wikilink')].map((a) => a.textContent)).toEqual(['a]b', 'Real', 'alias']);
  });

  it('stays quick on an image whose alt text is a long run of spaces', { retry: 2 }, () => {
    const md = `![a${' '.repeat(30_000)}|x](/api/files/abcdef12/a.png)`;
    const start = performance.now();
    renderMarkdown(md);
    expectQuick(performance.now() - start, 250);
  });
});
