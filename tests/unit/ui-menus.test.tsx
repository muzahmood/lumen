// @vitest-environment jsdom
/**
 * Menus, toasts and the small controls of src/components/ui.tsx: a menu button and its menu (keys,
 * closing, the filter box long menus get, Enter on a single match that never picks a destructive
 * action), the toasts that report what happened (with Undo and similar), segmented choices and icon
 * buttons, each as a keyboard or screen-reader user meets them.
 */
import {
  FAKE_TIMERS,
  advance,
  allByName,
  byName,
  click,
  mount,
  nameOf,
  pointerDown,
  press,
  queryByName,
  resetMedia,
  setMedia,
  settle,
  text,
  typeInto,
  unmountAll,
} from './ui-note-helpers';
import { act, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IconButton, LONG_PRESS_MS, MenuButton, MenuPopover, Segmented, Toasts, TooltipHost, usePressMenu, type MenuItem } from '../../src/components/ui';
import { toast, useApp } from '../../src/lib/store';

afterEach(async () => {
  await act(async () => useApp.setState({ toasts: [] }));
  await unmountAll();
  vi.useRealTimers();
  resetMedia();
});

/** The window resized to `width` × `height` (as a phone turning, or its keyboard coming up, does). */
async function resizeWindow(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true });
  await act(async () => void window.dispatchEvent(new Event('resize')));
}

/** Waits out the animation frame a menu moves focus in. */
const frame = () => act(async () => new Promise<void>((r) => setTimeout(r, 30)));
const menu = () => document.querySelector<HTMLElement>('[role="menu"]');
const items = () => allByName(/.*/, '[role^="menuitem"]', menu()!);

function folders(n: number, picked: string[]): MenuItem[] {
  return [
    { heading: 'Move to' },
    ...Array.from({ length: n }, (_, i) => ({ label: `Folder ${i + 1}`, onSelect: () => picked.push(`Folder ${i + 1}`) })),
    { separator: true },
    { label: 'Move to trash', danger: true, onSelect: () => picked.push('trash') },
  ];
}

describe('a menu button', () => {
  it('says it opens a menu, and whether it is open', async () => {
    await mount(<MenuButton label="More" icon={<span />} items={[{ label: 'Duplicate', onSelect: () => undefined }]} />);
    const button = byName('More', 'button');
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(nameOf(menu()!)).toBe('More');
    expect(items().map(nameOf)).toEqual(['Duplicate']);
  });

  it('runs the item chosen and closes the menu', async () => {
    const picked: string[] = [];
    await mount(<MenuButton label="More" icon={<span />} items={folders(3, picked)} />);
    await click(byName('More', 'button'));
    await click(byName('Folder 2', '[role^="menuitem"]'));
    expect(picked).toEqual(['Folder 2']);
    expect(menu()).toBeNull();
  });

  it('closes on Escape and on a press outside it, without running anything', async () => {
    const picked: string[] = [];
    await mount(<MenuButton label="More" icon={<span />} items={folders(3, picked)} />);
    await click(byName('More', 'button'));
    await press('Escape');
    expect(menu()).toBeNull();
    await click(byName('More', 'button'));
    await pointerDown(document.body);
    expect(menu()).toBeNull();
    expect(picked).toEqual([]);
  });

  it('closes when its own button is pressed again', async () => {
    await mount(<MenuButton label="More" icon={<span />} items={[{ label: 'Duplicate' }]} />);
    const button = byName('More', 'button');
    await click(button);
    expect(menu()).not.toBeNull();
    // A real press: pointerdown, then click once the browser has let the page update.
    await pointerDown(button);
    await settle();
    await click(button);
    expect(menu()).toBeNull();
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('moves focus into the menu, and between its items with the arrow keys, going round', async () => {
    await mount(<MenuButton label="More" icon={<span />} items={[{ label: 'One' }, { separator: true }, { label: 'Two' }, { label: 'Three' }]} />);
    await click(byName('More', 'button'));
    await frame();
    expect(nameOf(document.activeElement!)).toBe('One');
    await press('ArrowDown');
    expect(nameOf(document.activeElement!)).toBe('Two');
    await press('ArrowUp');
    await press('ArrowUp');
    expect(nameOf(document.activeElement!)).toBe('Three');
    await press('ArrowDown');
    expect(nameOf(document.activeElement!)).toBe('One');
  });

  it('gives focus back to its button when the menu closes with Escape', async () => {
    await mount(<MenuButton label="More" icon={<span />} items={[{ label: 'One' }, { label: 'Two' }]} />);
    const button = byName('More', 'button');
    button.focus();
    await click(button);
    await frame();
    expect(menu()!.contains(document.activeElement)).toBe(true);
    await press('Escape');
    expect(document.activeElement).toBe(button);
  });

  it('stays open when only the window’s height changes (the keyboard coming up or going), and closes for a new width', async () => {
    const { innerWidth, innerHeight } = window;
    try {
      await mount(<MenuButton label="More" icon={<span />} items={folders(12, [])} />);
      await click(byName('More', 'button'));
      await frame();
      // Android makes room for its keyboard by making the page shorter.
      await resizeWindow(innerWidth, innerHeight - 300);
      expect(menu()).not.toBeNull();
      await resizeWindow(innerWidth, innerHeight);
      expect(menu()).not.toBeNull();
      // The phone turned on its side.
      await resizeWindow(innerHeight, innerWidth);
      expect(menu()).toBeNull();
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: innerWidth, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true });
    }
  });

  it('shows a check beside the chosen item and its hint', async () => {
    await mount(
      <MenuButton
        label="View options"
        icon={<span />}
        items={[
          { label: 'Sort by title', checked: true },
          { label: 'Sort by date', hint: 'Newest first' },
        ]}
      />,
    );
    await click(byName('View options', 'button'));
    expect(byName(/^Sort by title/, '[role^="menuitem"]').classList).toContain('is-checked');
    expect(text(byName(/^Sort by date/, '[role^="menuitem"]'))).toContain('Newest first');
  });
});

