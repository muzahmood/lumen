/**
 * Tasks in a note's Markdown, with fields as Obsidian's Tasks plugin writes them (or in words):
 *   📅 / due:  when it's due     ✅ / done:  when it was ticked     🔁 / repeat:  how it comes back
 */
import { linesOutsideCode } from '../../shared/noteText';
import { dateFormat, todayIso } from './utils';

export interface Task {
  /** 0-based line in the note. */
  line: number;
  /** The line exactly as written, to find the task again if lines moved. */
  raw: string;
  text: string;
  done: boolean;
  /** YYYY-MM-DD, or null. */
  due: string | null;
  doneOn: string | null;
  /** Only when repeatRule understands it. */
  repeat: string | null;
  depth: number;
}

export const DONE_ON = /(?:✅️?|\bdone:)[ \t]*(\d{4}-\d{2}-\d{2})\b/u;
/** Where a repeat rule's words end: the task's next field, a #tag, or a block id ending the line. */
const FIELD = String.raw`📅|✅|🔁|⏳|🛫|➕|❌|⏫|🔼|🔽|⏬|🔺|🆔|⛔|🏁|\bdue:|\bdone:|\brepeat:|#(?=[^\s#])|\^[\w-]+[ \t]*(?![^\r\n])`;
/** A character at a time (spaces with the one after), so a long run of spaces is read once, not from each. */
export const REPEAT = new RegExp(String.raw`(?:🔁️?|\brepeat:)[ \t]*(every\b(?:[ \t]*(?!${FIELD})[^ \t\r\n])*)`, 'iu');

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export interface RepeatRule {
  unit: 'day' | 'week' | 'month' | 'year' | 'weekdays';
  every: number;
  /** For 'weekdays': which days (0 Sunday … 6 Saturday). */
  days: number[];
  /** The next one counts from the day it's ticked, not from when it was due. */
  whenDone: boolean;
}

/** Null for anything not understood, so the task doesn't come back on a day nobody meant. */
export function repeatRule(words: string): RepeatRule | null {
  let w = words.trim().toLowerCase().replace(/\s+/g, ' ');
  const whenDone = /\bwhen done$/.test(w);
  w = w.replace(/,? ?when done$/, '').trim();
  const m = /^every (?:(\d{1,3}) )?(day|week|month|year)s?$/.exec(w);
  if (m) {
    const every = m[1] ? Number(m[1]) : 1;
    if (every < 1) return null;
    return { unit: m[2] as RepeatRule['unit'], every, days: [], whenDone };
  }
  if (w === 'every weekday') return { unit: 'weekdays', every: 1, days: [1, 2, 3, 4, 5], whenDone };
  const named = /^every ([a-z, ]+)$/.exec(w);
  if (named) {
    const parts = named[1].split(/,|\band\b/).map((p) => p.trim()).filter(Boolean);
    const days = parts.map((p) => DAY_NAMES.findIndex((d) => d === p || d.slice(0, 3) === p));
    if (days.length && days.every((d) => d >= 0)) return { unit: 'weekdays', every: 1, days: [...new Set(days)].sort(), whenDone };
  }
  return null;
}

const toDate = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
};

/** Whether a YYYY-MM-DD date is a day on the calendar: 2026-02-30 isn't (it would be read as 2 March). */
const isDay = (iso: string) => todayIso(toDate(iso)) === iso;

/** A month on from the 31st (or a year on from 29 February) clamps to the month's last day. */
export function nextDate(rule: RepeatRule, from: string): string {
  const d = toDate(from);
  if (rule.unit === 'day') d.setDate(d.getDate() + rule.every);
  else if (rule.unit === 'week') d.setDate(d.getDate() + 7 * rule.every);
  else if (rule.unit === 'month' || rule.unit === 'year') {
    const day = d.getDate();
    d.setDate(1);
    if (rule.unit === 'month') d.setMonth(d.getMonth() + rule.every);
    else d.setFullYear(d.getFullYear() + rule.every);
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, last));
  } else {
    do d.setDate(d.getDate() + 1);
    while (!rule.days.includes(d.getDay()));
  }
  return todayIso(d);
}

