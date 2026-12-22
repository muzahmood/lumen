/**
 * Giving a task another due date from the Tasks view: the date on its line is changed where it's
 * written ("📅 2026-11-20" or "due:2026-11-20"), added at the end as "📅 …" when it had none (as /due
 * writes it, and as a repeating task's next one gets its date), or taken off.
 */
import { DUE, type Task } from './tasks';
import { todayIso } from './utils';

/** Where the spaces and tabs just before `end` in `text` start (stepping back, so a long run is quick). */
function spacesBefore(text: string, end: number): number {
  let at = end;
  while (at > 0 && (text[at - 1] === ' ' || text[at - 1] === '\t')) at--;
  return at;
}

/** `line` with its due date set to `due`, or taken off for null. A Windows line ending stays. */
export function withDue(line: string, due: string | null): string {
  const cr = line.endsWith('\r') ? '\r' : '';
  let body = cr ? line.slice(0, -1) : line;
  const m = DUE.exec(body);
  if (m) {
    if (due) body = body.slice(0, m.index) + m[0].replace(m[1], due) + body.slice(m.index + m[0].length);
    // Taken off with the spaces before it, found by stepping back rather than by a pattern (which a long
    // run of spaces would make slow).
    else body = body.slice(0, spacesBefore(body, m.index)) + body.slice(m.index + m[0].length);
  } else if (due) {
    body = `${body.slice(0, spacesBefore(body, body.length))} 📅 ${due}`;
  }
  return body + cr;
}

/**
 * Note text `md` with `task`'s due date changed: found at its line, or (lines added or removed above
 * it since) wherever its line is now. Null when it isn't there any more (changed since).
 */
export function rescheduleIn(md: string, task: Pick<Task, 'line' | 'raw'>, due: string | null): string | null {
  const lines = md.split('\n');
  const i = task.line < lines.length && lines[task.line] === task.raw ? task.line : lines.indexOf(task.raw);
  if (i < 0) return null;
  lines[i] = withDue(lines[i], due);
  return lines.join('\n');
}

/** The local date `days` from today, as YYYY-MM-DD. */
export function daysFromToday(days: number, now = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 12);
  return todayIso(d);
}