describe('the keys in a menu', () => {
  const fruit = (picked: string[]) => ['Apple', 'Banana', 'Blueberry', 'Cherry'].map((label) => ({ label, onSelect: () => picked.push(label) }) as MenuItem);

  // jsdom lays nothing out, so to it nothing has an offsetParent (and nothing could be Tabbed to).
  const offsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')!;
  afterEach(() => Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetParent));

  it('are Home and End for its ends, and Tab goes round it rather than out', async () => {
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get: () => document.body });
    await mount(<MenuButton label="Fruit" icon={<span />} items={fruit([])} />);
    await click(byName('Fruit', 'button'));
    await frame();
    await press('End');
    expect(nameOf(document.activeElement!)).toBe('Cherry');
    await press('Tab');
    expect(nameOf(document.activeElement!)).toBe('Apple');
    await press('Tab', { shift: true });
    expect(nameOf(document.activeElement!)).toBe('Cherry');
    await press('Home');
    expect(nameOf(document.activeElement!)).toBe('Apple');
  });

  it('are letters too, for the next item starting with one', async () => {
    await mount(<MenuButton label="Fruit" icon={<span />} items={fruit([])} />);
    await click(byName('Fruit', 'button'));
    await frame();
    await press('b');
    expect(nameOf(document.activeElement!)).toBe('Banana');
    await press('b');
    expect(nameOf(document.activeElement!)).toBe('Blueberry');
    await press('b');
    expect(nameOf(document.activeElement!)).toBe('Banana');
    // Nothing starts with it: it stays where it is.
    await press('z');
    expect(nameOf(document.activeElement!)).toBe('Banana');
    // Not a shortcut's letter.
    await press('c', { ctrl: true });
    expect(nameOf(document.activeElement!)).toBe('Banana');
  });

  it('go to the filter box as letters, in a menu that has one', async () => {
    await mount(<MenuButton label="Move" icon={<span />} items={folders(12, [])} />);
    await click(byName('Move', 'button'));
    await frame();
    await press('ArrowDown');
    expect(nameOf(document.activeElement!)).toBe('Folder 1');
    await press('f');
    expect(document.activeElement).toBe(byName('Filter this menu', 'input'));
  });
});

