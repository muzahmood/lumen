/** What a drawing made elsewhere may bring with it, opened or pasted into the drawing editor. */
import { ownLinkAllowed } from './htmlSafety';

/**
 * A scene's elements without the pages some carry (an "iframe" element holds HTML of its own and is shown
 * as a page in the drawing, which can load things from other sites and look like anything). A link to a
 * video or page ("embeddable") stays: the editor shows none of those, only that it's there.
 */
export function safeElements<T>(elements: readonly T[] | undefined): T[] {
  if (!Array.isArray(elements)) return [];
  return elements.filter((e) => {
    const type = (e as { type?: unknown } | null)?.type;
    return !!e && typeof e === 'object' && type !== 'iframe' && type !== 'magicframe';
  });
}

/** Whether a scene holds any of those. */
export const hasPages = (elements: readonly unknown[]) => elements.length !== safeElements(elements).length;

/** A scene's pictures: only those it holds itself, never an address to load one from. */
export function safeFiles<T>(files: Record<string, T> | undefined): Record<string, T> {
  if (!files || typeof files !== 'object') return {};
  return Object.fromEntries(
    Object.entries(files).filter(([, f]) => {
      const url = (f as { dataURL?: unknown } | null)?.dataURL;
      return typeof url === 'string' && /^data:image\//i.test(url);
    }),
  );
}

/**
 * Where a link on a shape may go, or null. Left to itself the editor opens a link starting with "/", or
 * holding this site's address anywhere in it, in this tab, so /cdn-cgi/access/logout would sign out and
 * https://evil.example/?<this site> would replace the app. Here: a tab of its own, and of this site only
 * what a note may link to.
 */
export function sceneLinkTarget(link: string | null | undefined): string | null {
  if (!link?.trim()) return null;
  let url: URL;
  try {
    url = new URL(link, location.href);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  return url.origin !== location.origin || ownLinkAllowed(url) ? url.href : null;
}
