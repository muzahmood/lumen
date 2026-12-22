import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import morphdom from 'morphdom';
import { assetRef, decryptingAssets, hydrateAssets, openAsset } from '../lib/assets';
import { codeToCopy, renderMarkdown, type Heading, type RenderEnv } from '../lib/markdown';
import { hydrateEmbeds } from '../lib/embeds';
import { hydrateMermaid } from '../lib/mermaid';
import { openRemoteImage, useRemoteImages } from '../lib/imagePolicy';
import { useResolvedTheme } from '../lib/settings';
import { newLinkedNote, openNote, toast, useApp } from '../lib/store';
import { titleIndex as titlesToIds } from '../lib/titles';

export interface PreviewHandle {
  element: () => HTMLElement | null;
  scrollToLine: (line: number) => void;
  scrollToHeading: (id: string) => void;
}

interface Props {
  source: string;
  className?: string;
  onToggleTask?: (line: number) => void;
  onEditDrawing?: (id: string) => void;
  onHeadings?: (headings: Heading[]) => void;
  readOnly?: boolean;
  /** The note shown: its ![[embeds]] never show it inside itself. */
  noteId?: string;
}

/**
 * Whether an element is part of another note shown in this one (an "![[embed]]"): read-only here. Its
 * diagrams' lines are that note's, and its drawings are edited from that note.
 */
const fromAnotherNote = (el: Element) => !!el.closest('.kb-embed');

/** What in a note can be too wide for the page and scrolls sideways, and what each is called. */
const SCROLLERS = [
  ['pre', 'Code'],
  ['.kb-table-wrap', 'Table'],
  ['.katex-display', 'Formula'],
  ['.kb-mermaid-svg', 'Diagram'],
] as const;

/** Makes each that does scroll a stop for Tab, with a name; one that doesn't (any more) isn't. */
function markScrollers(root: HTMLElement) {
  for (const [selector, label] of SCROLLERS) {
    for (const el of root.querySelectorAll<HTMLElement>(selector)) {
      const wide = el.scrollWidth > el.clientWidth + 1;
      if (wide && !el.hasAttribute('tabindex')) {
        el.dataset.scroller = '';
        el.tabIndex = 0;
        el.setAttribute('role', 'group');
        el.setAttribute('aria-label', label);
      } else if (!wide && el.dataset.scroller !== undefined) {
        for (const name of SCROLLER_ATTRS) el.removeAttribute(name);
      }
    }
  }
}
const SCROLLER_ATTRS = ['data-scroller', 'tabindex', 'role', 'aria-label'];

/**
 * Opens a link to an upload in an encrypted library through the app (decrypted here, asked for by its
 * id alone) rather than following it; true if it was one. In a rendered note such a link's href has
 * the id alone, and its whole address, name and all, is in data-kb-file (markdown.ts).
 */
export function openEncryptedFile(link: Element, e: { preventDefault(): void }): boolean {
  if (!decryptingAssets()) return false;
  const href = link.getAttribute('data-kb-file') ?? link.getAttribute('href') ?? '';
  if (assetRef(href)?.kind !== 'file') return false;
  e.preventDefault();
  openAsset(href);
  return true;
}

