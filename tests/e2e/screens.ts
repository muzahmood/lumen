/**
 * A library with one of everything, and the way to every screen of the app at any size, for the suites
 * that look at them all (14-layout, 15-accessibility).
 */
import { expect, type Browser, type Locator, type Page } from '@playwright/test';
import { createNote, currentNoteId, dialog, expectSaved, listRow, menu, menuItem, newFolder, noteList, noteText, noteTitle, openApp, openEncrypted, secrets, settled, sidebar, tabBar, typeText, unlock, waitLoaded } from './app';

export interface Seed {
  noteId: string;
  shortId: string;
  short: string;
  folder: string;
  title: string;
}

const due = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

const everything = (other: string) => `Some **bold**, *italic*, ==highlighted== and \`code\`, a [link](https://example.com) and a [[${other}]].

> [!tip] A callout
> With **formatting**.

## Lists

- One
  - Nested, with a line long enough that it wraps on to a second on a narrow screen
1. First
2. Second

- [x] Done
- [ ] Renew the licence due:${due(1)}
- [ ] Pay the bill due:${due(-2)}

## Table

| Plan | Monthly premium | Deductible | Out-of-pocket | Network | Notes |
|---|---:|---:|---:|:---:|---|
| Alpha Select | $0.00 | $195.00 | $5,900 | HMO | Dental included |
| Beta Choice | $42.50 | $0.00 | $7,550 | PPO | Out-of-network covered |

## Code

\`\`\`ts
export async function loadEverything(source: string, options: { retries: number; signal?: AbortSignal } = { retries: 3 }) {}
\`\`\`

## Maths

$$
\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi} \\qquad \\sum_{n=1}^{\\infty} \\frac{1}{n^2} = \\frac{\\pi^2}{6} \\qquad \\lim_{x \\to 0} \\frac{\\sin x}{x} = 1
$$

## Diagram

\`\`\`mermaid
flowchart LR
  A[Capture] --> B{Worth keeping?}
  B -->|Yes| C[File it]
  B -->|No| D[Let it go]
  C --> E[Link it] --> F[Find it later]
\`\`\`

https://example.com/a/very/long/address/with/no/breaks/in/it/at/all/that/has/to/wrap/somewhere?query=abcdefghijklmnopqrstuvwxyz
`;