describe('a menu opened from a menu', () => {
  function tree(picked: string[], kids = 2): MenuItem[] {
    return [
      { label: 'Pin', onSelect: () => picked.push('Pin') },
      { label: 'Move to folder…', items: () => folders(kids, picked).filter((i) => !i.heading) },
      { label: 'Duplicate', onSelect: () => picked.push('Duplicate') },
    ];
  }

  it('takes its place, is named after its item, and runs what’s chosen in it', async () => {
    const picked: string[] = [];
    await mount(<MenuButton label="More" icon={<span />} items={tree(picked)} />);
    await click(byName('More', 'button'));
    const opener = byName('Move to folder…', '[role^="menuitem"]');
    expect(opener.getAttribute('aria-haspopup')).toBe('menu');
    await click(opener);
    await frame();
    expect(nameOf(menu()!)).toBe('Move to folder');
    expect(document.querySelectorAll('.menu')).toHaveLength(1);
    expect(items().map(nameOf)).toEqual(['Move to folder, back', 'Folder 1', 'Folder 2', 'Move to trash']);
    expect(nameOf(document.activeElement!)).toBe('Folder 1');
    await click(byName('Folder 2', '[role^="menuitem"]'));
    expect(picked).toEqual(['Folder 2']);
    expect(menu()).toBeNull();
  });

  it('goes back to the item it came from, by its Back or the left arrow; the right arrow opens it', async () => {
    const picked: string[] = [];
    await mount(<MenuButton label="More" icon={<span />} items={tree(picked)} />);
    await click(byName('More', 'button'));
    await frame();
    await press('ArrowDown');
    await press('ArrowRight');
    await frame();
    expect(nameOf(menu()!)).toBe('Move to folder');
    await press('ArrowLeft');
    await frame();
    expect(nameOf(menu()!)).toBe('More');
    expect(nameOf(document.activeElement!)).toBe('Move to folder…');
    await press('ArrowRight');
    await frame();
    await click(byName(/, back$/, '[role^="menuitem"]'));
    await frame();
    expect(nameOf(document.activeElement!)).toBe('Move to folder…');
    // On an item with nothing in it, the right arrow does nothing.
    await press('ArrowUp');
    await press('ArrowRight');
    expect(nameOf(menu()!)).toBe('More');
    expect(picked).toEqual([]);
  });

  it('goes to its choices, not to Back, from the filter box and by a letter', async () => {
    const picked: string[] = [];
    await mount(<MenuButton label="More" icon={<span />} items={tree(picked, 12)} />);
    await click(byName('More', 'button'));
    await click(byName('Move to folder…', '[role^="menuitem"]'));
    await frame();
    const filter = byName('Filter this menu', 'input');
    await press('ArrowDown', {}, filter);
    expect(nameOf(document.activeElement!)).toBe('Folder 1');
    filter.focus();
    await typeInto(filter, 'folder 1');
    await press('Enter', {}, filter);
    expect(nameOf(document.activeElement!)).toBe('Folder 1');
    await unmountAll();
    await mount(<MenuButton label="More" icon={<span />} items={tree(picked)} />);
    await click(byName('More', 'button'));
    await click(byName('Move to folder…', '[role^="menuitem"]'));
    await frame();
    await press('m');
    expect(nameOf(document.activeElement!)).toBe('Move to trash');
    await press('m');
    expect(nameOf(document.activeElement!)).toBe('Move to trash');
    expect(picked).toEqual([]);
  });

  it('has a filter box of its own when it’s long, and Escape closes it all', async () => {
    const picked: string[] = [];
    await mount(<MenuButton label="More" icon={<span />} items={tree(picked, 12)} />);
    await click(byName('More', 'button'));
    expect(document.querySelector('.menu-filter')).toBeNull();
    await click(byName('Move to folder…', '[role^="menuitem"]'));
    await frame();
    const filter = byName('Filter this menu', 'input');
    expect(document.activeElement).toBe(filter);
    // Nothing typed yet: left goes back, as from its items. With something there it moves in the words.
    await typeInto(filter, 'x');
    await press('ArrowLeft', {}, filter);
    expect(nameOf(menu()!)).toBe('Move to folder');
    await typeInto(filter, '');
    await press('ArrowLeft', {}, filter);
    await frame();
    expect(nameOf(menu()!)).toBe('More');
    await press('ArrowRight');
    await frame();
    await typeInto(byName('Filter this menu', 'input'), 'folder 7');
    await press('Enter', {}, byName('Filter this menu', 'input'));
    expect(picked).toEqual(['Folder 7']);
    await click(byName('More', 'button'));
    await click(byName('Move to folder…', '[role^="menuitem"]'));
    await press('Escape');
    expect(menu()).toBeNull();
  });
});

