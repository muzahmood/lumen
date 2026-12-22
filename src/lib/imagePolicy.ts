/**
 * Settings → Security → Images from other websites: Ask first, enforced by the browser.
 *
 * Everything a note shows is cleaned of what it could load from elsewhere (markdown.ts, htmlSafety.ts,
 * mermaid.ts). That's a list of ways to load something, and one that was missed would tell another site
 * which note was opened, or even what's in it, with no script at all (a stylesheet that loads a different
 * picture for each thing on the page). So under Ask first the page itself may load pictures only from
 * Lumen's own uploads, drawings and icons, a rule the browser keeps whatever the page holds. It's added as
 * the page starts (public/theme-init.js), before anything could load, and can't be taken off again: going
 * back to loading them needs a reload. A picture from elsewhere opens in a tab of its own when clicked.
 */
import { useSettings } from './settings';

const RULE = 'kb-image-rule';

/** Only these of this site's own addresses (public/theme-init.js writes the same): others, loaded, can act (signing out, say). */
export const ownImages = (origin: string) =>
  ['/api/files/', '/api/drawings/', '/assets/', '/excalidraw-assets/', '/icon.svg', '/icon-192.png', '/icon-512.png', '/icon-maskable-192.png', '/icon-maskable-512.png'].map((p) => origin + p).join(' ');

/** Whether the rule is on in this page. */
export function imagesRestricted(): boolean {
  return typeof document !== 'undefined' && document.head?.querySelector(`meta[data-${RULE}]`) !== null;
}

export function restrictImages(): void {
  if (typeof document === 'undefined' || !document.head || imagesRestricted()) return;
  const meta = document.createElement('meta');
  meta.setAttribute(`data-${RULE}`, '');
  meta.httpEquiv = 'Content-Security-Policy';
  meta.content = `img-src ${ownImages(location.origin)} data: blob:`;
  document.head.appendChild(meta);
}

/** What images from other websites do in this page: 'load' takes effect only once a page without the rule opens. */
export const remoteImagesNow = (): 'load' | 'ask' => (imagesRestricted() ? 'ask' : useSettings.getState().remoteImages);

/** The same, for a component: drawn again when the setting changes. */
export function useRemoteImages(): 'load' | 'ask' {
  const setting = useSettings((s) => s.remoteImages);
  return imagesRestricted() ? 'ask' : setting;
}

/** A picture from another website that waits for a click: opened by itself, telling that site nothing of Lumen. */
export function openRemoteImage(src: string): void {
  let url: URL;
  try {
    url = new URL(src, location.href);
  } catch {
    return;
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') window.open(url.href, '_blank', 'noopener,noreferrer');
}

// Set to Ask first, here or on another device: from now on.
if (useSettings.getState().remoteImages === 'ask') restrictImages();
useSettings.subscribe((now) => {
  if (now.remoteImages === 'ask') restrictImages();
});
