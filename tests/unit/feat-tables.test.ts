/**
 * Tables in the editor (src/lib/mdTables.ts): where they are and where their cells are, found by the
 * rules reading view (markdown-it) uses, so live preview draws exactly the tables reading view draws.
 * Checked against markdown-it itself, on ordinary tables and on the edge cases of its rules.
 */
import markdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import { cellCaret, cellIndexAt, emptyRow, findTables, tableCells } from '../../src/lib/mdTables';
import { findMathBlocks } from '../../src/lib/mathSyntax';
import { expectQuick } from './timing';

const md = markdownIt();

/** Tables as markdown-it finds them: each table's first and last line, 1-based. */
function markdownItTables(src: string) {
  const out: Array<{ start: number; end: number }> = [];
  for (const t of md.parse(src, {})) {
    if (t.type === 'table_open' && t.map && t.level === 0) out.push({ start: t.map[0] + 1, end: t.map[1] });
  }
  return out;
}

function tablesIn(src: string) {
  return findTables(src, findMathBlocks(src));
}

const cellText = (row: string) => tableCells(row).map((c) => row.slice(c.from, c.to));

describe('finding tables', () => {
  const cases: Record<string, string> = {
    'an ordinary table': '| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |',
    'no outer pipes': 'a | b\n--|--\n1 | 2',
    'one column': '| a |\n| --- |\n| x |',
    'alignment colons': '| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 | 3 |',
    'no body rows': 'a|b\n-|-',
    'after a paragraph line': 'Some text\n| a | b |\n|---|---|\n| 1 | 2 |',
    'a line without pipes goes on the table': '| a | b |\n|---|---|\n| 1 | 2 |\nplain line',
    'a heading ends it': '| a | b |\n|---|---|\n| 1 | 2 |\n# Heading',
    'a list ends it': '| a | b |\n|---|---|\n| 1 | 2 |\n- item\n1. one',
    'a quote ends it': '| a | b |\n|---|---|\n| 1 | 2 |\n> quote',
    'a rule ends it': '| a | b |\n|---|---|\n| 1 | 2 |\n***',
    'a dashed rule ends it': '| a | b |\n|---|---|\n| 1 | 2 |\n---',
    'a fence ends it': '| a | b |\n|---|---|\n| 1 | 2 |\n```\ncode | x\n```',
    'an indented line ends it': '| a | b |\n|---|---|\n    | 1 | 2 |',
    'two tables': '| a | b |\n|---|---|\n| 1 | 2 |\n\n| c |\n|---|\n| 3 |',
    'header and delimiter counts differ': '| a | b |\n| --- |\n| 1 | 2 |',
    'a setext heading': '|a|\n-',
    'a list item with a pipe': '- a | b\n- c',
    'in a fenced block': '```\n| a | b |\n|---|---|\n```\n\nafter',
    'in a tilde fence': '~~~md\n| a | b |\n|---|---|\n~~~',
    'a header that starts like a list item': '- a | b\n--|--\n1|2',
    'escaped pipes': '| a \\| b | c |\n|---|---|\n| 1 | 2 |',
    'pipes in code still split': '| a | b |\n|---|---|\n| `x|y` | 2 |',
    'HTML under a table is a row': '| a | b |\n|---|---|\n| 1 | 2 |\n<div>x</div>',
    'an empty delimiter cell': '| a | b | c |\n|---||---|',
    'blank line between': '| a | b |\n\n|---|---|',
    'after a line that starts with inline code': '```npm i``` installs it\n\n| a | b |\n|---|---|\n| 1 | 2 |',
  };
  for (const [name, src] of Object.entries(cases)) {
    it(`agrees with reading view: ${name}`, () => {
      expect(tablesIn(src)).toEqual(markdownItTables(src));
    });
  }

  it('steps over display maths', () => {
    const src = '$$\n| a | b |\n|---|---|\n$$\n\n| c | d |\n|---|---|';
    expect(tablesIn(src)).toEqual([{ start: 6, end: 7 }]);
  });

  it('leaves tables inside quotes to the quote', () => {
    expect(tablesIn('> | a | b |\n> |---|---|\n> | 1 | 2 |')).toEqual([]);
  });

  it('stays quick on a long note full of pipes', () => {
    const rows = Array.from({ length: 20_000 }, (_, i) => (i % 50 === 0 ? '' : i % 50 === 1 ? '| h | i |\n|---|---|' : `| ${i} | ${'x|'.repeat(5)} |`));
    const src = rows.join('\n');
    const start = performance.now();
    const found = tablesIn(src);
    expectQuick(performance.now() - start, 150);
    expect(found.length).toBe(400);
  });
});

describe('table cells', () => {
  it('splits a row at its pipes, outer pipes and spaces left out', () => {
    expect(cellText('| a | b |')).toEqual(['a', 'b']);
    expect(cellText('a | b')).toEqual(['a', 'b']);
    expect(cellText('  |  spaced out  |x|  ')).toEqual(['spaced out', 'x']);
  });

  it('keeps empty cells, and an escaped pipe in its cell', () => {
    expect(cellText('| | b |')).toEqual(['', 'b']);
    expect(cellText('|  |  |')).toEqual(['', '']);
    expect(cellText('| a \\| b | c |')).toEqual(['a \\| b', 'c']);
    // An escaped pipe at the end is text, not the row's closing pipe.
    expect(cellText('| a | b \\|')).toEqual(['a', 'b \\|']);
  });

  it('knows which cell an offset is in', () => {
    const row = '| one | two | three |';
    expect(cellIndexAt(row, 0)).toBe(0);
    expect(cellIndexAt(row, row.indexOf('one'))).toBe(0);
    expect(cellIndexAt(row, row.indexOf('two') + 1)).toBe(1);
    expect(cellIndexAt(row, row.indexOf('three'))).toBe(2);
    expect(cellIndexAt(row, row.length)).toBe(2);
  });

  it('puts the cursor after a cell’s text, or inside an empty cell', () => {
    const row = '| one |   | x |';
    const cells = tableCells(row);
    expect(cellCaret(cells[0])).toBe(row.indexOf('one') + 3);
    expect(cellCaret(cells[1])).toBe(row.indexOf('|   |') + 2);
    expect(emptyRow(3)).toBe('|  |  |  |');
    expect(cellCaret(tableCells(emptyRow(2))[0])).toBe(2);
  });
});
