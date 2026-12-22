/**
 * What's typed into Home's capture box, kept in this browser until it's saved as a note. Sealed (in an
 * encrypted library), it's kept under a name of its own: a tab still on a version of Lumen from before
 * would show the sealed text in its box, where it could be cleared for being gibberish.
 */
import { LOCK_SEALED, readLocalText, sealingLocalText, writeLocalText } from './localText';

const PLAIN = 'kb.capture';
const SEALED = 'kb.capture-sealed';

/** Every name it may be kept under. */
export const CAPTURE_KEYS = [PLAIN, SEALED];

/** Text there this device can read now, or ''. */
function readable(key: string): string {
  const text = readLocalText(key);
  return text === null || text.startsWith(LOCK_SEALED) ? '' : text;
}

/** What the box should show: nothing lost when both names hold something (a tab on an earlier version wrote one). */
export function readCapture(): string {
  const [sealed, plain] = [readable(SEALED), readable(PLAIN)];
  return sealed && plain && sealed !== plain ? `${sealed}\n${plain}` : sealed || plain;
}

/** Keeps the box's text; nothing kept that can't be read now is ever removed. Throws as browser storage does. */
export function writeCapture(text: string): void {
  const key = sealingLocalText() ? SEALED : PLAIN;
  if (text) writeLocalText(key, text);
  for (const k of CAPTURE_KEYS) {
    if ((k !== key || !text) && readable(k)) localStorage.removeItem(k);
  }
}

/** After unlocking: text left readable (or opened from what was sealed for locking) goes under the sealed name. */
export function sealCapture(): void {
  if (!sealingLocalText()) return;
  try {
    const text = readable(PLAIN);
    if (text) writeCapture(readCapture());
  } catch {
    /* storage full: as it was */
  }
}
