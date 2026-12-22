/**
 * Every screen at every size: a phone, a small phone, a phone on its side, a tablet, a laptop and a wide
 * screen. Each is held to checks.ts (nothing off the side, no words cut off, no control under another,
 * taps big enough for a finger), so a change that breaks one size shows up whichever it was made on.
 */
import type { BrowserContextOptions } from '@playwright/test';
import { expectTidy } from './checks';
import { expect, test } from './fixtures';
import { everyScreen, open, seed, toNote, type Seed } from './screens';

const touch = { isMobile: true, hasTouch: true } as const;
const DEVICES: Record<string, BrowserContextOptions> = {
  'a phone': { viewport: { width: 390, height: 844 }, ...touch },
  'a small phone': { viewport: { width: 320, height: 640 }, ...touch },
  'a phone on its side': { viewport: { width: 844, height: 390 }, ...touch },
  'a tablet': { viewport: { width: 820, height: 1180 }, ...touch },
  'a laptop': { viewport: { width: 1280, height: 720 } },
  'a wide screen': { viewport: { width: 1920, height: 1080 } },
};

let library: Seed;
test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  library = await seed(browser);
});

for (const [name, options] of Object.entries(DEVICES)) {
  test.describe(name, () => {
    test.use(options);
    test('shows every screen whole', async ({ page, guard }) => {
      test.setTimeout(240_000);
      // Asking for a note that isn't there is answered so, which the browser logs.
      guard.allow(/status of 404 \(Not Found\)/);
      await open(page);
      await everyScreen(page, library, (screen) => expectTidy(page, `${screen} on ${name}`));
    });
  });
}

test('the smallest three-pane window with both side panes dragged to their widest leaves the note its room', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await open(page);
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--sidebar-w', '360px');
    document.documentElement.style.setProperty('--list-w', '520px');
  });
  await toNote(page, library.noteId, library.title);
  await expect.poll(() => page.locator('.main-slot').evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(420);
  await expectTidy(page, 'a note beside the widest panes');
});
