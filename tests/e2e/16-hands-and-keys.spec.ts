/**
 * Journey 16, on the encrypted library: what fingers and the keyboard do. On a phone, real touches (sent
 * through the browser's own input, as a finger's are): a long press for a note's menu, and a list item
 * moved in and out from the formatting bar. On a computer: find and replace in a note, menus worked from the keyboard, Delete
 * in the list, and folders gone through without the sidebar.
 */
import type { CDPSession, Locator, Page } from '@playwright/test';
import { createNote, dialog, expectSaved, focusEnd, folderItem, listRow, menu, menuItem, newFolder, noteList, noteText, noteTitle, openEncrypted, rawNote, sidebar, tabBar, toasts, typeText } from './app';
import { expect, test } from './fixtures';

const id = () => Math.random().toString(36).slice(2, 6);

/** A finger: put down at one point, moved to another in steps, and lifted. */
async function swipe(page: Page, from: { x: number; y: number }, to: { x: number; y: number }, { hold = 0, steps = 8 } = {}) {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  const touch = (type: string, points: Array<{ x: number; y: number }>) => cdp.send('Input.dispatchTouchEvent', { type: type as 'touchStart', touchPoints: points });
  await touch('touchStart', [from]);
  if (hold) await page.waitForTimeout(hold);
  for (let i = 1; i <= steps; i++) {
    await touch('touchMove', [{ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps }]);
    await page.waitForTimeout(16);
  }
  await touch('touchEnd', []);
  await cdp.detach();
}

const middle = async (el: Locator) => {
  const box = (await el.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

test.describe('with a finger', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  /** A note made from the phone's tab bar. */
  async function write(page: Page, title: string, text = '') {
    await tabBar(page).getByRole('button', { name: 'New note', exact: true }).tap();
    await noteTitle(page).fill(title);
    if (text) {
      await noteTitle(page).press('Enter');
      await expect(noteText(page)).toBeFocused();
      await typeText(page, text);
    }
    await expectSaved(page);
    await page.getByRole('button', { name: 'Back', exact: true }).tap();
    await tabBar(page).getByRole('button', { name: 'Notes', exact: true }).tap();
    await expect(listRow(page, title)).toBeVisible();
  }

  test('a long press opens a note’s menu, which moves it to a folder; the folder’s list goes back up', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'the press is made through Chrome’s DevTools protocol (swipe above)');
    await openEncrypted(page);
    const tag = id();
    const title = `Pressed ${tag}`;
    await write(page, title, 'And held');
    // Folders to move it to, one in the other.
    await tabBar(page).getByRole('button', { name: 'Library', exact: true }).tap();
    for (const name of [`Outer ${tag}`]) {
      await sidebar(page).getByRole('button', { name: 'New folder' }).tap();
      const ask = dialog(page, 'New folder');
      await ask.getByRole('textbox', { name: 'Folder name' }).fill(name);
      await ask.getByRole('button', { name: 'Create folder' }).tap();
      await expect(folderItem(page, name)).toBeVisible();
    }
    await sidebar(page).getByRole('button', { name: `Outer ${tag} options` }).tap();
    await menuItem(page, 'New subfolder').tap();
    const ask = dialog(page, 'New subfolder');
    await ask.getByRole('textbox', { name: 'Folder name' }).fill(`Inner ${tag}`);
    await ask.getByRole('button', { name: 'Create folder' }).tap();
    await expect(folderItem(page, `Inner ${tag}`)).toBeVisible();

    await sidebar(page).getByRole('button', { name: 'Close menu' }).tap();
    await expect(page.locator('.sidebar-slot')).toBeHidden();

    const row = listRow(page, title);
    await row.scrollIntoViewIfNeeded();
    const at = await middle(row);
    await swipe(page, at, at, { hold: 750, steps: 1 });
    await expect(menu(page)).toBeVisible();
    await menuItem(page, 'Move to folder…').tap();
    await expect(page.getByRole('menu', { name: 'Move to folder' })).toBeVisible();
    await menuItem(page, `Inner ${tag}`).tap();
    await expect(row).toContainText(`Inner ${tag}`);

    // That folder, from the library: the one above it is a tap away, and back down again.
    await tabBar(page).getByRole('button', { name: 'Library', exact: true }).tap();
    await folderItem(page, `Inner ${tag}`).tap();
    const heading = (name: string) => noteList(page).getByRole('heading', { name, level: 1 });
    await expect(heading(`Inner ${tag}`)).toBeVisible();
    await expect(row).toBeVisible();
    await page.getByRole('button', { name: `Up to Outer ${tag}` }).tap();
    await expect(heading(`Outer ${tag}`)).toBeVisible();
    await page.getByRole('navigation', { name: 'Folders nearby' }).getByRole('button', { name: `Inner ${tag}` }).tap();
    await expect(heading(`Inner ${tag}`)).toBeVisible();
  });

  test('a list item goes in under another and back out from the formatting bar', async ({ page }) => {
    await openEncrypted(page);
    const title = `Indented ${id()}`;
    await tabBar(page).getByRole('button', { name: 'New note', exact: true }).tap();
    await noteTitle(page).fill(title);
    await noteTitle(page).press('Enter');
    await expect(noteText(page)).toBeFocused();
    await typeText(page, '- Bread\n- Rye');
    const bar = page.getByRole('toolbar', { name: 'Formatting' });
    await bar.getByRole('button', { name: 'Move in' }).tap();
    await expectSaved(page);
    const noteId = new URL(page.url()).pathname.split('/').pop()!;
    // (Encrypted on the server: read back as the reading view draws it.)
    await page.getByRole('button', { name: 'Read', exact: true }).tap();
    await expect(page.locator('.kb-prose li li')).toHaveText('Rye');
    await page.getByRole('button', { name: 'Edit', exact: true }).tap();
    await focusEnd(page);
    await bar.getByRole('button', { name: 'Move out' }).tap();
    await expectSaved(page);
    await page.getByRole('button', { name: 'Read', exact: true }).tap();
    await expect(page.locator('.kb-prose li')).toHaveText(['Bread', 'Rye']);
    await expect(page.locator('.kb-prose li li')).toHaveCount(0);
    expect((await rawNote(page, noteId)).version).toBeGreaterThan(1);
  });
});