describe('a long menu’s filter box', () => {
  it('appears only when there are more than ten choices', async () => {
    await mount(<MenuButton label="Move" icon={<span />} items={folders(9, [])} />);
    await click(byName('Move', 'button'));
    // Nine folders and Move to trash: ten choices.
    expect(document.querySelector('.menu input')).toBeNull();
    await unmountAll();
    await mount(<MenuButton label="Move" icon={<span />} items={folders(10, [])} />);
    await click(byName('Move', 'button'));
    await frame();
    const filter = byName<HTMLInputElement>('Filter this menu', 'input');
    expect(document.activeElement).toBe(filter);
  });

  it('isn’t focused on a touch screen, where that would bring the keyboard up over the menu: the first item is', async () => {
    await setMedia('(pointer: coarse)', true);
    await mount(<MenuButton label="Move" icon={<span />} items={folders(12, [])} />);
    await click(byName('Move', 'button'));
    await frame();
    expect(nameOf(document.activeElement!)).toBe('Folder 1');
    // Tapped, it can be typed into, and the keyboard coming up for it leaves the menu open.
    const filter = byName<HTMLInputElement>('Filter this menu', 'input');
    await typeInto(filter, 'folder 1');
    const { innerWidth, innerHeight } = window;
    try {
      await resizeWindow(innerWidth, innerHeight - 280);
      expect(menu()).not.toBeNull();
      expect(items().map(nameOf)).toEqual(['Folder 1', 'Folder 10', 'Folder 11', 'Folder 12']);
    } finally {
      Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true });
    }
  });

  it('narrows the menu to what matches, in any case, and says when nothing does', async () => {
    await mount(<MenuButton label="Move" icon={<span />} items={folders(12, [])} />);
    await click(byName('Move', 'button'));
    await typeInto(byName('Filter this menu', 'input'), 'FOLDER 1');
    expect(items().map(nameOf)).toEqual(['Folder 1', 'Folder 10', 'Folder 11', 'Folder 12']);
    // Headings and separators go while filtering.
    expect(text(menu()!)).not.toContain('Move to');
    await typeInto(byName('Filter this menu', 'input'), 'zzz');
    expect(items()).toHaveLength(0);
    // Said beside the menu, as the box is: a menu holds only its items.
    expect(text(document.querySelector('.menu [role="status"]')!)).toBe('Nothing matches');
    expect(menu()!.querySelector('input')).toBeNull();
  });

  it('picks the one match on Enter', async () => {
    const picked: string[] = [];
    await mount(<MenuButton label="Move" icon={<span />} items={folders(12, picked)} />);
    await click(byName('Move', 'button'));
    const filter = byName('Filter this menu', 'input');
    await typeInto(filter, 'folder 7');
    await press('Enter', {}, filter);
    expect(picked).toEqual(['Folder 7']);
    expect(menu()).toBeNull();
  });

  it('never picks a destructive action on Enter, even as the only match: it goes to it instead', async () => {
    const picked: string[] = [];
    await mount(<MenuButton label="Move" icon={<span />} items={folders(12, picked)} />);
    await click(byName('Move', 'button'));
    const filter = byName('Filter this menu', 'input');
    await typeInto(filter, 'trash');
    await press('Enter', {}, filter);
    expect(picked).toEqual([]);
    expect(menu()).not.toBeNull();
    expect(nameOf(document.activeElement!)).toBe('Move to trash');
  });

  it('goes to the first match on Enter when several match, and to the items with the arrow keys', async () => {
    const picked: string[] = [];
    await mount(<MenuButton label="Move" icon={<span />} items={folders(12, picked)} />);
    await click(byName('Move', 'button'));
    // The menu focuses its filter box in the next frame; moving focus before then would race that.
    await frame();
    const filter = byName('Filter this menu', 'input');
    await typeInto(filter, 'folder 1');
    await press('Enter', {}, filter);
    expect(picked).toEqual([]);
    expect(nameOf(document.activeElement!)).toBe('Folder 1');
    filter.focus();
    await press('ArrowUp', {}, filter);
    expect(nameOf(document.activeElement!)).toBe('Folder 12');
  });
});

