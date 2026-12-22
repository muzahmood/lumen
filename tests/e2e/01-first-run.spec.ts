/**
 * Journey 1, first run: a brand-new, empty library opens on the encryption set-up, and nothing can be
 * written before it's done (run first, so every later journey works on the library set up here). Then a
 * note is written, saves itself (only ciphertext reaches the server), and is still there after a reload;
 * Home's quick capture makes a note whose first line is the title.
 */
import { expectAccessible, expectTidy } from './checks';
import {
  bootstrap,
  createNote,
  currentNoteId,
  expectSaved,
  focusEnd,
  listRow,
  noteList,
  noteText,
  noteTitle,
  openApp,
  openEncrypted,
  PASSPHRASE,
  rawNote,
  setUpEncryption,
  setUpHeading,
  toasts,
  typeText,
} from './app';
import { expect, test } from './fixtures';

test.describe.configure({ mode: 'serial' });

test('a new library is set up before anything else, however often it opens', async ({ page, guard }) => {
  // Firefox and WebKit report as errors the requests the reload cuts short (Lumen fetching its other screens and fonts meanwhile).
  guard.allow(
    /A ServiceWorker intercepted the request and encountered an unexpected error/,
    /downloadable font: download failed/,
    /Fetch API cannot load .* due to access control checks/,
  );
  expect(await openApp(page)).toBe('setup');
  await expectTidy(page, 'the set-up screen');
  await expectAccessible(page, 'the set-up screen');
  await page.reload();
  expect(await openApp(page)).toBe('setup');
  // Nothing stored meanwhile, and no way to write anything: no note list, no New note.
  await expect(page.getByRole('button', { name: 'New note' })).toHaveCount(0);
  expect((await bootstrap(page)).notes).toEqual([]);

  // A passphrase that's too short, or typed differently twice, is caught before anything changes.
  await page.getByRole('textbox', { name: 'Passphrase', exact: true }).fill('fifteen letters');
  await page.getByRole('textbox', { name: 'Passphrase again' }).fill('fifteen letters');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('alert')).toHaveText('Use at least 16 characters. A few unrelated words work well.');
  await page.getByRole('textbox', { name: 'Passphrase', exact: true }).fill(PASSPHRASE);
  await page.getByRole('textbox', { name: 'Passphrase again' }).fill(`${PASSPHRASE}!`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('alert')).toHaveText('The two passphrases don’t match.');

  // Leaving before the recovery key is saved leaves the library as it was: still to be set up.
  await page.getByRole('textbox', { name: 'Passphrase again' }).fill(PASSPHRASE);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByLabel('Recovery key', { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.reload();
  expect(await openApp(page)).toBe('setup');

  const recoveryKey = await setUpEncryption(page, PASSPHRASE);
  expect(recoveryKey).toMatch(/^[A-Z0-9]{4}(-[A-Z0-9]{4})+$/);
  await expect(noteList(page).getByRole('link')).toHaveCount(0);
  await page.reload();
  expect(await openApp(page)).toBe('ready');
  await expect(noteList(page).getByRole('link')).toHaveCount(0);
  await expect(setUpHeading(page)).toHaveCount(0);
});

test('a new note saves itself, encrypted, and survives a reload', async ({ page }) => {
  await openEncrypted(page);
  const id = await createNote(page, 'Groceries', 'Oat milk and a dozen eggs');
  await expect(noteText(page)).toContainText('Oat milk and a dozen eggs');
  // In the list straight away, with its first words as the preview.
  await expect(listRow(page, 'Groceries')).toContainText('Oat milk');

  // Saved to the server, not just shown: as ciphertext.
  const saved = await rawNote(page, id);
  expect(saved.content).toMatch(/^e1:[A-Za-z0-9_-]+$/);
  expect(saved.title).toBe('');
  expect(JSON.stringify(saved)).not.toContain('Oat milk');

  // An edit to it saves on its own too, with no Save button.
  await focusEnd(page);
  await typeText(page, '\nAnd coffee beans');
  await expect(page.locator('.note-header .save-state')).not.toHaveClass(/is-saved/);
  await expectSaved(page);
  await expect.poll(async () => (await rawNote(page, id)).version).toBeGreaterThan(saved.version);

  await page.reload();
  await expect(noteTitle(page)).toHaveValue('Groceries');
  await expect(noteText(page).or(page.locator('.kb-prose')).first()).toContainText('And coffee beans');
  expect(currentNoteId(page)).toBe(id);
});

test('quick capture on Home: the first line becomes the title', async ({ page }) => {
  await openEncrypted(page);
  const capture = page.getByRole('textbox', { name: 'Quick capture' });
  await capture.fill('Call the plumber\nThe kitchen tap drips at night');
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(toasts(page).getByText('Saved to your notes')).toBeVisible();
  await expect(capture).toHaveValue('');

  await expect(listRow(page, 'Call the plumber')).toBeVisible();
  await listRow(page, 'Call the plumber').click();
  await expect(noteTitle(page)).toHaveValue('Call the plumber');
  await expect(page.locator('.note-pane')).toContainText('The kitchen tap drips at night');
  await expect(page.locator('.note-pane')).not.toContainText('Call the plumber\nThe kitchen');

  // A reload keeps both notes written here.
  await page.reload();
  await expect(noteList(page).getByRole('link')).toHaveCount(2);
});
