/**
 * Code in a note as reading view (markdown-it) reads it, for the list's summary and the Tasks view
 * (shared/noteText.ts): fences under list items, indented code blocks, inline code that starts a line
 * with backticks, and Mermaid diagrams in either kind of fence. A task the Tasks view lists can be
 * ticked from there, which edits its line, so a line reading view shows as code must never be one.
 * And the summary is made in the Worker on every save, so it stays quick on a note at the size limit.
 */
import markdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import { linesOutsideCode, makeInfo } from '../../shared/noteText';
import { findMathBlocks } from '../../src/lib/mathSyntax';
import { findTables } from '../../src/lib/mdTables';
import { parseTasks } from '../../src/lib/tasks';
import { expectQuick } from './timing';

const info = (md: string) => JSON.parse(makeInfo(md)) as { t?: [number, number]; d?: number; w?: number; im?: number };
const texts = (md: string) => parseTasks(md).map((t) => t.text);
const lines = (md: string) => {
  const out: number[] = [];
  linesOutsideCode(md, (_line, i) => out.push(i));
  return out;
};

describe('tasks and code, as reading view reads it', () => {
  it('leaves out a fence under a list item, however far it’s indented', () => {
    const md = ['1. Install', '    ```sh', '    - [ ] not a task', '    ```', '- [ ] real'].join('\n');
    expect(texts(md)).toEqual(['real']);
    expect(info(md).t).toEqual([0, 1]);
    expect(texts('- item\n\n      ~~~\n      - [x] not this either\n      ~~~\n- [ ] real')).toEqual(['real']);
  });

  it('leaves out an indented code block, after a blank line or at the start', () => {
    expect(texts('Example:\n\n    - [ ] not a task\n    - [x] nor this\n\n- [ ] real')).toEqual(['real']);
    expect(texts('    - [ ] code from the first line')).toEqual([]);
    expect(texts('- item\n\n      - [ ] code inside the item')).toEqual([]);
    // Five spaces or more after the marker: the item's own text is code.
    expect(texts('-     [ ] code\n- [ ] real')).toEqual(['real']);
  });

  it('still finds tasks nested with four spaces or a tab, with a blank line between or not', () => {
    expect(texts('- [ ] a\n    - [ ] b\n\t\t- [ ] c')).toEqual(['a', 'b', 'c']);
    expect(texts('- [ ] a\n\n    - [ ] b')).toEqual(['a', 'b']);
    expect(texts('1. [ ] a\n\n    - [ ] b')).toEqual(['a', 'b']);
    expect(parseTasks('- [ ] a\n    - [ ] b').map((t) => t.depth)).toEqual([0, 2]);
  });

  it('doesn’t take a line of inline code for a fence, which would hide every later task', () => {
    const md = 'Run ```npm i``` first:\n```npm i``` then\n- [ ] after it';
    expect(texts(md)).toEqual(['after it']);
    expect(texts('``` `inline` ```\n- [ ] after it too')).toEqual(['after it too']);
  });

  it('ends a fence with the list item it’s in, and only closes one with a fence indented as little as its own', () => {
    expect(texts('- item\n  ```\n  - [ ] code\n- [ ] the next item')).toEqual(['the next item']);
    // Indented four past where the fence's text starts, the closing line is code too.
    expect(texts('```\ncode\n    ```\n- [ ] still code')).toEqual([]);
    expect(texts('- item\n  ```\n  code\n  ```\n- [ ] real')).toEqual(['real']);
  });

  it('carries text on with a line indented further, rather than starting code (as before)', () => {
    expect(texts('- [ ] a\n          - [ ] deep')).toEqual(['a', 'deep']);
    expect(texts('Some text\n    ```\n- [ ] real')).toEqual(['real']);
  });

  it('keeps quotes, callouts and Windows line ends as before', () => {
    expect(texts('> - [ ] a\n>     - [ ] b')).toEqual(['a', 'b']);
    expect(texts('> ```\n> - [ ] code\n- [ ] real')).toEqual(['real']);
    expect(texts('Text\r\n\r\n    - [ ] code\r\n- [ ] real\r\n')).toEqual(['real']);
  });

  it('reads a fence opened on a list item’s own line as code: no formula, table or task in it', () => {
    const math = '- ```latex\n  $$\n  E = mc^2\n  $$\n  ```';
    const table = '- ```\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n  ```';
    expect(findMathBlocks(math)).toEqual([]);
    expect(findTables(table)).toEqual([]);
    expect(texts('> - ~~~\n>   - [ ] code\n>   ~~~\n- [ ] real')).toEqual(['real']);
    // After it closes, the item goes on as before.
    expect(findMathBlocks(`${math}\n  $$\n  x\n  $$`)).toEqual([{ start: 6, end: 8, tex: '  x' }]);
  });

  it('passes every line outside code, blank ones too, and none inside it', () => {
    expect(lines('a\n\n    code\n\nb\n```\nc\n```\nd')).toEqual([0, 1, 3, 4, 8]);
  });

  /** Lines markdown-it renders as tick boxes, and lines it puts in code blocks. */
  const reader = markdownIt({ html: true, linkify: true, typographer: true, breaks: true });
  function readingView(md: string) {
    const tokens = reader.parse(md, {});
    const tasks = new Set<number>();
    const code = new Set<number>();
    tokens.forEach((t, i) => {
      if ((t.type === 'fence' || t.type === 'code_block') && t.map) for (let l = t.map[0]; l < t.map[1]; l++) code.add(l);
      const para = tokens[i - 1];
      if (t.type === 'inline' && para?.type === 'paragraph_open' && tokens[i - 2]?.type === 'list_item_open' && /^\[[ xX]\](?:[  ]|$)/.test(t.content)) {
        tasks.add(para.map![0]);
      }
    });
    return { tasks, code };
  }

  it('agrees with reading view on 3,000 generated notes: no line in code is a task, and no task in it is left out', () => {
    // A small deterministic generator, so a failure always reproduces.
    let seed = 2026;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const indents = ['', '', '', ' ', '  ', '   ', '    ', '      ', '        ', '\t', '\t\t', '> ', '>     ', '  > '];
    const bodies = ['- [ ] task', '* [x] done', '1. [ ] num', '-     [ ] wide', '- item', '1.', 'text', '', '', '```', '```js', '~~~', '````', '```npm i```', '# Head', '---', '    code', '- ```', '1. ~~~js'];
    for (let n = 0; n < 3000; n++) {
      const md = Array.from({ length: 2 + rand(8) }, () => indents[rand(indents.length)] + bodies[rand(bodies.length)]).join('\n');
      const { tasks, code } = readingView(md);
      const listed = parseTasks(md).map((t) => t.line);
      expect(listed.filter((l) => code.has(l)), JSON.stringify(md)).toEqual([]);
      expect([...tasks].filter((l) => !listed.includes(l)), JSON.stringify(md)).toEqual([]);
    }
  });
});

