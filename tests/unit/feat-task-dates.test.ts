/**
 * Giving a task another due date from the Tasks view (src/lib/taskDates.ts): changed where it's
 * written, added as "📅 …" when it had none, taken off for none, and the task found again if lines
 * moved, never another line.
 */
import { describe, expect, it } from 'vitest';
import { daysFromToday, rescheduleIn, withDue } from '../../src/lib/taskDates';
import { parseTasks } from '../../src/lib/tasks';

describe('a task’s due date', () => {
  it('changes where it’s written, either way of writing it', () => {
    expect(withDue('- [ ] call Sam 📅 2026-11-17', '2026-11-20')).toBe('- [ ] call Sam 📅 2026-11-20');
    expect(withDue('- [ ] send invoice due:2026-11-10 #work', '2026-11-20')).toBe('- [ ] send invoice due:2026-11-20 #work');
  });

  it('is added as /due writes it when the task had none, and taken off for none', () => {
    expect(withDue('- [ ] tidy desk  ', '2026-11-20')).toBe('- [ ] tidy desk 📅 2026-11-20');
    expect(withDue('- [ ] water 🔁 every week 📅 2026-11-17', null)).toBe('- [ ] water 🔁 every week');
    expect(withDue('- [ ] invoice due:2026-11-10 #work', null)).toBe('- [ ] invoice #work');
    expect(withDue('- [ ] no date at all', null)).toBe('- [ ] no date at all');
  });

  it('keeps a Windows line ending, and reads back as the date set', () => {
    const line = withDue('- [ ] call Sam\r', '2026-12-01');
    expect(line).toBe('- [ ] call Sam 📅 2026-12-01\r');
    expect(parseTasks(line.replace('\r', ''))[0].due).toBe('2026-12-01');
  });

  it('finds the task again when lines moved, and says so when it’s gone', () => {
    const before = '- [ ] one\n- [ ] two';
    const [, two] = parseTasks(before);
    expect(rescheduleIn(`A line added on top\n${before}`, two, '2026-11-20')).toBe('A line added on top\n- [ ] one\n- [ ] two 📅 2026-11-20');
    expect(rescheduleIn('- [ ] one\n- [ ] two, changed', two, '2026-11-20')).toBeNull();
  });

  it('counts days from today in local time, across the end of a month and a year', () => {
    expect(daysFromToday(0, new Date(2026, 11, 31, 23, 30))).toBe('2026-12-31');
    expect(daysFromToday(1, new Date(2026, 11, 31, 23, 30))).toBe('2027-01-01');
    expect(daysFromToday(7, new Date(2026, 1, 25, 0, 5))).toBe('2026-03-04');
  });
});

describe('a task’s due date, on a hostile line', () => {
  it('stays quick on a line with a very long run of spaces', async () => {
    const { expectQuick } = await import('./timing');
    const line = `- [ ] task${' '.repeat(100_000)}x`;
    const start = performance.now();
    withDue(line, '2026-11-20');
    withDue(`${line} due:2026-11-20`, null);
    expectQuick(performance.now() - start, 50);
  });
});
