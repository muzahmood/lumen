// @vitest-environment jsdom
/**
 * The encryption screens (src/components/Encryption.tsx): the unlock screen (passphrase, or the
 * recovery key and a new passphrase), a new library's set-up steps, and Settings → Security's
 * passphrase change and new recovery key.
 *
 * The vault is a stand-in (its own tests are e2ee-*.test.ts), failing with
 * the vault's own words, so these test the screens: rules checked before the vault is asked, a recovery
 * key shown once and only after it can't be skipped, nothing secret left in the page's markup or on
 * screen once it's done with, errors said out loud, and buttons held while work is under way.
 */
import {
  byName,
  choose,
  click,
  clipboard,
  fakeServer,
  mount,
  nameOf,
  queryByName,
  settle,
  text,
  typeInto,
  unmountAll,
  useServer,
  type FakeServer,
} from './ui-note-helpers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const vault = vi.hoisted(() => ({
  unlockWithPassphrase: vi.fn(),
  recoverWithKey: vi.fn(),
  prepareSetup: vi.fn(),
  changePassphrase: vi.fn(),
  prepareRecoveryKey: vi.fn(),
  lock: vi.fn(),
  takeLockNotice: vi.fn(),
}));
vi.mock('../../src/lib/vault', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/vault')>()),
  ...vault,
}));
const signout = vi.hoisted(() => ({ signOutOfDevice: vi.fn() }));
vi.mock('../../src/lib/signout', () => signout);
const downloads = vi.hoisted(() => [] as Array<{ blob: Blob; name: string }>);
vi.mock('../../src/lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/utils')>()),
  downloadBlob: (blob: Blob, name: string) => void downloads.push({ blob, name }),
}));

import { SetUpScreen, UnlockScreen } from '../../src/components/Encryption';
import { EncryptionSettings } from '../../src/components/EncryptionSettings';
import { useSettings } from '../../src/lib/settings';
import { useApp } from '../../src/lib/store';


const PASS = 'correct horse battery';
const NEXT = 'purple monkey dishwasher';
const RECOVERY = 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-2345-6789-ABCD-EFGH-JKLM-NPQR-STUV';
const NEW_RECOVERY = 'ZZZZ-YYYY-XXXX-WWWW-VVVV-UUUU-TTTT-SSSS-RRRR-QQQQ-PPPP-NNNN-MMMM';

const WRONG_PASS = 'That passphrase didn’t unlock your notes. Check it and try again, or use your recovery key.';
const NOT_A_KEY = 'That isn’t a recovery key. It’s 52 letters and digits in groups of four.';
const WRONG_CURRENT = 'Your current passphrase isn’t right.';
const WRONG_PASSPHRASE = 'That passphrase isn’t right.';
const TOO_SHORT = 'Use at least 16 characters. A few unrelated words work well.';
const NO_MATCH = 'The two passphrases don’t match.';

let server: FakeServer;

/** A promise the test settles when it chooses. */
function later<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  server = fakeServer();
  useServer(server);
  for (const fn of [...Object.values(vault), ...Object.values(signout)]) fn.mockReset();
  vault.takeLockNotice.mockReturnValue(null);
  clipboard.written.length = 0;
  clipboard.fail = false;
  downloads.length = 0;
  useApp.setState({ toasts: [], settingsOpen: true });
});