describe('Mermaid diagrams, for has:diagram', () => {
  it('counts tilde fences too, and the name as reading view reads it', () => {
    expect(info('~~~mermaid\ngraph TD\n~~~').d).toBe(1);
    expect(info('```Mermaid\na\n```\n~~~ mermaid title\nb\n~~~').d).toBe(2);
    expect(info('```mermaidjs\na\n```').d).toBeUndefined();
  });

  it('doesn’t count one written inside another code block, or in inline code', () => {
    expect(info('````md\n```mermaid\ngraph TD\n```\n````').d).toBeUndefined();
    expect(info('Example:\n\n    ```mermaid\n    graph TD\n    ```').d).toBeUndefined();
    expect(info('Write ```mermaid``` to start one.').d).toBeUndefined();
  });

  it('counts one in a quote or under a list item', () => {
    expect(info('> ```mermaid\n> graph TD\n> ```\n- step\n    ```mermaid\n    graph LR\n    ```').d).toBe(2);
  });
});

describe('cost at the size limit', () => {
  // About 1.8 MB, the most a note can hold: the Worker makes this summary on every save of it.
  const big = (block: (i: number) => string) => {
    const parts: string[] = [];
    for (let i = 0, size = 0; size < 1_800_000; i++) {
      const b = block(i);
      parts.push(b);
      size += b.length + 1;
    }
    return parts.join('\n');
  };
  /** The fastest of a few runs once warmed up: what the code costs, not a pause for garbage collection. */
  const fastest = (task: () => unknown) => {
    task();
    task();
    let best = Infinity;
    for (let run = 0; run < 3; run++) {
      const start = performance.now();
      task();
      best = Math.min(best, performance.now() - start);
    }
    return best;
  };
  const prose = big((i) => `Paragraph ${i}: it’s plain prose that doesn't stop, words after words after words.\n`);

  // Limits several times what these take now, and below what they took before (about 16, 150 and 38 ms
  // on the desktop the limits were set on): the second is a note of nothing but short task lines.
  const cases: Array<[string, string, number]> = [
    ['prose', prose, 25],
    ['tasks, code and pictures', big((i) => `## ${i}\n\nText ${i}, it’s here.\n- [ ] task ${i}\n- [x] done ${i}\n${i % 10 ? '' : '```js\nx()\n```'}${i % 25 ? '' : `![p](/api/files/abcdef${i}/p.png)`}\n`), 110],
    ['Japanese', big(() => '私は東京に住んでいます。'.repeat(20)), 25],
  ];
  for (const [name, md, limit] of cases) {
    it(`stays quick on ${name}`, { retry: 2 }, () => {
      expectQuick(fastest(() => makeInfo(md)), limit);
    });
  }
});
