/**
 * Every screen through axe-core (names, roles, contrast, focus), light and dark, on a computer and a
 * phone: what a screen reader, a keyboard or tired eyes need from it.
 */
import { expectAccessible } from './checks';
import { test } from './fixtures';
import { everyScreen, open, seed, type Seed } from './screens';

let library: Seed;
test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  library = await seed(browser);
});

const SCREENS = [
  ['a computer', { viewport: { width: 1440, height: 900 } }],
  ['a phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }],
] as const;

for (const [name, options] of SCREENS) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test.describe(`${name}, ${colorScheme}`, () => {
      test.use({ ...options, colorScheme });
      test('has nothing in the way of using it', async ({ page, guard }) => {
        test.setTimeout(300_000);
        guard.allow(/status of 404 \(Not Found\)/);
        await open(page);
        await everyScreen(page, library, (screen) => expectAccessible(page, `${screen} on ${name} (${colorScheme})`));
      });
    });
  }
}
