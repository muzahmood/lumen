/**
 * Journey 13, on the encrypted library, at desktop size: a note shown inside another with ![[…]], a
 * [[link]] opening its note, a repeating task ticked in Tasks coming back for its next date, and Back
 * closing Settings before it leaves the page.
 */
import { createNote, noteTitle, openEncrypted, openSettings, preview, setMode, sidebar } from './app';
import { expect, test } from './fixtures';

test('embeds, links and repeating tasks', async ({ page }) => {
  // Names of their own, so the test can run again on the same library.
  const id = Math.random().toString(36).slice(2, 6);
  const seeds = `Seed list ${id}`;
  await openEncrypted(page);
  await createNote(page, seeds, `Tomatoes and basil ${id}`);

  // Shown inside another note, read-only, and opened from a link.
  await createNote(page, `Garden plan ${id}`, `Water daily.\n\n![[${seeds}]]\n\nSee [[${seeds}]].`);
  await setMode(page, 'Read');
  const embed = preview(page).locator('.kb-embed.is-filled');
  await expect(embed).toContainText(`Tomatoes and basil ${id}`);
  await expect(embed.locator('.kb-embed-head')).toHaveText(seeds);
  await preview(page).locator('a.kb-wikilink:not(.kb-embed-link)').filter({ hasText: seeds }).click();
  await expect(noteTitle(page)).toHaveValue(seeds);

  // A repeating task, ticked in Tasks: dated, and back for next week.
  await createNote(page, `Chores ${id}`, `- [ ] water the ferns ${id} 🔁 every week 📅 2026-11-17`);
  await sidebar(page).getByRole('button', { name: /^Tasks/ }).click();
  await page.getByRole('checkbox', { name: `Mark done: water the ferns ${id}` }).click();
  await expect(page.getByRole('checkbox', { name: `Mark not done: water the ferns ${id}` })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: `Mark done: water the ferns ${id}` })).toBeVisible();
  await expect(page.locator('.task-row.is-done .task-done-on')).toContainText('Done');
  await expect(page.locator('.task-row:not(.is-done) .task-repeat').first()).toHaveText('Every week');

  // Back closes Settings, and stays on Tasks.
  await openSettings(page, 'Appearance');
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await expect(settings).toBeVisible();
  await page.goBack();
  await expect(settings).toBeHidden();
  await expect(page).toHaveURL(/\/tasks/);
  await expect(page).toHaveTitle('Tasks – Lumen');
});