test.describe('with a keyboard', () => {
  test('find and replace in a note', async ({ page }) => {
    await openEncrypted(page);
    await createNote(page, `Found ${id()}`, 'A cat sat. The cat ran. Concat the lot.');
    // From the list, not only from the text.
    await noteList(page).getByRole('searchbox').click();
    await page.keyboard.press('Control+f');
    const bar = page.locator('.cm-search');
    const matches = page.locator('.note-pane .cm-searchMatch');
    await expect(bar).toBeVisible();
    await expect(bar.getByRole('textbox', { name: 'Find in note' })).toBeFocused();
    await page.keyboard.type('cat');
    await expect(matches).toHaveCount(3);
    await bar.getByRole('checkbox', { name: 'Whole words' }).check();
    await expect(matches).toHaveCount(2);
    await bar.getByRole('textbox', { name: 'Replace with' }).pressSequentially('dog');
    await bar.getByRole('button', { name: 'Replace all' }).click();
    await expect(noteText(page)).toContainText('A dog sat. The dog ran. Concat the lot.');
    await expect(matches).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(bar).toBeHidden();
    await expect(noteText(page)).toBeFocused();
    // One step to undo.
    await page.keyboard.press('Control+z');
    await expect(noteText(page)).toContainText('A cat sat. The cat ran. Concat the lot.');
    await expectSaved(page);

    // From the ⋯ menu in reading view: the note opens for editing, where it finds.
    await page.getByRole('radiogroup', { name: 'View' }).getByRole('radio', { name: 'Read' }).click();
    await page.locator('.note-header').getByRole('button', { name: 'More', exact: true }).click();
    await menuItem(page, /^Find in note/).click();
    await expect(bar.getByRole('textbox', { name: 'Find in note' })).toBeFocused();
    await expect(noteText(page)).toBeVisible();
  });

  test('a new diagram opens at its code, drawn below as it’s written', async ({ page }) => {
    await openEncrypted(page);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Control+k');
    await page.getByRole('option', { name: /New diagram/ }).click();
    const drawing = page.locator('.note-pane .cm-lp-mermaid.is-preview img');
    await expect(drawing).toBeVisible();
    await page.keyboard.type('\nE --> F[Typed here]');
    // A picture: its words are in what it says for a screen reader.
    await expect(drawing).toHaveAttribute('alt', /Typed here/);
    await expectSaved(page);
  });

  test('every formatting key does what Settings says, strikethrough by either of its keys', async ({ page }) => {
    await openEncrypted(page);
    await createNote(page, `Keys ${id()}`);
    await focusEnd(page);
    /** A line typed, its first word chosen, then the keys. */
    const line = async (text: string, keys: string, after?: () => Promise<void>) => {
      await page.keyboard.insertText(text);
      await page.keyboard.press('Home');
      await page.keyboard.press('Control+Shift+ArrowRight');
      await page.keyboard.press(keys);
      await after?.();
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
    };
    await line('bold here', 'Control+b');
    await line('italic here', 'Control+i');
    await line('struck here', 'Control+Shift+X');
    // The second key, for where Ctrl Shift X is taken first (AMD Radeon Software, Edge's Web select).
    await line('gone here', 'Alt+Shift+Digit5');
    await line('marked here', 'Control+Shift+H');
    await line('coded here', 'Control+Backquote');
    // The address is chosen, ready to be typed over.
    await line('linked here', 'Control+Shift+K', () => page.keyboard.insertText('https://example.com/'));
    await line('Big title', 'Control+Alt+Digit1');
    await line('Small title', 'Control+Alt+Digit3');
    await line('## Plain again', 'Control+Alt+Digit0');
    await page.keyboard.insertText('a task');
    await page.keyboard.press('Control+Enter');
    await expectSaved(page);

    await page.keyboard.press('Control+e');
    const read = page.locator('.note-pane .kb-prose').first();
    await expect(read.locator('strong')).toHaveText('bold');
    await expect(read.locator('em')).toHaveText('italic');
    await expect(read.locator('s, del')).toHaveText(['struck', 'gone']);
    await expect(read.locator('mark')).toHaveText('marked');
    await expect(read.locator('code')).toHaveText('coded');
    await expect(read.getByRole('link', { name: 'linked' })).toHaveAttribute('href', 'https://example.com/');
    await expect(read.getByRole('heading', { level: 1, name: 'Big title' })).toBeVisible();
    await expect(read.getByRole('heading', { level: 3, name: 'Small title' })).toBeVisible();
    await expect(read.getByText('Plain again', { exact: true })).toBeVisible();
    await expect(read.getByRole('heading', { name: 'Plain again' })).toHaveCount(0);
    await expect(read.getByRole('checkbox')).toHaveCount(1);
    await page.keyboard.press('Control+e');
    await expect(noteText(page)).toBeVisible();

    // Settings lists both of strikethrough's keys.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('?');
    await expect(dialog(page, 'Settings').locator('.shortcut', { hasText: 'Strikethrough' })).toHaveText(/Ctrl\s*Shift\s*X\s*or\s*Alt\s*Shift\s*5/);
  });

  test('a note’s menu, the list and its folders, all from the keyboard', async ({ page }) => {
    await openEncrypted(page);
    const tag = id();
    await newFolder(page, `Keyed ${tag}`);
    await createNote(page, `Second ${tag}`, 'Below');
    await createNote(page, `First ${tag}`, 'Above');
    await sidebar(page).getByRole('button', { name: 'Home', exact: true }).click();
    await sidebar(page).getByRole('button', { name: /^All notes/ }).click();
    await listRow(page, `First ${tag}`).focus();
    await page.keyboard.press('Shift+F10');
    await expect(menu(page)).toBeVisible();
    // By its first letter, then in and along by the arrows.
    await page.keyboard.press('m');
    await expect(menuItem(page, 'Move to folder…')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('menu', { name: 'Move to folder' })).toBeVisible();
    await page.keyboard.press('ArrowLeft');
    await expect(menuItem(page, 'Move to folder…')).toBeFocused();
    await page.keyboard.press('Enter');
    await menuItem(page, `Keyed ${tag}`).focus();
    await page.keyboard.press('Enter');
    await expect(listRow(page, `First ${tag}`)).toContainText(`Keyed ${tag}`);

    await listRow(page, `First ${tag}`).focus();
    await page.keyboard.press('Delete');
    await expect(listRow(page, `First ${tag}`)).toHaveCount(0);
    await toasts(page).locator('.toast', { hasText: 'Moved to trash' }).getByRole('button', { name: 'Undo' }).click();
    await expect(listRow(page, `First ${tag}`)).toBeVisible();

    // The sidebar hidden: the folder's list has what its tree did.
    await folderItem(page, `Keyed ${tag}`).click();
    await page.getByRole('button', { name: 'Folder options' }).click();
    await menuItem(page, 'New subfolder').click();
    const ask = dialog(page, 'New subfolder');
    await ask.getByRole('textbox', { name: 'Folder name' }).fill(`Under ${tag}`);
    await ask.getByRole('button', { name: 'Create folder' }).click();
    const nearby = page.getByRole('navigation', { name: 'Folders nearby' });
    await expect(nearby).toBeHidden();
    await page.keyboard.press('Control+\\');
    await expect(nearby.getByRole('button', { name: `Under ${tag}` })).toBeVisible();
    await page.keyboard.press('Control+\\');

    // ? shows the shortcuts.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('?');
    await expect(page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Shortcuts' })).toHaveAttribute('aria-current', 'page');
  });
});
