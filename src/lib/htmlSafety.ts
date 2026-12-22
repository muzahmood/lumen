/**
 * Rules for links and pictures in a note (markdown.ts): a link to another site opens in a tab of its own,
 * and of this site's addresses a note links only to pages and loads only uploads and drawings. Under
 * "Images from other websites: Ask first" nothing loads from another site, each address read as the
 * browser reads it (`/\host/x.png` is another site).
 */

import { isMediaAddress, UNSHOWN_ADDRESS } from '../../shared/media';

/** Query params a link to an app page may carry (store.ts). */
const PAGE_PARAMS = new Set(['folder', 'tag', 'view', 'q']);

/** This site's own addresses a note may link to: notes, Home, the list and the Tasks view, uploads and drawings. */
export function ownLinkAllowed(url: URL): boolean {
  if (/^\/api\/(?:files|drawings)\//.test(url.pathname)) return true;
  if (!/^\/(?:note\/|notes$|tasks$|$)/.test(url.pathname)) return false;
  return [...url.searchParams.keys()].every((name) => PAGE_PARAMS.has(name));
}

/**
 * Other sites open in a tab of their own, or a page faking Lumen's unlock screen could take its window.
 * Same-site links keep only what a note may link to: others act when opened (/cdn-cgi/access/logout).
 */
export function keepLinkInPlace(el: Element) {
  const value = el.nodeName === 'A' ? el.getAttribute('href') : null;
  if (value === null || value.trim().startsWith('#')) return;
  let url: URL;
  try {
    url = new URL(value.trim(), location.href);
  } catch {
    el.removeAttribute('href');
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (url.origin === location.origin) {
    if (!ownLinkAllowed(url)) el.removeAttribute('href');
    return;
  }
  el.setAttribute('target', '_blank');
  el.setAttribute('rel', 'noopener noreferrer');
}

/** An address on another site (http, https or protocol-relative). Same-site, data: and blob: are local. */
export function isRemoteUrl(url: string | null): boolean {
  if (!url) return false;
  try {
    const u = new URL(url.trim(), location.href);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin !== location.origin;
  } catch {
    return false;
  }
}

/** Loads this site's address other than an upload or drawing: those can act when loaded (/cdn-cgi/access/logout). */
export function loadsOwnSite(url: string): boolean {
  const value = url.trim();
  if (!value || value.startsWith('#')) return false;
  try {
    const u = new URL(value, location.href);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.origin !== location.origin) return false;
    return !/^\/api\/(?:files|drawings)\//.test(u.pathname);
  } catch {
    return false;
  }
}

/** Shown as a picture in the editor: an upload, drawing, web or data: image, but not video or audio, a file no browser shows, nor another of this site's addresses. */
export const showsAsPicture = (src: string) =>
  /^(\/api\/|https?:\/\/|data:image\/)/.test(src) && !isMediaAddress(src) && !UNSHOWN_ADDRESS.test(src) && !loadsOwnSite(src);