/* ------------------------------------------------------------- toasts --- */

describe('toasts', () => {
  it('are announced politely to screen readers', async () => {
    await mount(<Toasts />);
    await act(async () => void toast('Link copied', { kind: 'success' }));
    const region = document.querySelector('.toasts')!;
    expect(region.getAttribute('role')).toBe('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(text(region)).toContain('Link copied');
  });

  it('run their action once, then go', async () => {
    const undo = vi.fn();
    const forever = vi.fn();
    await mount(<Toasts />);
    await act(
      async () =>
        void toast('Moved to trash', { more: [{ label: 'Delete forever', danger: true, run: forever }], action: { label: 'Undo', run: undo } }),
    );
    // The main action comes last; a destructive one is styled as such.
    const buttons = Array.from(document.querySelectorAll('.toast button.toast-action')).map(nameOf);
    expect(buttons).toEqual(['Delete forever', 'Undo']);
    expect(byName('Delete forever', 'button').classList).toContain('is-danger');
    await click(byName('Undo', 'button'));
    expect(undo).toHaveBeenCalledTimes(1);
    expect(forever).not.toHaveBeenCalled();
    expect(queryByName('Undo', 'button')).toBeNull();
  });

  it('can be dismissed', async () => {
    await mount(<Toasts />);
    await act(async () => void toast('Note restored'));
    await click(byName('Dismiss', 'button'));
    expect(text()).not.toContain('Note restored');
  });

  it('go by themselves: a few seconds, longer with an action or for an error, longer still with several actions', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    await mount(<Toasts />);
    await act(async () => {
      toast('Saved');
      toast('Couldn’t save', { kind: 'error' });
      toast('Moved', { action: { label: 'Undo', run: () => undefined } });
    });
    await advance(3300);
    expect(useApp.getState().toasts.map((t) => t.message)).toEqual(['Couldn’t save', 'Moved']);
    await advance(3000);
    expect(useApp.getState().toasts).toEqual([]);
    await act(async () => void toast('Trash', { more: [{ label: 'Delete forever', run: () => undefined }], action: { label: 'Undo', run: () => undefined } }));
    await advance(7000);
    expect(useApp.getState().toasts).toHaveLength(1);
    await advance(1100);
    expect(useApp.getState().toasts).toHaveLength(0);
    await act(async () => void toast('Stays', { timeout: 0 }));
    await advance(60_000);
    expect(useApp.getState().toasts.map((t) => t.message)).toEqual(['Stays']);
  });

  it('say the same thing once, but keep each Undo', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    await mount(<Toasts />);
    const opened: string[] = [];
    await act(async () => {
      toast('Added to today’s journal', { action: { label: 'Open', run: () => opened.push('first') } });
      toast('Added to today’s journal', { action: { label: 'Open', run: () => opened.push('second') } });
    });
    expect(useApp.getState().toasts.map((t) => t.message)).toEqual(['Added to today’s journal']);
    useApp.getState().toasts[0].action!.run();
    expect(opened).toEqual(['second']);
    // Its time starts again: the replaced one's timer is gone with it.
    await advance(5000);
    expect(useApp.getState().toasts).toHaveLength(1);
    await advance(1100);
    expect(useApp.getState().toasts).toHaveLength(0);
    // Two notes trashed: two Undos, one for each.
    await act(async () => {
      toast('Moved to trash', { action: { label: 'Undo', run: () => undefined } });
      toast('Moved to trash', { action: { label: 'Undo', run: () => undefined } });
    });
    expect(useApp.getState().toasts).toHaveLength(2);
  });

  it('stay while the pointer is over them, so Undo can still be pressed, then take the time they had left', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    await mount(<Toasts />);
    await act(async () => void toast('Moved to trash', { action: { label: 'Undo', run: () => undefined } }));
    const shown = () => useApp.getState().toasts.length;
    await advance(4000);
    // The pointer comes over it with 2 s to go, and rests there.
    const one = document.querySelector('.toast')!;
    await act(async () => void one.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })));
    await advance(30_000);
    expect(shown()).toBe(1);
    await act(async () => void one.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' })));
    await advance(1900);
    expect(shown()).toBe(1);
    await advance(200);
    expect(shown()).toBe(0);
  });

  it('stay while focus is in them, so a keyboard can reach Undo in time', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    await mount(
      <>
        <button type="button">Elsewhere</button>
        <Toasts />
      </>,
    );
    await act(async () => void toast('Moved to trash', { action: { label: 'Undo', run: () => undefined } }));
    await act(async () => byName('Undo', 'button').focus());
    await advance(60_000);
    expect(useApp.getState().toasts).toHaveLength(1);
    // Focus moves on: its time runs again.
    await act(async () => byName('Elsewhere', 'button').focus());
    await advance(6100);
    expect(useApp.getState().toasts).toHaveLength(0);
    // Pressing Undo took the focused toast away: the next one isn't held for it.
    await act(async () => void toast('Moved to trash', { action: { label: 'Undo', run: () => undefined } }));
    await act(async () => byName('Undo', 'button').focus());
    await act(async () => byName('Undo', 'button').click());
    await act(async () => void toast('Note restored'));
    await advance(3300);
    expect(useApp.getState().toasts).toHaveLength(0);
  });

  it('show at most four at once, the oldest going first', async () => {
    await mount(<Toasts />);
    await act(async () => {
      for (const m of ['one', 'two', 'three', 'four', 'five']) toast(m);
    });
    expect(Array.from(document.querySelectorAll('.toast-msg')).map((m) => m.textContent)).toEqual(['two', 'three', 'four', 'five']);
  });
});

