import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useBackLayer } from '../lib/backLayers';
import { Check, ChevronLeft, ChevronRight, CircleAlert, CircleCheck, Info, Minus, Plus, ScanSearch, X } from 'lucide-react';
import { SAFE_TO_OPEN } from '../lib/assets';
import { openFileTab } from '../lib/utils';
import { useSettings, type Settings } from '../lib/settings';
import { dismissToast, holdToasts, useApp } from '../lib/store';

/* ------------------------------------------------------------ buttons --- */

type IconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  active?: boolean;
  shortcut?: string;
  size?: 'sm' | 'md';
};

export function IconButton({ label, active, shortcut, size = 'md', className, children, ...rest }: IconButtonProps) {
  return (
    <button
      type="button"
      aria-label={label}
      data-tip={label}
      data-tip-kbd={shortcut}
      aria-pressed={active === undefined ? undefined : active}
      className={`icon-btn icon-btn-${size}${active ? ' is-active' : ''}${className ? ` ${className}` : ''}`}
      {...rest}
    >
      {children}
    </button>
  );
}

/* ----------------------------------------------------------- settings --- */

export function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="setting">
      <div className="setting-text">
        <span className="setting-label">{label}</span>
        {hint && <span className="setting-hint">{hint}</span>}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  );
}

export function Switch({ k, label, disabled }: { k: keyof Settings; label: string; disabled?: boolean }) {
  const value = useSettings((s) => s[k]) as boolean;
  const update = useSettings((s) => s.update);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={value && !disabled}
      aria-label={label}
      disabled={disabled}
      className={`switch${value && !disabled ? ' is-on' : ''}`}
      onClick={() => update({ [k]: !value } as Partial<Settings>)}
    >
      <span />
    </button>
  );
}

/** Arrow, Home and End keys for a radio group drawn as buttons. */
export function radioKeys(e: ReactKeyboardEvent<HTMLElement>) {
  const radios = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]'));
  const i = radios.indexOf(document.activeElement as HTMLElement);
  if (i < 0) return;
  const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
  const to = e.key === 'Home' ? 0 : e.key === 'End' ? radios.length - 1 : step ? (i + step + radios.length) % radios.length : -1;
  if (to < 0) return;
  e.preventDefault();
  radios[to].focus();
  radios[to].click();
}

/* ---------------------------------------------------------- segmented --- */

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  tip?: string;
  hideLabel?: boolean;
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  full,
  size = 'md',
}: {
  value: T;
  options: SegmentOption<T>[];
  onChange: (value: T) => void;
  label: string;
  full?: boolean;
  size?: 'sm' | 'md';
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const measure = () => {
      const el = root.querySelector<HTMLElement>(`[data-value="${CSS.escape(value)}"]`);
      setThumb(el ? { left: el.offsetLeft, width: el.offsetWidth } : null);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    return () => ro.disconnect();
  }, [value, options.length]);

  return (
    <div ref={ref} className={`seg seg-${size}${full ? ' seg-full' : ''}`} role="radiogroup" aria-label={label} onKeyDown={radioKeys}>
      {thumb && <span className="seg-thumb" style={{ transform: `translateX(${thumb.left}px)`, width: thumb.width }} />}
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          aria-label={o.hideLabel ? o.label : undefined}
          data-value={o.value}
          data-tip={o.tip}
          className={`seg-btn${o.value === value ? ' is-on' : ''}`}
          // One Tab stop, as in any radio group.
          tabIndex={o.value === value ? 0 : -1}
          onClick={() => onChange(o.value)}
        >
          {o.icon}
          {!o.hideLabel && <span>{o.label}</span>}
        </button>
      ))}
    </div>
  );
}

/* -------------------------------------------------------------- modal --- */

/** What Tab stops at inside `root`, in order. */
export function focusables(root: HTMLElement) {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => el.tabIndex >= 0 && (el.offsetParent !== null || el === document.activeElement));
}