/** Makes the library, once, on a computer. */
export async function seed(browser: Browser): Promise<Seed> {
  const context = await browser.newContext({ baseURL: `http://localhost:${process.env.LUMEN_E2E_PORT}`, viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  const page = await context.newPage();
  await openEncrypted(page);
  const tag = Math.random().toString(36).slice(2, 6);
  const folder = `Looks ${tag}`;
  const inner = `A subfolder with quite a long name ${tag}`;
  await newFolder(page, folder);
  await newFolder(page, inner, folder);
  const short = `Short one ${tag}`;
  const shortId = await createNote(page, short, 'A few words.');
  const title = `Everything there is to look at, under a title long enough to wrap ${tag}`;
  await createNote(page, title, everything(short));
  const noteId = currentNoteId(page);
  await page.getByRole('button', { name: 'No folder, change folder' }).click();
  await menuItem(page, inner).click();
  for (const t of [`looks-${tag}`, 'reference', `a-rather-long-tag-name-${tag}`]) {
    await page.getByRole('combobox', { name: 'Add tag' }).fill(t);
    await page.getByRole('combobox', { name: 'Add tag' }).press('Enter');
  }
  await page.locator('.note-header').getByRole('button', { name: 'Pin to top' }).click();
  await expectSaved(page);
  // Something in the trash, and the note's subfolder open in the sidebar.
  await createNote(page, `Thrown away ${tag}`, 'Gone');
  await page.locator('.note-header').getByRole('button', { name: 'More' }).click();
  await menuItem(page, 'Move to trash').click();
  await context.close();
  return { noteId, shortId, short, folder, title };
}

/** Opens the app there, unlocked. */
export async function open(page: Page, url = '/') {
  if ((await openApp(page, url)) === 'locked') await unlock(page, secrets()!.passphrase);
  await waitLoaded(page);
}

const isPhone = (page: Page) => page.viewportSize()!.width < 760;
const isNarrow = (page: Page) => page.viewportSize()!.width < 1100;
const home = (page: Page) => page.getByRole('region', { name: 'Home', exact: true });

/** The app already open, shown another address without loading it again (so it stays unlocked and quick). */
async function go(page: Page, url: string, ready?: Locator) {
  await page.evaluate((to) => {
    history.pushState({}, '', to);
    window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
  }, url);
  await settled(page, ready);
}

async function openDrawer(page: Page) {
  if (isPhone(page)) await tabBar(page).getByRole('button', { name: 'Library', exact: true }).click();
  else if (isNarrow(page)) await noteList(page).getByRole('button', { name: 'Open menu' }).click();
  await settled(page, isNarrow(page) ? page.locator('.drawer-open') : undefined);
}

export async function toNote(page: Page, id: string, title: string) {
  await go(page, `/note/${id}`);
  // That note's, not the last one's still showing.
  await expect(noteTitle(page)).toHaveValue(title);
  await settled(page, noteText(page));
}

const more = async (page: Page) => {
  await page.locator('.note-header').getByRole('button', { name: 'More', exact: true }).click();
  await settled(page, menu(page));
};
const escape = async (page: Page, times = 1) => {
  for (let i = 0; i < times; i++) {
    await page.keyboard.press('Escape');
    await settled(page);
  }
};

/** Goes to every screen in turn, calling `look` with each one's name. */
export async function everyScreen(page: Page, s: Seed, look: (screen: string) => Promise<void>) {
  const phone = isPhone(page);

  await go(page, '/', home(page));
  await look('Home');
  await page.locator('.home-scroll').evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await look('the end of Home');

  await go(page, '/notes', listRow(page, s.title));
  await look('the note list');
  await noteList(page).getByRole('searchbox').fill('everything');
  await settled(page, noteList(page).locator('.group-label', { hasText: /^\d+ results?$/ }));
  await look('search results');
  await noteList(page).getByRole('searchbox').fill('qqzzxx');
  await settled(page, noteList(page).getByText('Nothing matches “qqzzxx”'));
  await look('a search that finds nothing');
  await noteList(page).getByRole('searchbox').fill('');
  await settled(page, listRow(page, s.title));
  await noteList(page).getByRole('button', { name: 'View options' }).click();
  await settled(page, menu(page));
  await look('the view menu');
  await escape(page);
  await listRow(page, s.title).first().click({ button: 'right' });
  await settled(page, menu(page));
  await look('a note’s menu');
  await menuItem(page, 'Move to folder…').click();
  await settled(page, menuItem(page, 'No folder'));
  await look('where a note can go');
  await escape(page);
  await noteList(page).getByRole('button', { name: 'View options' }).click();
  await menuItem(page, /^Select notes/).click();
  await listRow(page, s.title).first().click();
  await settled(page, noteList(page).locator('.bulk-count', { hasText: 'selected' }));
  await look('choosing notes');
  await escape(page);

  await go(page, '/notes?view=trash', listRow(page, /^Thrown away/));
  await look('the trash');

  await openDrawer(page);
  await look('the library');
  await sidebar(page).locator('.nav-row').filter({ hasText: s.folder }).locator('.nav-item').click();
  await settled(page, noteList(page).getByRole('heading', { name: s.folder, exact: true }));
  await look('a folder');

  await go(page, '/tasks', page.getByRole('region', { name: 'Tasks', exact: true }).locator('.home-summary'));
  await look('Tasks');

  await toNote(page, s.noteId, s.title);
  await look('a note, editing');
  await page.locator('.note-pane .pane-scroll').first().evaluate((el) => el.scrollTo(0, 700));
  await settled(page);
  await look('further down it');
  await page.locator('.note-pane .pane-scroll').first().evaluate((el) => el.scrollTo(0, 0));
  await more(page);
  await look('the ⋯ menu');
  await menuItem(page, /^Find in note/).click();
  await page.locator('.cm-search').waitFor();
  await page.keyboard.type('the');
  await settled(page, page.locator('.note-pane .cm-searchMatch').first());
  await look('find and replace');
  await escape(page);
  await page.getByRole('button', { name: /, change folder$/ }).click();
  await settled(page, menuItem(page, 'No folder'));
  await look('the folder menu');
  await escape(page);

  if (phone) await page.getByRole('button', { name: 'Read', exact: true }).click();
  else await page.getByRole('radiogroup', { name: 'View' }).getByRole('radio', { name: 'Read' }).click();
  await settled(page, page.locator('.note-pane .kb-prose'));
  // Wide code, tables, formulas and diagrams become Tab stops a moment after the note is drawn (markScrollers in Preview.tsx).
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.note-pane .kb-prose :is(pre, .kb-table-wrap, .katex-display, .kb-mermaid-svg)')].every(
      (el) => el.scrollWidth <= el.clientWidth + 1 || el.hasAttribute('tabindex'),
    ),
  );
  await look('a note, reading');
  for (const y of [650, 1300, 5000]) {
    await page.locator('.note-pane .pane-scroll').last().evaluate((el, to) => el.scrollTo(0, to), y);
    await settled(page);
    await look(`reading, at ${y}`);
  }
  if (phone) await page.getByRole('button', { name: 'Edit', exact: true }).click();
  else await page.getByRole('radiogroup', { name: 'View' }).getByRole('radio', { name: 'Edit' }).click();

  await more(page);
  await menuItem(page, 'Version history').click();
  await settled(page, dialog(page, 'Version history'));
  await look('version history');
  await escape(page);

  await toNote(page, s.shortId, s.short);
  await noteText(page).click();
  await typeText(page, ' /');
  await settled(page, page.locator('.cm-tooltip-autocomplete'));
  await escape(page);

  await go(page, phone ? '/' : `/note/${s.shortId}`, phone ? home(page) : undefined);
  // The note's backlink (from the other one), looked up once its edit above has saved.
  if (!phone) await page.getByRole('button', { name: /^\d+ backlinks?:/ }).waitFor({ state: 'attached' });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('Control+k');
  const switcher = page.getByRole('dialog', { name: 'Search and commands' });
  await settled(page, switcher);
  await look('the switcher');
  await page.keyboard.insertText('everything');
  await settled(page, switcher.getByRole('option').filter({ hasText: s.title }));
  await look('the switcher, searching');
  await escape(page);

  await page.keyboard.press('Control+,');
  const sections = page.getByRole('navigation', { name: 'Settings sections' });
  await sections.waitFor();
  for (const name of ['Appearance', 'Data and backup', 'Security', 'Shortcuts']) {
    await sections.getByRole('button', { name }).click();
    if (name === 'Data and backup') {
      // What's stored, asked of the server as the section opens.
      await page.locator('.stat-value', { hasText: /\d/ }).first().waitFor();
    }
    await settled(page, sections.locator('[aria-current="page"]', { hasText: name }));
    await look(`Settings, ${name}`);
  }
  await escape(page);

  await openDrawer(page);
  await sidebar(page).getByRole('button', { name: 'New folder' }).click();
  await settled(page, dialog(page, 'New folder'));
  await look('a question');
  await escape(page, phone || isNarrow(page) ? 2 : 1);

  // A diagram opened for editing where it is (a double-click): its code, with the drawing below.
  await toNote(page, s.noteId, s.title);
  await page.locator('.note-pane .pane-scroll').first().evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await settled(page, page.locator('.note-pane .cm-lp-mermaid'));
  await page.locator('.note-pane .cm-lp-mermaid').dblclick();
  await settled(page, page.locator('.note-pane .cm-lp-mermaid.is-preview img'));
  await look('a diagram, editing');

  await go(page, '/note/nothing-here-at-all', page.getByText('This note isn’t here.'));
  await look('a note that isn’t there');
}