/* --------------------------------------------- a long press on a touch screen --- */

/** A list whose rows have a menu (as the note list's do), and a gap between them that has none. */
function PressList({ opened, followed }: { opened: Array<{ x: number; y: number }>; followed: () => void }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const press = usePressMenu((target, where) => {
    if (!target.closest('a')) return false;
    opened.push(where);
    setAt(where);
    return true;
  });
  return (
    <div {...press}>
      <a
        href="/note/n1"
        onClick={(e) => {
          e.preventDefault();
          followed();
        }}
      >
        <span>Groceries</span>
      </a>
      <span className="gap">Between rows</span>
      {at && <MenuPopover anchor={at} items={[{ label: 'Pin to top' }]} onClose={() => setAt(null)} />}
    </div>
  );
}

function finger(type: string, el: Element, at = { x: 40, y: 60 }, pointerType = 'touch') {
  const ev = new PointerEvent(type, { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, pointerType, isPrimary: true, pointerId: 1 });
  el.dispatchEvent(ev);
  return ev;
}

describe('a long press (what a right-click opens, on a touch screen)', () => {
  it('opens the menu where the finger rests after half a second, and the lifted finger doesn’t open the row too', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    const opened: Array<{ x: number; y: number }> = [];
    const followed = vi.fn();
    await mount(<PressList opened={opened} followed={followed} />);
    const label = byName('Groceries', 'span');
    await act(async () => void finger('pointerdown', label, { x: 120, y: 200 }));
    await advance(LONG_PRESS_MS - 100);
    expect(menu()).toBeNull();
    await advance(100);
    expect(opened).toEqual([{ x: 120, y: 200 }]);
    expect(menu()).not.toBeNull();
    // Android sends its own long press too: the menu opens once.
    const native = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 200 });
    await act(async () => void label.dispatchEvent(native));
    expect(native.defaultPrevented).toBe(true);
    expect(opened).toHaveLength(1);
    await act(async () => {
      finger('pointerup', label, { x: 120, y: 200 });
      label.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(followed).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
    // The next tap is a tap.
    await act(async () => void label.click());
    expect(followed).toHaveBeenCalledTimes(1);
  });

  it('never chooses an item of the menu that opened under the finger, whichever long press opened it', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    for (const own of [true, false]) {
      const opened: Array<{ x: number; y: number }> = [];
      const chosen = vi.fn();
      function Under() {
        const [at, setAt] = useState<{ x: number; y: number } | null>(null);
        const press = usePressMenu((_, where) => {
          opened.push(where);
          setAt(where);
          return true;
        });
        return (
          <div {...press}>
            <a href="/note/n1">Groceries</a>
            {at && <MenuPopover anchor={at} items={[{ label: 'Move to trash', onSelect: chosen }]} onClose={() => setAt(null)} />}
          </div>
        );
      }
      await mount(<Under />);
      const row = byName('Groceries', 'a');
      await act(async () => void finger('pointerdown', row));
      // The app's own, or the browser's (Android sends one), got in first.
      if (own) await advance(LONG_PRESS_MS);
      else await act(async () => void row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 60 })));
      expect(opened).toHaveLength(1);
      // Near the foot of the screen the menu opens where the finger is: lifting it isn't choosing.
      await act(async () => {
        finger('pointerup', row);
        byName('Move to trash', '[role="menuitem"]').click();
      });
      expect(chosen).not.toHaveBeenCalled();
      expect(menu()).not.toBeNull();
      // A tap of its own is, however soon.
      await act(async () => {
        finger('pointerdown', byName('Move to trash', '[role="menuitem"]'));
        finger('pointerup', byName('Move to trash', '[role="menuitem"]'));
        byName('Move to trash', '[role="menuitem"]').click();
      });
      expect(chosen).toHaveBeenCalledTimes(1);
      await unmountAll();
    }
  });

  it('is cancelled by the finger moving (a scroll) or the browser taking the touch over', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    const opened: Array<{ x: number; y: number }> = [];
    await mount(<PressList opened={opened} followed={() => undefined} />);
    const label = byName('Groceries', 'span');
    await act(async () => {
      finger('pointerdown', label, { x: 40, y: 60 });
      // A few pixels' wobble isn't a move.
      finger('pointermove', label, { x: 44, y: 63 });
    });
    await act(async () => void finger('pointermove', label, { x: 40, y: 90 }));
    await advance(LONG_PRESS_MS * 2);
    await act(async () => void finger('pointerdown', label));
    await act(async () => void finger('pointercancel', label));
    await advance(LONG_PRESS_MS * 2);
    expect(opened).toEqual([]);
    expect(menu()).toBeNull();
  });

  it('is only for a finger: a mouse button held down opens nothing, a right-click does', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    const opened: Array<{ x: number; y: number }> = [];
    await mount(<PressList opened={opened} followed={() => undefined} />);
    const label = byName('Groceries', 'span');
    await act(async () => void finger('pointerdown', label, { x: 40, y: 60 }, 'mouse'));
    await advance(LONG_PRESS_MS * 2);
    expect(opened).toEqual([]);
    const right = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 7, clientY: 9 });
    await act(async () => void label.dispatchEvent(right));
    expect(right.defaultPrevented).toBe(true);
    expect(opened).toEqual([{ x: 7, y: 9 }]);
  });

  it('opens from the keyboard by Shift F10, which Safari never makes a right-click; elsewhere it’s left to the browser', async () => {
    const opened: Array<{ x: number; y: number }> = [];
    await mount(<PressList opened={opened} followed={() => undefined} />);
    expect((await press('F10', { shift: true }, document.querySelector('.gap'))).defaultPrevented).toBe(false);
    expect((await press('F10', {}, byName('Groceries', 'a'))).defaultPrevented).toBe(false);
    expect(opened).toEqual([]);
    expect((await press('F10', { shift: true }, byName('Groceries', 'a'))).defaultPrevented).toBe(true);
    expect(opened).toHaveLength(1);
    expect(menu()).not.toBeNull();
  });

  it('leaves what has no menu to the browser', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    const opened: Array<{ x: number; y: number }> = [];
    await mount(<PressList opened={opened} followed={() => undefined} />);
    const gap = document.querySelector('.gap')!;
    const right = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    await act(async () => void gap.dispatchEvent(right));
    expect(right.defaultPrevented).toBe(false);
    await act(async () => void finger('pointerdown', gap));
    await advance(LONG_PRESS_MS * 2);
    expect(opened).toEqual([]);
  });
});