// Group 1 is everything before the box's contents, group 3 the contents. Quote markers are taken whole
// (as in TASK_LINE), else each "> " on a non-task line doubles the time.
export const BOX = /^((?=((?:[ \t]*>[ \t]?)*))\2[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[)([ xX])\]/;

/** Whether a line is a ticked task (true), an unticked one (false), or not a task (null). */
export function isTicked(line: string): boolean | null {
  const box = BOX.exec(line);
  return box ? box[3] !== ' ' : null;
}

// Not a regex: "[ \t]+$" retries from each space of a long run (100,000 spaces took 25 s to tick).
function trimEndSpaces(s: string): string {
  let end = s.length;
  while (end > 0 && (s.charCodeAt(end - 1) === 32 || s.charCodeAt(end - 1) === 9)) end--;
  return s.slice(0, end);
}

function withoutDone(line: string): string {
  const done = DONE_ON.exec(line);
  return done ? trimEndSpaces(line.slice(0, done.index)) + line.slice(done.index + done[0].length) : line;
}

/**
 * Ticking a task with a due date or a repeat stamps today's date; a repeating task also gives `next`, the
 * next occurrence to insert above it, as Obsidian's Tasks plugin does.
 */
export function tickTaskLine(line: string, done: boolean, today: string): { line: string; next: string | null } {
  // Windows line endings: the date goes before the "\r", and `next` gets one too.
  if (line.endsWith('\r')) {
    const ticked = tickTaskLine(line.slice(0, -1), done, today);
    return { line: `${ticked.line}\r`, next: ticked.next === null ? null : `${ticked.next}\r` };
  }
  const box = BOX.exec(line);
  if (!box) return { line, next: null };
  const was = box[3] !== ' ';
  if (was === done) return { line, next: null };
  const withBox = (l: string, tick: boolean) => l.replace(BOX, (_m, head: string) => `${head}${tick ? 'x' : ' '}]`);
  const repeatWords = REPEAT.exec(line)?.[1];
  const rule = repeatWords ? repeatRule(repeatWords) : null;
  // A due date that isn't a day on the calendar (2026-02-30) counts as written, but isn't counted from.
  const written = DUE.exec(line)?.[1] ?? null;
  const due = written && isDay(written) ? written : null;

  if (!done) return { line: withoutDone(withBox(line, false)), next: null };

  const stamp = !!written || !!rule;
  const ticked = trimEndSpaces(withBox(withoutDone(line), true));
  let next: string | null = null;
  if (rule) {
    const nextDue = nextDate(rule, rule.whenDone || !due ? today : due);
    const fresh = trimEndSpaces(withBox(withoutDone(line), false));
    next = written ? fresh.replace(DUE, (m, d: string) => m.replace(d, nextDue)) : `${fresh} 📅 ${nextDue}`;
  }
  return { line: stamp ? `${ticked} ✅ ${today}` : ticked, next };
}

// The quote prefix sits in a lookahead (never backtracked into), so deep "> " runs fail fast, not exponentially.
const TASK_LINE = /^(?=((?:[ \t]*>[ \t]?)*))\1([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+\[([ xX])\](?:[ \t]+(.*))?$/;
export const DUE = /(?:📅️?|\bdue:)[ \t]*(\d{4}-\d{2}-\d{2})\b/u;
export function plainTaskText(text: string): string {
  // Patterns stop at the next bracket, so a line of unclosed "![" is scanned once, not from each.
  // An impossible date stays visible so it can be put right.
  const dayOnly = (m: string, day: string) => (isDay(day) ? '' : m);
  return text
    .replace(DUE, dayOnly)
    .replace(DONE_ON, dayOnly)
    .replace(REPEAT, '')
    .replace(/!\[([^[\]]*)\]\([^()]*\)/g, '$1')
    .replace(/\[\[([^[\]|#]*)(?:#([^[\]|]*))?(?:\|([^[\]]*))?\]\]/g, (_m, t: string, h?: string, a?: string) => a || (h ? `${t} › ${h}` : t))
    .replace(/\[([^[\]]*)\]\([^()]*\)/g, '$1')
    .replace(/(\*\*|__|~~|==)/g, '')
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseTasks(md: string): Task[] {
  const out: Task[] = [];
  linesOutsideCode(md, (line, i, raw) => {
    const m = TASK_LINE.exec(line);
    if (!m) return;
    const body = m[4] ?? '';
    // An empty box (the journal template's "- [ ] ", say) isn't a task until it says something.
    if (!body.trim()) return;
    // Two spaces make a level, and so does a tab (as Obsidian indents).
    const indent = m[2].replace(/\t/g, '  ').length;
    const day = (found: RegExpExecArray | null) => (found && isDay(found[1]) ? found[1] : null);
    out.push({
      line: i,
      raw,
      text: plainTaskText(body),
      done: m[3] !== ' ',
      due: day(DUE.exec(body)),
      doneOn: day(DONE_ON.exec(body)),
      repeat: ((words) => (words && repeatRule(words) ? words.trim() : null))(REPEAT.exec(body)?.[1]),
      depth: Math.min(6, Math.floor(indent / 2)),
    });
  });
  return out;
}

const parsed = new Map<string, { text: string; tasks: Task[] }>();

/** parseTasks for note `id`, kept while its text is the same string. */
export function tasksOf(id: string, text: string): Task[] {
  const hit = parsed.get(id);
  if (hit && hit.text === text) return hit.tasks;
  // Most notes have no tasks at all: skip splitting them into lines.
  const tasks = /\[[ xX]\]/.test(text) ? parseTasks(text) : [];
  parsed.set(id, { text, tasks });
  return tasks;
}

/** Finds the task by line, else by its exact text if lines moved; null if it's gone. */
export function toggleTaskIn(md: string, task: Pick<Task, 'line' | 'raw'>, done: boolean, today: string): string | null {
  const lines = md.split('\n');
  let i = task.line < lines.length && lines[task.line] === task.raw ? task.line : lines.indexOf(task.raw);
  if (i < 0) {
    // Ticked or unticked elsewhere meanwhile: the same task with the other box (and maybe its date).
    const same = (l: string) => withoutDone(l.replace(BOX, '$1 ]'));
    const want = same(task.raw);
    i = task.line < lines.length && same(lines[task.line]) === want ? task.line : lines.findIndex((l) => BOX.test(l) && same(l) === want);
    if (i < 0) return null;
  }
  const { line, next } = tickTaskLine(lines[i], done, today);
  // Unticking a repeating task takes back the next one its tick put above it, if that's still just as it was.
  if (!done && i > 0 && lines[i - 1] === tickTaskLine(line, true, today).next) lines.splice(--i, 1);
  lines[i] = line;
  if (next !== null) lines.splice(i, 0, next);
  return lines.join('\n');
}

export function tickLines(md: string, ticks: Array<{ line: number; done: boolean }>, today: string): string {
  const lines = md.split('\n');
  // From the bottom up, so lines added above one don't move the ones still to do.
  for (const { line: at, done } of [...ticks].sort((a, b) => b.line - a.line)) {
    if (at < 0 || at >= lines.length) continue;
    const { line, next } = tickTaskLine(lines[at], done, today);
    lines[at] = line;
    if (next !== null) lines.splice(at, 0, next);
  }
  return lines.join('\n');
}

export function dueLabel(due: string, today: string): string {
  const diff = Math.round((toDate(due).getTime() - toDate(today).getTime()) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Tomorrow';
  if (diff === -1) return 'Yesterday';
  const date = toDate(due);
  if (diff > 1 && diff < 7) return dateFormat({ weekday: 'long' }).format(date);
  const sameYear = due.slice(0, 4) === today.slice(0, 4);
  return dateFormat({ month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) }).format(date);
}