afterEach(async () => {
  await unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const toasts = () => useApp.getState().toasts.map((t) => t.message);
const field = (name: string) => byName<HTMLInputElement>(name, 'input, textarea');
const alertText = () => document.querySelector('[role="alert"]')?.textContent ?? null;

/** Nothing typed as a secret appears in any attribute or in the page's markup. */
function expectNotInMarkup(...secrets: string[]) {
  for (const s of secrets) {
    for (const el of document.querySelectorAll('input, textarea')) expect(el.getAttribute('value')).not.toBe(s);
    expect(document.body.innerHTML).not.toContain(s);
  }
}

/** Everything a person could read or that's typed into a field still on the page. */
function onScreen(): string {
  const values = Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')).map((el) => el.value);
  return `${document.body.textContent} ${values.join(' ')}`;
}

/* ------------------------------------------------------------ unlock --- */

describe('the unlock screen', () => {
  it('asks for the passphrase, with the field named and focused, and hidden as it is typed', async () => {
    await mount(<UnlockScreen />);
    expect(document.querySelector('h1')?.textContent).toBe('Unlock your notes');
    const input = field('Passphrase');
    expect(input.type).toBe('password');
    expect(input.autocomplete).toBe('current-password');
    expect(document.activeElement).toBe(input);
    expect(byName('Unlock', 'button[type="submit"]')).toBeTruthy();
  });

  it('does nothing when Unlock is pressed with nothing typed', async () => {
    await mount(<UnlockScreen />);
    await click(byName('Unlock'));
    await settle();
    expect(vault.unlockWithPassphrase).not.toHaveBeenCalled();
  });

  it('unlocks with what was typed, holding the button while it works', async () => {
    const run = later();
    vault.unlockWithPassphrase.mockReturnValue(run.promise);
    await mount(<UnlockScreen />);
    await typeInto(field('Passphrase'), PASS);
    await click(byName('Unlock'));
    expect(vault.unlockWithPassphrase).toHaveBeenCalledWith(PASS);
    const button = document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(button.disabled).toBe(true);
    expect(text(button)).toContain('Unlocking…');
    await click(button);
    expect(vault.unlockWithPassphrase).toHaveBeenCalledTimes(1);
    run.resolve();
    await settle();
  });

  // The 16-character rule is for choosing one: a passphrase chosen before it still unlocks.
  it('unlocks with a passphrase shorter than a new one may be', async () => {
    vault.unlockWithPassphrase.mockResolvedValue(undefined);
    await mount(<UnlockScreen />);
    await typeInto(field('Passphrase'), 'ten chars!');
    await click(byName('Unlock'));
    await settle();
    expect(vault.unlockWithPassphrase).toHaveBeenCalledWith('ten chars!');
    expect(alertText()).toBeNull();
  });

  it('says out loud when the passphrase is wrong, and lets it be tried again', async () => {
    vault.unlockWithPassphrase.mockRejectedValue(new Error(WRONG_PASS));
    await mount(<UnlockScreen />);
    await typeInto(field('Passphrase'), 'wrong words here');
    await click(byName('Unlock'));
    await settle();
    expect(alertText()).toBe(WRONG_PASS);
    expect(document.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
    vault.unlockWithPassphrase.mockResolvedValue(undefined);
    await typeInto(field('Passphrase'), PASS);
    await click(byName('Unlock'));
    expect(alertText()).toBeNull();
    expect(vault.unlockWithPassphrase).toHaveBeenLastCalledWith(PASS);
  });

  it('never puts the passphrase into the page’s markup', async () => {
    await mount(<UnlockScreen />);
    await typeInto(field('Passphrase'), PASS);
    expectNotInMarkup(PASS);
    await click(byName('Show'));
    expect(field('Passphrase').type).toBe('text');
    expect(byName('Hide').getAttribute('aria-pressed')).toBe('true');
    expectNotInMarkup(PASS);
  });

  it('says when some edits couldn’t be kept as the device locked', async () => {
    vault.takeLockNotice.mockReturnValue('This browser’s storage was full when Lumen locked, so some edits that hadn’t been saved yet couldn’t be kept.');
    await mount(<UnlockScreen />);
    const notice = document.querySelector('.unlock-notice')!;
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toContain('storage was full');
    expect(vault.takeLockNotice).toHaveBeenCalledTimes(1);
  });

  it('switches to the recovery key, asking for a new passphrase twice', async () => {
    await mount(<UnlockScreen />);
    await click(byName('Forgot your passphrase?'));
    expect(document.querySelector('h1')?.textContent).toBe('Use your recovery key');
    const key = field('Recovery key');
    expect(key.tagName).toBe('TEXTAREA');
    expect(field('New passphrase').type).toBe('password');
    expect(field('New passphrase again').type).toBe('password');
    expect(field('New passphrase').autocomplete).toBe('new-password');
    expect(byName('Unlock and save passphrase')).toBeTruthy();
  });

  it('checks the new passphrase before trying the recovery key', async () => {
    await mount(<UnlockScreen />);
    await click(byName('Forgot your passphrase?'));
    await typeInto(field('Recovery key'), RECOVERY);
    await typeInto(field('New passphrase'), 'short');
    await typeInto(field('New passphrase again'), 'short');
    await click(byName('Unlock and save passphrase'));
    expect(alertText()).toBe(TOO_SHORT);
    await typeInto(field('New passphrase'), NEXT);
    await typeInto(field('New passphrase again'), `${NEXT}!`);
    await click(byName('Unlock and save passphrase'));
    expect(alertText()).toBe(NO_MATCH);
    expect(vault.recoverWithKey).not.toHaveBeenCalled();
  });

  it('unlocks with the recovery key and the new passphrase, and says the new one works everywhere', async () => {
    vault.recoverWithKey.mockResolvedValue(undefined);
    await mount(<UnlockScreen />);
    await click(byName('Forgot your passphrase?'));
    await typeInto(field('Recovery key'), RECOVERY);
    await typeInto(field('New passphrase'), NEXT);
    await typeInto(field('New passphrase again'), NEXT);
    await click(byName('Unlock and save passphrase'));
    await settle();
    expect(vault.recoverWithKey).toHaveBeenCalledWith(RECOVERY, NEXT);
    expect(toasts()).toContain('Unlocked. Your new passphrase works on every device.');
  });

  it('says so when what was typed isn’t a recovery key', async () => {
    vault.recoverWithKey.mockRejectedValue(new Error(NOT_A_KEY));
    await mount(<UnlockScreen />);
    await click(byName('Forgot your passphrase?'));
    await typeInto(field('Recovery key'), 'not a key');
    await typeInto(field('New passphrase'), NEXT);
    await typeInto(field('New passphrase again'), NEXT);
    await click(byName('Unlock and save passphrase'));
    await settle();
    expect(alertText()).toBe(NOT_A_KEY);
    expect(toasts()).toEqual([]);
  });

  it('never puts the recovery key or the new passphrase into an attribute', async () => {
    await mount(<UnlockScreen />);
    await click(byName('Forgot your passphrase?'));
    await typeInto(field('Recovery key'), RECOVERY);
    await typeInto(field('New passphrase'), NEXT);
    await typeInto(field('New passphrase again'), NEXT);
    expect(field('Recovery key').getAttribute('value')).toBeNull();
    for (const el of document.querySelectorAll('[value]')) expect(el.getAttribute('value')).not.toMatch(new RegExp(`${NEXT}|${RECOVERY}`));
    expect(document.body.innerHTML).not.toContain(NEXT);
  });

  it('drops the lock notice and any error when switching to the recovery key', async () => {
    vault.takeLockNotice.mockReturnValue('Your encryption key was replaced on another device. Unlock with your passphrase to continue.');
    vault.unlockWithPassphrase.mockRejectedValue(new Error(WRONG_PASS));
    await mount(<UnlockScreen />);
    await typeInto(field('Passphrase'), 'wrong words here');
    await click(byName('Unlock'));
    await settle();
    await click(byName('Forgot your passphrase?'));
    expect(alertText()).toBeNull();
    expect(document.querySelector('.unlock-notice')).toBeNull();
  });

  it('forgets a passphrase typed before switching to the recovery key and back', async () => {
    await mount(<UnlockScreen />);
    await typeInto(field('Passphrase'), PASS);
    await click(byName('Forgot your passphrase?'));
    await typeInto(field('Recovery key'), RECOVERY);
    await click(byName('Use your passphrase instead'));
    expect(field('Passphrase').value).toBe('');
    await click(byName('Forgot your passphrase?'));
    expect(field('Recovery key').value).toBe('');
  });

  it('signs out of this device from the unlock screen', async () => {
    server.intercept = (req) =>
      req.path === '/api/me' ? new Response(JSON.stringify({ via: 'local' }), { headers: { 'content-type': 'application/json' } }) : undefined;
    await mount(<UnlockScreen />);
    await click(byName('Sign out of this device'));
    await settle();
    expect(signout.signOutOfDevice).toHaveBeenCalledWith(true);
  });

  it('still offers to sign out when the server can’t say who is signed in', async () => {
    server.offline = true;
    await mount(<UnlockScreen />);
    await click(byName('Sign out of this device'));
    await settle();
    expect(signout.signOutOfDevice).toHaveBeenCalledWith(false);
  });

  it('is the page’s main landmark', async () => {
    const { container } = await mount(<UnlockScreen />);
    expect(container.firstElementChild?.tagName).toBe('MAIN');
  });
});


const prepared = (recoveryKey = RECOVERY) => ({ recoveryKey, commit: vi.fn().mockResolvedValue(undefined) });

/* ------------------------------------------------------------ set-up --- */

describe('setting up a new library', () => {
  const stepOne = () => mount(<SetUpScreen />);

  it('is the page’s main landmark, asking for a passphrase twice', async () => {
    const { container } = await stepOne();
    expect(container.firstElementChild?.tagName).toBe('MAIN');
    expect(text()).toContain('Step 1 of 2: Choose a passphrase');
    expect(field('Passphrase').autocomplete).toBe('new-password');
    expect(field('Passphrase again').type).toBe('password');
  });

  it('refuses a passphrase under 16 characters before anything is prepared', async () => {
    await stepOne();
    await typeInto(field('Passphrase'), 'fifteen letters');
    await typeInto(field('Passphrase again'), 'fifteen letters');
    await click(byName('Continue'));
    await settle();
    expect(alertText()).toBe(TOO_SHORT);
    expect(vault.prepareSetup).not.toHaveBeenCalled();
  });

  it('takes any passphrase of 16 characters or more, a few words with spaces counting', async () => {
    vault.prepareSetup.mockResolvedValue(prepared());
    await stepOne();
    await typeInto(field('Passphrase'), 'four short words');
    await typeInto(field('Passphrase again'), 'four short words');
    await click(byName('Continue'));
    await settle();
    expect(vault.prepareSetup).toHaveBeenCalledWith('four short words');
  });

  it('suggests a strong passphrase: shown to save, filled into both fields, and used', async () => {
    vault.prepareSetup.mockResolvedValue(prepared());
    await stepOne();
    await click(byName(/Suggest a strong passphrase/));
    await settle();
    const shown = byName('Suggested passphrase', 'code').textContent!;
    expect(shown).toMatch(/^[a-z0-9]{5}(-[a-z0-9]{5}){3}$/);
    expect(field('Passphrase').value).toBe(shown);
    expect(field('Passphrase again').value).toBe(shown);
    expect(text()).toContain('Save it in your password manager, or write it down');
    // Never in an attribute, where a stray style rule could read it.
    for (const el of document.querySelectorAll('input')) expect(el.getAttribute('value')).not.toBe(shown);
    // Another, then that one is used.
    await click(byName(/Another/));
    await settle();
    const next = byName('Suggested passphrase', 'code').textContent!;
    expect(next).not.toBe(shown);
    await click(byName('Continue'));
    await settle();
    expect(vault.prepareSetup).toHaveBeenCalledWith(next);
  });

  it('stops showing a suggestion once the passphrase is changed by hand', async () => {
    await stepOne();
    await click(byName(/Suggest a strong passphrase/));
    await settle();
    await typeInto(field('Passphrase'), 'my own words instead of yours');
    await settle();
    expect(document.querySelector('[aria-label="Suggested passphrase"]')).toBeNull();
    expect(byName(/Suggest a strong passphrase/)).toBeTruthy();
  });

  it('refuses two passphrases that don’t match', async () => {
    await stepOne();
    await typeInto(field('Passphrase'), PASS);
    await typeInto(field('Passphrase again'), `${PASS} `);
    await click(byName('Continue'));
    await settle();
    expect(alertText()).toBe(NO_MATCH);
    expect(vault.prepareSetup).not.toHaveBeenCalled();
  });

  it('holds its button while getting ready', async () => {
    const ready = later<ReturnType<typeof prepared>>();
    vault.prepareSetup.mockReturnValue(ready.promise);
    await stepOne();
    await typeInto(field('Passphrase'), PASS);
    await typeInto(field('Passphrase again'), PASS);
    await click(byName('Continue'));
    await settle();
    expect(byName(/Getting ready…/)).toHaveProperty('disabled', true);
    ready.resolve(prepared());
    await settle();
  });

  it('shows the recovery key once, and only finishes after it’s marked saved', async () => {
    useSettings.setState({ remoteImages: 'load' });
    const setup = prepared();
    vault.prepareSetup.mockResolvedValue(setup);
    await stepOne();
    await typeInto(field('Passphrase'), PASS);
    await typeInto(field('Passphrase again'), PASS);
    await click(byName('Continue'));
    await settle();
    expect(vault.prepareSetup).toHaveBeenCalledWith(PASS);
    expect(text()).toContain('Step 2 of 2: Save your recovery key');
    expect(byName('Recovery key', 'code').textContent).toBe(RECOVERY);
    // The passphrase fields are gone, and the passphrase with them.
    expect(onScreen()).not.toContain(PASS);
    const finish = byName(/Finish set-up/);
    expect(finish).toHaveProperty('disabled', true);
    await click(finish);
    expect(setup.commit).not.toHaveBeenCalled();

    const saved = byName<HTMLInputElement>('I’ve saved my recovery key somewhere safe', 'input');
    expect(saved.type).toBe('checkbox');
    await click(saved);
    expect(finish).toHaveProperty('disabled', false);
    await click(finish);
    await settle();
    expect(setup.commit).toHaveBeenCalledTimes(1);
    // Images from other websites would tell them when a note is opened: they wait for a click.
    expect(useSettings.getState().remoteImages).toBe('ask');
    expect(toasts()).toContain('Your notes are end-to-end encrypted.');
  });

  it('goes back to the passphrase, dropping the prepared key', async () => {
    const setup = prepared();
    vault.prepareSetup.mockResolvedValue(setup);
    await stepOne();
    await typeInto(field('Passphrase'), PASS);
    await typeInto(field('Passphrase again'), PASS);
    await click(byName('Continue'));
    await settle();
    await click(byName('I’ve saved my recovery key somewhere safe', 'input'));
    await click(byName('Back'));
    expect(onScreen()).not.toContain(RECOVERY);
    expect(setup.commit).not.toHaveBeenCalled();
    expect(text()).toContain('Step 1 of 2: Choose a passphrase');
  });

  it('stays on the recovery key when finishing fails, saying why', async () => {
    const setup = prepared();
    setup.commit.mockRejectedValue(new Error('Encryption was set up from another device. Reload to unlock with that passphrase.'));
    vault.prepareSetup.mockResolvedValue(setup);
    await stepOne();
    await typeInto(field('Passphrase'), PASS);
    await typeInto(field('Passphrase again'), PASS);
    await click(byName('Continue'));
    await settle();
    await click(byName('I’ve saved my recovery key somewhere safe', 'input'));
    await click(byName(/Finish set-up/));
    await settle();
    expect(alertText()).toContain('set up from another device');
    expect(byName('Recovery key', 'code').textContent).toBe(RECOVERY);
    expect(toasts()).toEqual([]);
  });

  it('copies and downloads the recovery key', async () => {
    vault.prepareSetup.mockResolvedValue(prepared());
    await stepOne();
    await typeInto(field('Passphrase'), PASS);
    await typeInto(field('Passphrase again'), PASS);
    await click(byName('Continue'));
    await settle();
    await click(byName(/Copy/));
    await settle();
    expect(clipboard.written).toEqual([RECOVERY]);
    expect(toasts()).toContain('Recovery key copied');
    clipboard.fail = true;
    await click(byName(/Copy/));
    await settle();
    expect(toasts()).toContain('Couldn’t copy. Select the key and copy it yourself.');
    await click(byName(/Download/));
    expect(downloads[0].name).toBe('lumen-recovery-key.txt');
    expect(await downloads[0].blob.text()).toContain(RECOVERY);
  });

  it('never puts the passphrase into the page’s markup', async () => {
    await stepOne();
    await typeInto(field('Passphrase'), PASS);
    await typeInto(field('Passphrase again'), PASS);
    expectNotInMarkup(PASS);
  });

});

const showSettings = () => mount(<EncryptionSettings />);

describe('managing encryption', () => {
  it('says encryption is on and locks the device on request', async () => {
    await showSettings();
    expect(text()).toContain('End-to-end encryption is on');
    await click(byName(/Lock now/));
    expect(vault.lock).toHaveBeenCalledTimes(1);
  });

  it('sets when the device locks itself', async () => {
    await showSettings();
    const select = byName<HTMLSelectElement>('Lock automatically', 'select');
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['Never', 'After 15 minutes', 'After 1 hour', 'After 4 hours', 'After 1 day', 'After 1 week']);
    await choose(select, '240');
    expect(useSettings.getState().autoLockMinutes).toBe(240);
  });

  describe('changing the passphrase', () => {
    it('checks the new passphrase before trying the current one', async () => {
      await showSettings();
      await click(byName(/^Change$/));
      expect(document.activeElement).toBe(field('Current passphrase'));
      await typeInto(field('Current passphrase'), PASS);
      await typeInto(field('New passphrase'), 'short');
      await typeInto(field('New passphrase again'), 'short');
      await click(byName('Change passphrase'));
      expect(alertText()).toBe(TOO_SHORT);
      await typeInto(field('New passphrase'), NEXT);
      await typeInto(field('New passphrase again'), 'something else entirely');
      await click(byName('Change passphrase'));
      expect(alertText()).toBe(NO_MATCH);
      expect(vault.changePassphrase).not.toHaveBeenCalled();
    });

    it('says when the current passphrase is wrong', async () => {
      vault.changePassphrase.mockRejectedValue(new Error(WRONG_CURRENT));
      await showSettings();
      await click(byName(/^Change$/));
      await typeInto(field('Current passphrase'), 'not it at all');
      await typeInto(field('New passphrase'), NEXT);
      await typeInto(field('New passphrase again'), NEXT);
      await click(byName('Change passphrase'));
      await settle();
      expect(alertText()).toBe(WRONG_CURRENT);
      expect(byName('Change passphrase')).toHaveProperty('disabled', false);
    });

    it('changes it, then clears the form and says so', async () => {
      const run = later();
      vault.changePassphrase.mockReturnValue(run.promise);
      await showSettings();
      await click(byName(/^Change$/));
      await typeInto(field('Current passphrase'), PASS);
      await typeInto(field('New passphrase'), NEXT);
      await typeInto(field('New passphrase again'), NEXT);
      await click(byName('Change passphrase'));
      expect(vault.changePassphrase).toHaveBeenCalledWith(PASS, NEXT);
      expect(byName('Change passphrase')).toHaveProperty('disabled', true);
      expect(byName('Cancel')).toHaveProperty('disabled', true);
      expectNotInMarkup(PASS, NEXT);
      run.resolve();
      await settle();
      expect(toasts()).toContain('Passphrase changed. Use it next time you unlock, on any device.');
      expect(queryByName('Current passphrase', 'input')).toBeNull();
      expect(onScreen()).not.toContain(NEXT);
      expect(onScreen()).not.toContain(PASS);
    });

    it('drops what was typed on Cancel', async () => {
      await showSettings();
      await click(byName(/^Change$/));
      await typeInto(field('Current passphrase'), PASS);
      await click(byName('Cancel'));
      expect(onScreen()).not.toContain(PASS);
      await click(byName(/^Change$/));
      expect(field('Current passphrase').value).toBe('');
    });
  });

  describe('a new recovery key', () => {
    it('needs the passphrase, and says when it is wrong', async () => {
      vault.prepareRecoveryKey.mockRejectedValue(new Error(WRONG_PASSPHRASE));
      await showSettings();
      await click(byName(/New key/));
      await click(byName('Make new key'));
      expect(vault.prepareRecoveryKey).not.toHaveBeenCalled();
      await typeInto(field('Passphrase'), 'wrong one here');
      await click(byName('Make new key'));
      await settle();
      expect(alertText()).toBe(WRONG_PASSPHRASE);
    });

    it('shows the new key once, and replaces the current one only once it’s marked saved', async () => {
      const rotation = prepared(NEW_RECOVERY);
      vault.prepareRecoveryKey.mockResolvedValue(rotation);
      await showSettings();
      await click(byName(/New key/));
      await typeInto(field('Passphrase'), PASS);
      await click(byName('Make new key'));
      await settle();
      expect(vault.prepareRecoveryKey).toHaveBeenCalledWith(PASS);
      expect(byName('Recovery key', 'code').textContent).toBe(NEW_RECOVERY);
      expect(onScreen()).not.toContain(PASS);
      const use = byName('Use new key');
      expect(use).toHaveProperty('disabled', true);
      await click(use);
      expect(rotation.commit).not.toHaveBeenCalled();
      await click(byName('I’ve saved my new recovery key somewhere safe', 'input'));
      await click(use);
      await settle();
      expect(rotation.commit).toHaveBeenCalledTimes(1);
      expect(toasts()).toContain('New recovery key saved. Your old one no longer works.');
      expect(onScreen()).not.toContain(NEW_RECOVERY);
      expect(byName(/New key/)).toBeTruthy();
    });

    it('keeps the current one on Cancel, or when Settings closes before it’s marked saved', async () => {
      const rotation = prepared(NEW_RECOVERY);
      vault.prepareRecoveryKey.mockResolvedValue(rotation);
      await showSettings();
      await click(byName(/New key/));
      await typeInto(field('Passphrase'), PASS);
      await click(byName('Make new key'));
      await settle();
      await click(byName('I’ve saved my new recovery key somewhere safe', 'input'));
      await click(byName('Cancel'));
      expect(onScreen()).not.toContain(NEW_RECOVERY);
      await click(byName(/New key/));
      await typeInto(field('Passphrase'), PASS);
      await click(byName('Make new key'));
      await settle();
      expect(byName('Recovery key', 'code').textContent).toBe(NEW_RECOVERY);
      // Escape, Back, a click beside the dialog, another section of Settings: this goes from the page.
      await unmountAll();
      expect(rotation.commit).not.toHaveBeenCalled();
    });

    it('stays on the new key, saying why, when it can’t be saved', async () => {
      const rotation = prepared(NEW_RECOVERY);
      rotation.commit.mockRejectedValue(new Error('Your encryption settings were changed on another device meanwhile, so this recovery key wasn’t saved.'));
      vault.prepareRecoveryKey.mockResolvedValue(rotation);
      await showSettings();
      await click(byName(/New key/));
      await typeInto(field('Passphrase'), PASS);
      await click(byName('Make new key'));
      await settle();
      await click(byName('I’ve saved my new recovery key somewhere safe', 'input'));
      await click(byName('Use new key'));
      await settle();
      expect(alertText()).toContain('this recovery key wasn’t saved');
      expect(toasts()).toEqual([]);
    });
  });

  it('shows one task at a time, starting the next one empty', async () => {
    await showSettings();
    await click(byName(/^Change$/));
    await typeInto(field('Current passphrase'), PASS);
    await click(byName(/New key/));
    expect(queryByName('Current passphrase', 'input')).toBeNull();
    expect(field('Passphrase').value).toBe('');
    expect(onScreen()).not.toContain(PASS);
  });

  it('names every field and button', async () => {
    await showSettings();
    for (const open of [/^Change$/, /New key/]) {
      await click(byName(open));
      for (const el of document.querySelectorAll<HTMLElement>('input:not([hidden]), select, button')) expect(nameOf(el)).not.toBe('');
      await click(byName('Cancel'));
    }
  });
});

