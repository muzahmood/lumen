/**
 * What every screen is held to, whatever its size: nothing off the side of it, no words cut off without
 * an ellipsis, no control under something else, taps big enough for a finger on touch screens, and no
 * accessibility problem axe-core can find. Used by 14-layout and 15-accessibility.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { expect, type Page } from '@playwright/test';

const axeSource = fs.readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

/** The least a tap target may be across on a touch screen (40px: 44px drawn, less what a neighbour may share). */
export const MIN_TAP = 40;

/** Layout problems in what's on screen now, each in a line of words. */
export function layoutProblems(page: Page): Promise<string[]> {
  return page.evaluate((minTap) => {
    const out: string[] = [];
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const say = (el: Element) => {
      const cls = typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).slice(0, 3).join('.')}` : '';
      const name = el.getAttribute('aria-label') || (el.textContent ?? '').trim().slice(0, 40);
      return `${el.tagName.toLowerCase()}${cls} “${name}”`;
    };
    // What's drawn by others: formulas (laid out by KaTeX in pieces), the drawing editor, and print's copy.
    const foreign = '.sr-only, .katex, .excalidraw, .export-print, svg *, .cm-cursorLayer, .cm-selectionLayer, .cm-measure';
    const shown = (el: Element) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      for (let p: Element | null = el; p; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;
      }
      return true;
    };
    /** The part of the screen `el` can be seen in: inside each box around it that scrolls or cuts off. */
    const frame = (el: Element) => {
      const f = { left: 0, top: 0, right: vw, bottom: vh };
      for (let p = el.parentElement; p; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (/(auto|scroll|hidden|clip)/.test(cs.overflowX + cs.overflowY)) {
          const r = p.getBoundingClientRect();
          f.left = Math.max(f.left, r.left);
          f.top = Math.max(f.top, r.top);
          f.right = Math.min(f.right, r.right);
          f.bottom = Math.min(f.bottom, r.bottom);
        }
      }
      return f;
    };
    /** Whether what's off the side is reached by scrolling, or is the rest of words cut short (…) on screen. */
    const scrollsSideways = (el: Element) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (/(auto|scroll)/.test(cs.overflowX) && p.scrollWidth > p.clientWidth) return true;
        if (/(hidden|clip)/.test(cs.overflowX) && (cs.textOverflow === 'ellipsis' || cs.webkitLineClamp !== 'none')) {
          const r = p.getBoundingClientRect();
          if (r.left >= -1 && r.right <= vw + 1) return true;
        }
        // Put away off the side: the closed drawer.
        if (p.classList.contains('sidebar-slot') && !document.querySelector('.drawer-open') && vw < 1100) return true;
      }
      return false;
    };

    if (document.documentElement.scrollWidth > vw + 1) out.push(`the page is ${document.documentElement.scrollWidth}px wide on a ${vw}px screen`);

    for (const el of document.querySelectorAll('body *')) {
      if (el.matches(foreign) || el.closest(foreign) || !shown(el)) continue;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const words = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim());
      const inView = r.bottom > 0 && r.top < vh;
      if (inView && (words || el.matches('button, input, textarea, select')) && (r.right > vw + 1.5 || r.left < -1.5) && !scrollsSideways(el)) {
        out.push(`off the side of the screen (${Math.round(r.left)}–${Math.round(r.right)} of ${vw}): ${say(el)}`);
      }
      if (!words || el.matches('input, textarea')) continue;
      if (/(hidden|clip)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1 && cs.textOverflow !== 'ellipsis') {
        out.push(`cut off at the side with no “…”: ${say(el)}`);
      }
      if (parseFloat(cs.fontSize) < 10) out.push(`text of ${cs.fontSize}: ${say(el)}`);
    }

    const touch = window.matchMedia('(pointer: coarse)').matches;
    // With something open over the page, only what's in it can be pressed.
    const over = document.querySelector('.menu') ?? [...document.querySelectorAll('.overlay')].pop() ?? (document.querySelector('.drawer-open') && vw < 1100 ? document.querySelector('.sidebar-slot') : null);
    for (const el of document.querySelectorAll<HTMLElement>('button, a[href], input, textarea, select, [role="button"], [role="option"], [role="menuitem"]')) {
      if (el.closest('.excalidraw') || (over && !over.contains(el)) || !shown(el) || (el as HTMLButtonElement).disabled) continue;
      const r = el.getBoundingClientRect();
      const f = frame(el);
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx < f.left || cx > f.right || cy < f.top || cy > f.bottom) continue; // scrolled out of view
      const here = (x: number, y: number) => {
        const at = document.elementFromPoint(x, y);
        return !!at && (at === el || el.contains(at) || !!at.closest('label')?.contains(el) || at.closest('label')?.control === el);
      };
      if (!here(cx, cy)) {
        const top = document.elementFromPoint(cx, cy);
        // Words in a line of text, and what scrolls under a bar that floats over the page (the
        // formatting tools, a toast), are reached by scrolling.
        if (top && !top.contains(el) && !top.closest('.dock-wrap, .toasts, .banner, .group-label') && !el.closest('[aria-hidden="true"]')) {
          out.push(`under something else (${say(top)}): ${say(el)}`);
        }
        continue;
      }
      if (!touch || el.matches('.title-input, .tag-input, [data-task-line]') || el.closest('.kb-prose, .cm-content, p')) continue;
      // At the edge of what scrolls, or under a floating bar: only part of it shows.
      if (r.top < f.top - 1 || r.bottom > f.bottom + 1 || r.left < f.left - 1 || r.right > f.right + 1) continue;
      const dock = document.querySelector('.dock-wrap .dock')?.getBoundingClientRect();
      if (dock && !el.closest('.dock') && r.bottom + 12 > dock.top && r.top - 12 < dock.bottom) continue;
      let left = cx;
      let right = cx;
      let top = cy;
      let bottom = cy;
      while (left > cx - minTap && here(left - 1, cy)) left--;
      while (right < cx + minTap && here(right + 1, cy)) right++;
      while (top > cy - minTap && here(cx, top - 1)) top--;
      while (bottom < cy + minTap && here(cx, bottom + 1)) bottom++;
      const w = right - left + 1;
      const h = bottom - top + 1;
      // Against the edge of what scrolls (a bar of tools, the last row), what's beyond can't be pressed.
      const edge = r.top - f.top < 12 || f.bottom - r.bottom < 12 || r.left - f.left < 6 || f.right - r.right < 6;
      const least = edge ? minTap - 10 : minTap;
      // A control may be narrower than it's tall when those beside it share the width (a row of tools),
      // but not narrower than 28.
      if (h < least || w < Math.min(28, least)) out.push(`a tap of ${Math.round(w)}×${Math.round(h)}: ${say(el)}`);
    }
    return [...new Set(out)];
  }, MIN_TAP);
}

export async function expectTidy(page: Page, screen: string) {
  expect.soft(await layoutProblems(page), `layout of ${screen}`).toEqual([]);
}

/** What axe-core finds wrong with what's on screen, as lines: rule, element, what to do. */
export async function accessibilityProblems(page: Page): Promise<string[]> {
  if (!(await page.evaluate(() => 'axe' in window))) await page.evaluate(axeSource);
  return page.evaluate(async () => {
    interface AxeNode {
      target: string[];
      failureSummary?: string;
    }
    const { axe } = window as unknown as { axe: { run: (context: unknown, options: unknown) => Promise<{ violations: Array<{ id: string; impact: string; nodes: AxeNode[] }> }> } };
    const found = await axe.run(
      {
        // Others' own: the drawing editor (Excalidraw), and CodeMirror's list of completions.
        exclude: [['.excalidraw'], ['.cm-tooltip-autocomplete']],
      },
      {
        runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'],
        rules: {
          // Menus, dialogs and the dividers between panes are theirs to be in without a landmark.
          region: { enabled: false },
          // A note's own headings, which go as its writer put them.
          'heading-order': { enabled: false },
        },
        resultTypes: ['violations'],
      },
    );
    return found.violations.flatMap((v) =>
      v.nodes
        // In the editor a table or formula is scrolled by the text's own cursor, not Tabbed to.
        .filter((n) => !(v.id === 'scrollable-region-focusable' && document.querySelector(n.target[0])?.closest('.cm-content')))
        .map((n) => `${v.impact} ${v.id}: ${n.target.join(' ')}: ${(n.failureSummary ?? '').split('\n').slice(1, 2).join('').trim()}`),
    );
  });
}

export async function expectAccessible(page: Page, screen: string) {
  expect.soft(await accessibilityProblems(page), `accessibility of ${screen}`).toEqual([]);
}