/** Call from a keydown handler; true if it moved focus. */
export function trapTab(e: KeyboardEvent | { key: string; shiftKey: boolean; preventDefault(): void }, root: HTMLElement): boolean {
  if (e.key !== 'Tab') return false;
  const items = focusables(root);
  if (!items.length) return false;
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  // Focus may start on the container itself, or outside it.
  const outside = !active || active === root || !root.contains(active);
  if (e.shiftKey && (active === first || outside)) {
    e.preventDefault();
    last.focus();
    return true;
  }
  if (!e.shiftKey && (active === last || outside)) {
    e.preventDefault();
    first.focus();
    return true;
  }
  return false;
}

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  size?: 'sm' | 'md' | 'xl' | 'full';
  className?: string;
  footer?: ReactNode;
  closeOnBackdrop?: boolean;
  initialFocus?: string;
  /** Accessible name when the title isn't text. */
  label?: string;
}

/** Oldest first: only the last answers Escape and traps Tab. */
const openModals: object[] = [];

/** Then the app's own shortcuts leave the keyboard alone. */
export const modalOpen = () => openModals.length > 0 || useApp.getState().paletteOpen;

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  size = 'md',
  className,
  footer,
  closeOnBackdrop = true,
  initialFocus,
  label,
}: ModalProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const descriptionId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useBackLayer(open, () => onCloseRef.current());

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    const token = {};
    openModals.push(token);
    requestAnimationFrame(() => {
      if (!panel) return;
      const target = (initialFocus && panel.querySelector<HTMLElement>(initialFocus)) || panel;
      target.focus();
    });
    const onKey = (e: KeyboardEvent) => {
      // Only the top dialog: Escape on a question over Settings closes just the question.
      if (openModals[openModals.length - 1] !== token) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseRef.current();
      } else if (panel) {
        trapTab(e, panel);
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      const i = openModals.indexOf(token);
      if (i >= 0) openModals.splice(i, 1);
      previous?.focus?.();
    };
  }, [open, initialFocus]);

  if (!open) return null;
  return createPortal(
    <div
      className={`overlay overlay-${size}`}
      onPointerDown={(e) => {
        if (closeOnBackdrop && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className={`modal modal-${size}${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={label ?? (typeof title === 'string' ? title : undefined)}
        aria-describedby={title !== undefined && description ? descriptionId : undefined}
        tabIndex={-1}
      >
        {title !== undefined && (
          <header className="modal-header">
            <div className="modal-heading">
              <h2 className="modal-title">{title}</h2>
              {description && (
                <p className="modal-description" id={descriptionId}>
                  {description}
                </p>
              )}
            </div>
            <IconButton label="Close" size="sm" onClick={onClose}>
              <X size={16} />
            </IconButton>
          </header>
        )}
        <div className="modal-body">{children}</div>
        {footer && <footer className="modal-footer">{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}

/* --------------------------------------------------------------- menu --- */

export interface MenuItem {
  label?: string;
  icon?: ReactNode;
  hint?: string;
  /** Shown as the hint is (but not on a touch screen). */
  keys?: string;
  onSelect?: () => void;
  /** A submenu, opened in this one's place with a way back. */
  items?: () => MenuItem[];
  danger?: boolean;
  checked?: boolean;
  separator?: boolean;
  heading?: string;
  indent?: number;
}

type Anchor = DOMRect | { x: number; y: number };

export function MenuPopover({
  anchor,
  items,
  onClose,
  align = 'start',
  label,
  opener,
}: {
  anchor: Anchor;
  items: MenuItem[];
  onClose: () => void;
  align?: 'start' | 'end';
  label?: string;
  /** Pressing it toggles the menu, and focus returns to it after. */
  opener?: HTMLElement | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; origin: string } | null>(null);
  // Bumped when the on-screen keyboard changes the height, to fit again.
  const [fit, setFit] = useState(0);
  useBackLayer(true, onClose);
  // Submenus, each in the place of the one before.
  const [path, setPath] = useState<Array<{ label: string; items: MenuItem[]; from: number }>>([]);
  const inner = path[path.length - 1];
  const current = inner ? inner.items : items;
  const choices = current.filter((item) => item.label && !item.separator && !item.heading);
  const filterable = choices.length > 10;
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const shown = q ? choices.filter((item) => item.label!.toLowerCase().includes(q)) : current;

  const focusFirst = useCallback(() => {
    // Not the filter box on touch screens: the keyboard would come up over the menu.
    const touch = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    const item = '.menu-items button:not(.menu-back)';
    const root = ref.current;
    const first = (!touch && root?.querySelector<HTMLElement>('.menu-filter input')) || root?.querySelector<HTMLElement>(item);
    first?.focus({ preventScroll: true });
  }, []);

  const openInner = (item: MenuItem, index: number) => {
    setQuery('');
    setPath((p) => [...p, { label: item.label!.replace(/…$/, ''), items: item.items!(), from: index }]);
    requestAnimationFrame(() => {
      ref.current?.scrollTo?.({ top: 0 });
      focusFirst();
    });
  };

  /** Focus lands on the item that opened the submenu. */
  const goBack = useCallback(() => {
    setQuery('');
    let from = 0;
    setPath((p) => {
      from = p[p.length - 1]?.from ?? 0;
      return p.slice(0, -1);
    });
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>(`[data-index="${from}"]`)?.focus());
  }, []);

  const choose = (item: MenuItem, index: number) => {
    if (item.items) {
      openInner(item, index);
      return;
    }
    onClose();
    item.onSelect?.();
  };
  // The key handler below is set once, so it reads current state through this.
  const latest = useRef({ shown, depth: path.length, goBack, openInner });
  latest.current = { shown, depth: path.length, goBack, openInner };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const vw = window.innerWidth;
    // iOS keeps the page full height behind the on-screen keyboard.
    const vv = window.visualViewport;
    const vh = vv && vv.scale < 1.01 ? Math.min(window.innerHeight, vv.height) : window.innerHeight;
    let left: number;
    let top: number;
    let below = true;
    if ('x' in anchor && !('width' in anchor)) {
      left = anchor.x;
      top = anchor.y;
    } else {
      // The keyboard going may have moved the button (a toolbar docked above it).
      const r = opener?.isConnected ? opener.getBoundingClientRect() : (anchor as DOMRect);
      left = align === 'end' ? r.right - width : r.left;
      top = r.bottom + 6;
      if (top + height > vh - 8 && r.top - height - 6 > 8) {
        top = r.top - height - 6;
        below = false;
      }
    }
    left = Math.min(Math.max(8, left), vw - width - 8);
    top = Math.min(Math.max(8, top), vh - height - 8);
    setPos({ left, top, origin: `${align === 'end' ? 'right' : 'left'} ${below ? 'top' : 'bottom'}` });
  }, [anchor, align, fit, opener, path]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      // The opener's own click closes it; closing here too would reopen it.
      if (opener?.contains(e.target as Node)) return;
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        return;
      }
      const root = ref.current;
      if (!root) return;
      const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('button'));
      const active = document.activeElement as HTMLElement | null;
      const i = buttons.indexOf(active as HTMLButtonElement);
      const box = root.querySelector<HTMLInputElement>('.menu-filter input');
      const typing = !!box && active === box;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const first = buttons.findIndex((b) => !b.classList.contains('menu-back'));
        const next =
          i < 0 ? (e.key === 'ArrowDown' ? first : buttons.length - 1) : e.key === 'ArrowDown' ? (i + 1) % buttons.length : (i - 1 + buttons.length) % buttons.length;
        buttons[next]?.focus();
        return;
      }
      // Not out of the menu, behind what it covers.
      if (e.key === 'Tab') {
        trapTab(e, root);
        return;
      }
      const { shown: list, depth, goBack: back, openInner: into } = latest.current;
      // Keys in the filter box are its own, except left in an empty box, which goes back.
      if (e.altKey || e.ctrlKey || e.metaKey || (typing && !(e.key === 'ArrowLeft' && !box.value))) return;
      if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        buttons[e.key === 'Home' ? 0 : buttons.length - 1]?.focus();
      } else if (e.key === 'ArrowRight') {
        const index = Number(active?.dataset.index);
        const item = active?.dataset.index !== undefined ? list[index] : undefined;
        if (item?.items) {
          e.preventDefault();
          into(item, index);
        }
      } else if (e.key === 'ArrowLeft') {
        if (depth > 0) {
          e.preventDefault();
          back();
        }
      } else if (e.key.length === 1 && e.key !== ' ' && root.contains(active)) {
        if (box) {
          // The letter follows the focus into the box.
          box.focus();
          return;
        }
        const starts = buttons.filter((b) => !b.classList.contains('menu-back') && b.querySelector('.menu-label')?.textContent?.toLowerCase().startsWith(e.key.toLowerCase()));
        const after = starts.find((b) => buttons.indexOf(b) > i) ?? starts[0];
        if (after) {
          e.preventDefault();
          after.focus();
        }
      }
    };
    // Only a new width closes the menu: Android's on-screen keyboard changes just the height, and the
    // menu must stay (refitted) so its filter box can be typed into.
    const width = window.innerWidth;
    const onResize = () => {
      if (window.innerWidth !== width) onClose();
      else setFit((n) => n + 1);
    };
    // On iOS the keyboard changes only the visual viewport.
    const onViewport = () => setFit((n) => n + 1);
    const vv = window.visualViewport;
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    vv?.addEventListener('resize', onViewport);
    requestAnimationFrame(focusFirst);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
      vv?.removeEventListener('resize', onViewport);
    };
  }, [onClose, focusFirst]);

  // Focus was in the (now gone) menu: return it to the opener. A press elsewhere keeps its own focus.
  useEffect(
    () => () => {
      const active = document.activeElement;
      if (opener?.isConnected && (!active || active === document.body)) opener.focus({ preventScroll: true });
    },
    [opener],
  );

  return createPortal(
    <div
      ref={ref}
      className="menu"
      style={
        pos
          ? ({ left: pos.left, top: pos.top, transformOrigin: pos.origin } as CSSProperties)
          : { left: -9999, top: -9999, visibility: 'hidden' }
      }
    >
      {filterable && (
        <div className="menu-filter">
          <input
            type="text"
            value={query}
            placeholder="Type to filter"
            aria-label="Filter this menu"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // A single non-destructive match is picked; otherwise focus moves to the first, to be seen first.
              if (e.key === 'Enter') {
                e.preventDefault();
                const matches = shown.filter((item) => item.label);
                if (matches.length === 1 && !matches[0].danger) {
                  choose(matches[0], shown.indexOf(matches[0]));
                } else {
                  ref.current?.querySelector<HTMLButtonElement>('button.menu-item:not(.menu-back)')?.focus();
                }
              }
            }}
          />
        </div>
      )}
      {q && !shown.length && <div className="menu-empty" role="status">Nothing matches</div>}
      {/* The filter box is beside the menu, not in it: a menu holds only its items. */}
      <div className="menu-items" role="menu" aria-label={inner ? inner.label : label}>
        {inner && (
          <button type="button" role="menuitem" className="menu-item menu-back" aria-label={`${inner.label}, back`} onClick={goBack}>
            <span className="menu-icon">
              <ChevronLeft size={16} />
            </span>
            <span className="menu-label">{inner.label}</span>
          </button>
        )}
        {shown.map((item, i) => {
          if (item.separator) return <div key={i} className="menu-sep" role="separator" />;
          if (item.heading) return <div key={i} className="menu-heading">{item.heading}</div>;
          return (
            <button
              key={`${path.length}:${i}`}
              data-index={i}
              type="button"
              role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
              aria-checked={item.checked === undefined ? undefined : item.checked}
              aria-haspopup={item.items ? 'menu' : undefined}
              className={`menu-item${item.danger ? ' is-danger' : ''}${item.checked ? ' is-checked' : ''}`}
              style={item.indent && !q ? { paddingLeft: 10 + item.indent * 14 } : undefined}
              onClick={() => choose(item, i)}
            >
              {item.icon !== undefined && <span className="menu-icon">{item.icon}</span>}
              <span className="menu-label">{item.label}</span>
              {item.hint && <span className="menu-hint">{item.hint}</span>}
              {item.keys && <span className="menu-hint menu-keys">{item.keys}</span>}
              {item.checked && <Check size={14} className="menu-check" />}
              {item.items && <ChevronRight size={15} className="menu-more" aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}

export function MenuButton({
  label,
  icon,
  items,
  align = 'end',
  className,
  text,
  chevron,
  disabled,
}: {
  label: string;
  icon: ReactNode;
  items: MenuItem[] | (() => MenuItem[]);
  align?: 'start' | 'end';
  className?: string;
  text?: ReactNode;
  chevron?: ReactNode;
  disabled?: boolean;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const close = useCallback(() => setAnchor(null), []);
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`${text ? 'chip-btn' : 'icon-btn icon-btn-md'}${anchor ? ' is-open' : ''}${className ? ` ${className}` : ''}`}
        aria-label={label}
        data-tip={text ? undefined : label}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        disabled={disabled}
        onClick={() => setAnchor(anchor ? null : btnRef.current!.getBoundingClientRect())}
      >
        {icon}
        {text}
        {chevron}
      </button>
      {anchor && (
        <MenuPopover
          anchor={anchor}
          items={typeof items === 'function' ? items() : items}
          onClose={close}
          align={align}
          label={label}
          opener={btnRef.current}
        />
      )}
    </>
  );
}

export const LONG_PRESS_MS = 500;

/** A click this soon after the finger lifts (ms) is that touch's own, not another tap. */
const SAME_TOUCH_MS = 80;

/**
 * Swallows the click a long press ends with, so it neither opens the row under the finger nor picks a
 * menu item that opened under it. Disarmed by the next click, another touch, or `disarm`.
 */
function swallowClick(pressed: Element): (afterMs: number) => void {
  const zone = pressed.closest('a, button, [role="button"]') ?? pressed;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lifted: number | null = null;
  // On window: what was pressed may have gone meanwhile.
  const onLift = () => (lifted ??= Date.now());
  const done = () => {
    clearTimeout(timer);
    window.removeEventListener('click', swallow, true);
    window.removeEventListener('pointerup', onLift, true);
    window.removeEventListener('pointercancel', onLift, true);
    window.removeEventListener('pointerdown', done, true);
  };
  const swallow = (e: globalThis.MouseEvent) => {
    done();
    const same = lifted === null || Date.now() - lifted < SAME_TOUCH_MS;
    if (same || (e.target instanceof Node && zone.contains(e.target))) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  window.addEventListener('click', swallow, true);
  window.addEventListener('pointerup', onLift, true);
  window.addEventListener('pointercancel', onLift, true);
  window.addEventListener('pointerdown', done, true);
  // In case the lift is never heard of.
  timer = setTimeout(done, 30_000);
  return (afterMs) => {
    onLift();
    clearTimeout(timer);
    timer = setTimeout(done, afterMs);
  };
}

/**
 * Right-click menu, also on long press: iOS never sends `contextmenu`, and Android's own is deduped with
 * ours. `open` returns whether it opened anything for that target.
 */
export function usePressMenu(open: (target: Element, at: { x: number; y: number }) => boolean) {
  const openRef = useRef(open);
  openRef.current = open;
  const press = useRef<{ timer?: ReturnType<typeof setTimeout>; x: number; y: number; opened: boolean; touching?: Element; disarm?: (afterMs: number) => void }>({
    x: 0,
    y: 0,
    opened: false,
  });
  useEffect(() => () => clearTimeout(press.current.timer), []);
  return useMemo(() => {
    const p = press.current;
    const cancel = () => {
      clearTimeout(p.timer);
      p.timer = undefined;
    };
    const lifted = () => {
      cancel();
      // Android's long press fires while the finger is down; its click, if any, comes straight after lifting.
      p.opened = false;
      p.touching = undefined;
      p.disarm?.(400);
      p.disarm = undefined;
    };
    return {
      onContextMenu: (e: ReactMouseEvent) => {
        cancel();
        if (p.opened) {
          // Already opened by our timer; this is Android's own, following it.
          p.opened = false;
          e.preventDefault();
          return;
        }
        if (!openRef.current(e.target as Element, { x: e.clientX, y: e.clientY })) return;
        e.preventDefault();
        // The browser's long press got in first, finger still down.
        if (p.touching) p.disarm ??= swallowClick(p.touching);
      },
      onPointerDown: (e: ReactPointerEvent) => {
        cancel();
        p.opened = false;
        if (e.pointerType !== 'touch' || !e.isPrimary) return;
        const target = e.target as Element;
        const at = { x: e.clientX, y: e.clientY };
        p.touching = target;
        p.x = at.x;
        p.y = at.y;
        p.timer = setTimeout(() => {
          p.timer = undefined;
          if (!target.isConnected || !openRef.current(target, at)) return;
          p.opened = true;
          p.disarm = swallowClick(target);
        }, LONG_PRESS_MS);
      },
      onPointerMove: (e: ReactPointerEvent) => {
        if (p.timer !== undefined && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) cancel();
      },
      onPointerUp: lifted,
      // The browser took the touch over (a scroll, a drag).
      onPointerCancel: lifted,
      // The keyboard's right-click: only Chrome and Firefox on Windows and Linux make Shift F10 a `contextmenu`, never Safari.
      onKeyDown: (e: ReactKeyboardEvent) => {
        if (e.key !== 'F10' || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
        const box = (e.target as Element).getBoundingClientRect();
        if (openRef.current(e.target as Element, { x: box.left, y: box.bottom })) e.preventDefault();
      },
    };
  }, []);
}

/* ------------------------------------------------------------ dialogs --- */

export function DialogHost() {
  const dialog = useApp((s) => s.dialog);
  const [value, setValue] = useState('');
  useEffect(() => {
    if (dialog) setValue(dialog.initial ?? '');
  }, [dialog]);
  if (!dialog) return null;
  const finish = (result: string | boolean | null) => {
    useApp.setState({ dialog: null });
    // A passphrase typed here isn't kept once it's been handed over.
    setValue('');
    dialog.resolve(result);
  };
  const isPrompt = dialog.kind === 'prompt';
  const confirm = () => {
    if (isPrompt && !value.trim()) return;
    finish(isPrompt ? value : true);
  };
  return (
    <Modal
      open
      size="sm"
      title={dialog.title}
      description={dialog.message}
      onClose={() => finish(isPrompt ? null : false)}
      initialFocus={isPrompt ? 'input' : '.btn-primary, .btn-danger'}
      className="dialog"
      footer={
        <>
          {!dialog.notice && (
            <button type="button" className="btn btn-ghost" onClick={() => finish(isPrompt ? null : false)}>
              {dialog.cancelLabel ?? 'Cancel'}
            </button>
          )}
          {dialog.altLabel && !isPrompt && (
            <button type="button" className="btn" onClick={() => finish('alt')}>
              {dialog.altLabel}
            </button>
          )}
          {/* Acts directly rather than through form="<id>": a note open behind the dialog could hold
              an element with the same id and take the button's form away. */}
          <button
            type="button"
            className={dialog.danger ? 'btn btn-danger' : 'btn btn-primary'}
            disabled={isPrompt && !value.trim()}
            onClick={confirm}
          >
            {dialog.confirmLabel ?? (isPrompt ? 'Save' : 'OK')}
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          confirm();
        }}
      >
        {isPrompt &&
          (dialog.secret ? (
            // Uncontrolled, as SecretInput in Encryption.tsx: React copies a controlled input's value into
            // its `value` attribute, where a CSS attribute selector could read a passphrase out.
            <input
              className="input"
              type="password"
              placeholder={dialog.placeholder}
              aria-label={dialog.placeholder ?? dialog.title}
              onChange={(e) => setValue(e.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          ) : dialog.date ? (
            // The device's own date picker (a calendar on phones); the value is YYYY-MM-DD.
            <input className="input" type="date" value={value} aria-label={dialog.placeholder ?? dialog.title} onChange={(e) => setValue(e.target.value)} />
          ) : (
            <input
              className="input"
              type="text"
              value={value}
              placeholder={dialog.placeholder}
              aria-label={dialog.placeholder ?? dialog.title}
              onChange={(e) => setValue(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              onFocus={(e) => e.currentTarget.select()}
            />
          ))}
      </form>
    </Modal>
  );
}

/* ------------------------------------------------------------- toasts --- */

export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  const ref = useRef<HTMLDivElement>(null);
  const [pointer, setPointer] = useState(false);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    // A dismissed toast leaves without the browser reporting pointer or focus leaving.
    if (!toasts.length) setPointer(false);
    if (!ref.current?.contains(document.activeElement)) setFocused(false);
  }, [toasts]);
  useEffect(() => holdToasts(pointer || focused), [pointer, focused]);
  useEffect(() => () => holdToasts(false), []);
  return createPortal(
    <div
      ref={ref}
      className="toasts"
      role="status"
      aria-live="polite"
      onPointerEnter={() => setPointer(true)}
      onPointerLeave={() => setPointer(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind ?? 'info'}`}>
          <span className="toast-icon" aria-hidden="true">
            {t.kind === 'error' ? <CircleAlert size={16} /> : t.kind === 'success' ? <CircleCheck size={16} /> : <Info size={16} />}
          </span>
          <span className="toast-msg">{t.message}</span>
          {(t.more?.length || t.action) && (
            // Together, so on a phone they move to a line of their own together.
            <span className="toast-actions">
              {[...(t.more ?? []), ...(t.action ? [t.action] : [])].map((a) => (
                <button
                  key={a.label}
                  type="button"
                  className={`toast-action${a.danger ? ' is-danger' : ''}`}
                  onClick={() => {
                    dismissToast(t.id);
                    a.run();
                  }}
                >
                  {a.label}
                </button>
              ))}
            </span>
          )}
          <button type="button" className="toast-close" aria-label="Dismiss" onClick={() => dismissToast(t.id)}>
            <X size={14} />
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}

/* ------------------------------------------------------------ tooltip --- */

/** One shared tooltip for every element with data-tip (and optional data-tip-kbd). */
export function TooltipHost() {
  const [tip, setTip] = useState<{ text: string; kbd?: string; rect: DOMRect } | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; below: boolean } | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current: HTMLElement | null = null;
    let warmUntil = 0;
    const hide = () => {
      clearTimeout(timer);
      if (current) warmUntil = Date.now() + 500;
      current = null;
      setTip(null);
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const el = (e.target as Element | null)?.closest?.<HTMLElement>('[data-tip]') ?? null;
      if (el === current) return;
      clearTimeout(timer);
      if (!el || !el.dataset.tip) {
        if (current) hide();
        return;
      }
      // Quick when moving on from another tip.
      const delay = current || Date.now() < warmUntil ? 60 : 500;
      current = el;
      setTip(null);
      timer = setTimeout(() => {
        if (current !== el || !el.isConnected) return;
        setTip({ text: el.dataset.tip!, kbd: el.dataset.tipKbd, rect: el.getBoundingClientRect() });
      }, delay);
    };
    document.addEventListener('pointerover', over);
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('keydown', hide, true);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('blur', hide);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('pointerover', over);
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('keydown', hide, true);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('blur', hide);
    };
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!tip || !el) {
      setPos(null);
      return;
    }
    const { width, height } = el.getBoundingClientRect();
    const r = tip.rect;
    const below = r.top - height - 8 < 8;
    const top = below ? r.bottom + 8 : r.top - height - 8;
    const left = Math.min(Math.max(8, r.left + r.width / 2 - width / 2), window.innerWidth - width - 8);
    setPos({ left, top, below });
  }, [tip]);

  if (!tip) return null;
  return createPortal(
    <div
      ref={ref}
      className={`tooltip${pos?.below ? ' is-below' : ''}`}
      role="tooltip"
      style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: -9999 }}
    >
      <span>{tip.text}</span>
      {tip.kbd && (
        <span className="tooltip-kbd">
          {tip.kbd.split(' ').map((k) => (
            <kbd key={k}>{k}</kbd>
          ))}
        </span>
      )}
    </div>,
    document.body,
  );
}