/* ------------------------------------------------- choices and buttons --- */

function ViewChoice({ onChange }: { onChange?: (v: string) => void }) {
  const [value, setValue] = useState<'edit' | 'split' | 'read'>('edit');
  return (
    <Segmented
      label="View"
      value={value}
      onChange={(v) => {
        setValue(v);
        onChange?.(v);
      }}
      options={[
        { value: 'edit', label: 'Edit', icon: <svg />, hideLabel: true },
        { value: 'split', label: 'Split', icon: <svg />, hideLabel: true },
        { value: 'read', label: 'Read' },
      ]}
    />
  );
}

describe('a segmented choice', () => {
  it('is a named group of radio buttons, each named even when only its icon shows', async () => {
    await mount(<ViewChoice />);
    const group = document.querySelector('[role="radiogroup"]')!;
    expect(nameOf(group)).toBe('View');
    const radios = Array.from(group.querySelectorAll('[role="radio"]'));
    expect(radios.map(nameOf)).toEqual(['Edit', 'Split', 'Read']);
    expect(radios.map((r) => r.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
  });

  it('changes on a click', async () => {
    const onChange = vi.fn();
    await mount(<ViewChoice onChange={onChange} />);
    await click(byName('Read', '[role="radio"]'));
    expect(onChange).toHaveBeenCalledWith('read');
    expect(byName('Read', '[role="radio"]').getAttribute('aria-checked')).toBe('true');
    expect(byName('Edit', '[role="radio"]').getAttribute('aria-checked')).toBe('false');
  });

  it('moves the choice with the arrow keys, as a radio group does', async () => {
    const onChange = vi.fn();
    await mount(<ViewChoice onChange={onChange} />);
    const edit = byName('Edit', '[role="radio"]');
    edit.focus();
    await press('ArrowRight', {}, edit);
    expect(onChange).toHaveBeenCalledWith('split');
  });
});

describe('the tooltip', () => {
  it('shows after a pause, and at once when the pointer moves straight on to another', async () => {
    vi.useFakeTimers(FAKE_TIMERS);
    await mount(
      <>
        <TooltipHost />
        <button data-tip="One">1</button>
        <button data-tip="Two">2</button>
      </>,
    );
    const over = (name: string) => act(async () => void byName(name, 'button').dispatchEvent(new MouseEvent('pointerover', { bubbles: true })));
    const tip = () => document.querySelector('[role="tooltip"]')?.textContent ?? null;
    await over('1');
    await advance(400);
    expect(tip()).toBeNull();
    await advance(150);
    expect(tip()).toBe('One');
    await over('2');
    await advance(80);
    expect(tip()).toBe('Two');
  });
});

describe('an icon button', () => {
  it('is named by its label, with the label and shortcut as its tooltip', async () => {
    await mount(
      <IconButton label="Show sidebar" shortcut="Ctrl \">
        <svg />
      </IconButton>,
    );
    const b = byName('Show sidebar', 'button');
    expect(b.getAttribute('data-tip')).toBe('Show sidebar');
    expect(b.getAttribute('data-tip-kbd')).toBe('Ctrl \\');
    expect(b.getAttribute('type')).toBe('button');
    expect(b.hasAttribute('aria-pressed')).toBe(false);
  });

  it('says whether it is on when it is a toggle', async () => {
    const { rerender } = await mount(
      <IconButton label="Pin to top" active={false}>
        <svg />
      </IconButton>,
    );
    expect(byName('Pin to top', 'button').getAttribute('aria-pressed')).toBe('false');
    await rerender(
      <IconButton label="Pin to top" active>
        <svg />
      </IconButton>,
    );
    expect(byName('Pin to top', 'button').getAttribute('aria-pressed')).toBe('true');
  });
});