// React 19: `ref` is an ordinary prop.
export function Preview({ ref, ...props }: Props & { ref?: Ref<PreviewHandle> }) {
  const rootRef = useRef<HTMLElement>(null);
  const theme = useResolvedTheme();
  const remoteImages = useRemoteImages();
  const notes = useApp((s) => s.notes);
  const drawingRevs = useApp((s) => s.drawingRevs);
  const handlers = useRef(props);
  handlers.current = props;

  // The note list changes on every save, but which titles exist rarely does. The previous map is kept
  // while its contents are the same, so a save doesn't re-render the whole note below.
  const lastIndex = useRef(new Map<string, string>());
  const titleIndex = useMemo(() => {
    const map = titlesToIds(notes);
    const prev = lastIndex.current;
    if (prev.size === map.size && [...map].every(([k, v]) => prev.get(k) === v)) return prev;
    lastIndex.current = map;
    return map;
  }, [notes]);

  const resolveTitle = (t: string) => titleIndex.get(t.toLowerCase()) ?? null;
  // Other notes shown in this one: "![[Note]]" embeds.
  const fillEmbeds = (root: HTMLElement) => {
    if (!root.querySelector('span.kb-embed[data-embed-id]')) return;
    void hydrateEmbeds(root, { resolveTitle, remoteImages, theme, within: handlers.current.noteId ? [handlers.current.noteId] : [] });
  };
  // An embedded note changed (saved here or elsewhere): shown as it is now.
  useEffect(() => {
    if (rootRef.current) fillEmbeds(rootRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notes]);

  // Maths and code colours load on demand (renderExtras.ts): bumped once they're in, to render again.
  const [extrasLoaded, setExtrasLoaded] = useState(0);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const env: RenderEnv = {
      resolveTitle: (t: string) => titleIndex.get(t.toLowerCase()) ?? null,
      drawingRevs,
      headings: [] as Heading[],
    };
    const html = renderMarkdown(props.source, env, { remoteImages, assets: decryptingAssets() ? 'decrypt' : 'load' });
    let live = true;
    let shown = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = () => {
      if (!live || shown) return;
      shown = true;
      clearTimeout(timer);
      apply(root, html, env.headings ?? []);
    };
    if (env.pending) {
      env.pending.then(
        () => live && setExtrasLoaded((n) => n + 1),
        show, // couldn't load (offline): the TeX and plain code stay
      );
      // Maths would show as TeX and then jump into formulas: wait for KaTeX instead, briefly (it's
      // usually in within a few dozen milliseconds, from the service worker's copy).
      if (env.pendingMath) timer = setTimeout(show, 1500);
      else show();
    } else show();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [props.source, theme, remoteImages, titleIndex, drawingRevs, extrasLoaded]);

  // Wide code, tables and formulas scroll sideways: once the page has settled, those that do can be
  // Tabbed to (Safari, and Firefox for some, won't otherwise), and scrolled with the arrow keys.
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scrollersSoon = () => {
    clearTimeout(scrollTimer.current);
    scrollTimer.current = setTimeout(() => rootRef.current && markScrollers(rootRef.current), 400);
  };
  useEffect(() => {
    window.addEventListener('resize', scrollersSoon);
    return () => {
      window.removeEventListener('resize', scrollersSoon);
      clearTimeout(scrollTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function apply(root: HTMLElement, html: string, headings: Heading[]) {
    morphdom(root, `<article>${html}</article>`, {
      childrenOnly: true,
      onBeforeElUpdated(from, to) {
        // An encrypted image or video already decrypted keeps its picture rather than starting over.
        const asset = from.getAttribute('data-kb-asset');
        if (asset && asset === to.getAttribute('data-kb-asset')) {
          const shown = from.getAttribute('src');
          if (shown) {
            to.setAttribute('src', shown);
            to.classList.remove('kb-asset-pending');
          }
          for (const name of ['poster', 'title', 'alt', 'tabindex']) {
            const value = from.getAttribute(name);
            if (value !== null && !to.hasAttribute(name)) to.setAttribute(name, value);
          }
          if (from.classList.contains('kb-asset-failed')) to.classList.add('kb-asset-failed');
        }
        // One that scrolls sideways stays as it was marked (see markScrollers), so it isn't seen as changed.
        if (from instanceof HTMLElement && from.dataset.scroller !== undefined && SCROLLERS.some(([s]) => from.matches(s) && to.matches(s))) {
          for (const name of SCROLLER_ATTRS) to.setAttribute(name, from.getAttribute(name) ?? '');
        }
        // An embed already filled in, of the same note and heading: kept (fillEmbeds updates it if it changed).
        if (from instanceof HTMLElement && from.classList.contains('kb-embed') && from.classList.contains('is-filled')) {
          const t = to as HTMLElement;
          if (from.dataset.embedId === t.dataset.embedId && (from.dataset.embedHeading ?? '') === (t.dataset.embedHeading ?? '')) return false;
        }
        if (from instanceof HTMLElement && from.classList.contains('kb-mermaid')) {
          const sameSrc = from.dataset.src === (to as HTMLElement).dataset.src;
          if (sameSrc && from.dataset.rendered === `${theme}:${(from.dataset.src ?? '').length}`) {
            // Keep the rendered SVG; only refresh its line numbers.
            from.dataset.line = (to as HTMLElement).dataset.line;
            from.dataset.lineEnd = (to as HTMLElement).dataset.lineEnd;
            return false;
          }
        }
        return !from.isEqualNode(to);
      },
    });
    handlers.current.onHeadings?.(headings);
    scrollersSoon();
    hydrateAssets(root);
    // Again once the diagrams are drawn: a slow device draws them after the first look.
    void hydrateMermaid(root, theme).then(scrollersSoon);
    fillEmbeds(root);
  }

  useImperativeHandle(
    ref,
    () => ({
      element: () => rootRef.current,
      scrollToLine(line: number) {
        const root = rootRef.current;
        if (!root) return;
        const blocks = Array.from(root.querySelectorAll<HTMLElement>('[data-line]'));
        let best: HTMLElement | null = null;
        for (const el of blocks) {
          const n = Number(el.dataset.line);
          if (n <= line) best = el;
          else break;
        }
        const scroller = root.closest('.pane-scroll') as HTMLElement | null;
        if (best && scroller) {
          const top = best.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 16;
          scroller.scrollTo({ top });
        } else if (scroller && line === 0) {
          scroller.scrollTo({ top: 0 });
        }
      },
      scrollToHeading(id: string) {
        const el = rootRef.current?.querySelector(`#${CSS.escape(id)}`);
        el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      },
    }),
    [],
  );

  const onClick = (e: React.MouseEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    const h = handlers.current;

    const box = target.closest<HTMLInputElement>('input.kb-task-box');
    if (box) {
      // Another note's task, shown here: ticked in its own note.
      if (h.readOnly || !h.onToggleTask || fromAnotherNote(box)) {
        e.preventDefault();
        return;
      }
      h.onToggleTask(Number(box.dataset.taskLine));
      return;
    }

    const actionEl = target.closest<HTMLElement>('[data-action]');
    const action = actionEl?.dataset.action;
    if (action === 'copy-code') {
      const code = codeToCopy(actionEl!.closest('.kb-code')?.querySelector('code')?.textContent ?? '');
      void navigator.clipboard?.writeText(code).then(
        () => toast('Code copied'),
        () => toast('Couldn’t copy to the clipboard', { kind: 'error' }),
      );
      return;
    }
    if (action === 'edit-drawing') {
      const id = actionEl!.dataset.drawingId;
      if (id && h.onEditDrawing && !h.readOnly && !fromAnotherNote(actionEl!)) h.onEditDrawing(id);
      return;
    }

    // An image from another website, held back by Settings → Security: this click opens it.
    const held = target.closest<HTMLImageElement>('img[data-remote-src]');
    if (held) {
      e.preventDefault();
      openRemoteImage(held.dataset.remoteSrc!);
      return;
    }

    const img = target.closest('img');
    if (img && !target.closest('a')) {
      // An encrypted image still being decrypted (or that couldn't be) has nothing to enlarge.
      if (img.hasAttribute('data-kb-asset') && !img.getAttribute('src')) return;
      useApp.setState({ lightbox: { kind: 'image', src: img.currentSrc || img.src, alt: img.alt } });
      return;
    }

    const link = target.closest<HTMLAnchorElement>('a');
    if (!link) return;
    // A link to an encrypted upload: decrypted here, then opened or downloaded.
    if (openEncryptedFile(link, e)) return;
    if (link.dataset.wikilinkNew) {
      e.preventDefault();
      void newLinkedNote(link.dataset.wikilinkNew);
      return;
    }
    const href = link.getAttribute('href') ?? '';
    const internal = /^\/note\/([A-Za-z0-9_-]+)(#.*)?$/.exec(href);
    if (internal) {
      e.preventDefault();
      openNote(internal[1], { hash: internal[2] });
      return;
    }
    if (href.startsWith('#')) {
      e.preventDefault();
      let id = '';
      try {
        id = decodeURIComponent(href.slice(1));
      } catch {
        return; // a malformed %-escape: nowhere to go
      }
      // "#" alone (a placeholder link) goes nowhere.
      if (!id) return;
      const el = rootRef.current?.querySelector(`#${CSS.escape(id)}`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  // A middle-click opens a link in a new tab, with no click event: a link to an encrypted upload is
  // opened through the app instead, as on a click (its own address names no file, see markdown.ts).
  const onAuxClick = (e: React.MouseEvent<HTMLElement>) => {
    const link = (e.target as HTMLElement).closest('a');
    if (link && e.button === 1) openEncryptedFile(link, e);
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLElement>) => {
    const drawing = (e.target as HTMLElement).closest<HTMLElement>('.kb-drawing');
    const h = handlers.current;
    if (drawing?.dataset.drawingId && h.onEditDrawing && !h.readOnly && !fromAnotherNote(drawing)) h.onEditDrawing(drawing.dataset.drawingId);
  };

  return (
    <article
      ref={rootRef}
      className={`kb-prose${props.className ? ` ${props.className}` : ''}`}
      onClick={onClick}
      onAuxClick={onAuxClick}
      onDoubleClick={onDoubleClick}
    />
  );
}