/* ----------------------------------------------------------- lightbox --- */

export function Lightbox() {
  const lightbox = useApp((s) => s.lightbox);
  const [zoom, setZoom] = useState(1);
  useEffect(() => setZoom(1), [lightbox]);
  // A decrypted blob: opened in a tab runs as this site, so only types that can't run script (not SVG).
  const src = lightbox?.src ?? '';
  const [openable, setOpenable] = useState(false);
  useEffect(() => {
    let live = true;
    if (!src.startsWith('blob:')) {
      setOpenable(!!src);
      return;
    }
    setOpenable(false);
    fetch(src)
      .then((r) => r.blob())
      .then((b) => live && setOpenable(SAFE_TO_OPEN.test(b.type) && b.type.startsWith('image/')))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [src]);
  if (!lightbox) return null;
  const close = () => useApp.setState({ lightbox: null });
  return (
    <Modal open onClose={close} size="full" className="lightbox" label={lightbox.alt?.trim() || 'Image'}>
      <div className="lightbox-bar">
        <IconButton label="Zoom out" onClick={() => setZoom((z) => Math.max(0.25, z / 1.25))}>
          <Minus size={18} />
        </IconButton>
        <button
          type="button"
          className="chip-btn"
          onClick={() => setZoom(1)}
          data-tip="Reset zoom"
          aria-label={`${Math.round(zoom * 100)}%, reset zoom`}
        >
          <ScanSearch size={15} aria-hidden="true" /> {Math.round(zoom * 100)}%
        </button>
        <IconButton label="Zoom in" onClick={() => setZoom((z) => Math.min(6, z * 1.25))}>
          <Plus size={18} />
        </IconButton>
        <span className="spacer" />
        {openable &&
          (src.startsWith('blob:') ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => openFileTab(src)}>
              Open original
            </button>
          ) : (
            <a className="btn btn-ghost btn-sm" href={src} target="_blank" rel="noopener noreferrer">
              Open original
            </a>
          ))}
        <IconButton label="Close" onClick={close} shortcut="Esc">
          <X size={20} />
        </IconButton>
      </div>
      <div
        className="lightbox-stage"
        onWheel={(e) => {
          if (!e.ctrlKey && !e.metaKey) return;
          e.preventDefault();
          setZoom((z) => Math.min(6, Math.max(0.25, z * (e.deltaY < 0 ? 1.1 : 0.9))));
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) close();
        }}
      >
        <div className="lightbox-content" style={{ width: `${zoom * 100}%` }}>
          <img src={lightbox.src} alt={lightbox.alt ?? ''} />
        </div>
      </div>
    </Modal>
  );
}

/* --------------------------------------------------------- feedback ----- */

export function Spinner({ label = 'Loading', size = 18 }: { label?: string; size?: number }) {
  return <span className="spinner" role="progressbar" aria-label={label} style={{ width: size, height: size }} />;
}

export function Skeleton({ width, height = 12, radius }: { width?: number | string; height?: number; radius?: number }) {
  return <span className="skeleton" style={{ width, height, borderRadius: radius }} aria-hidden="true" />;
}

export function EmptyState({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="empty-state">
      <span className="empty-state-icon">{icon}</span>
      <p className="empty-state-title">{title}</p>
      {children && <div className="empty-state-body">{children}</div>}
    </div>
  );
}
