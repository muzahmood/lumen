/**
 * A passkey that unlocks: added in Settings → Security, then used in place of the passphrase after
 * locking, then removed. Chrome's virtual authenticator (over the DevTools protocol) stands in for a
 * fingerprint reader with the PRF extension.
 */
import { dialog, openEncrypted, openSettings, toasts, unlock, waitLoaded } from './app';
import { expect, test } from './fixtures';

test('add a passkey, lock, unlock with it, and remove it', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'The virtual authenticator is a Chrome DevTools protocol feature.');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true },
  });
  const { passphrase } = await openEncrypted(page);

  await openSettings(page, 'Security');
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await page.getByRole('textbox', { name: 'Passphrase', exact: true }).fill(passphrase);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create passkey' }).click();
  await expect(toasts(page).getByText('Passkey added')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/^Passkey added [A-Z0-9]/)).toBeVisible();
  // The server holds the passkey's id, its salt and the wrapped key: nothing that opens it without the authenticator.
  const stored = await page.evaluate(async () => (await (await fetch(`/api/keyring?fresh=${Date.now()}`)).json()).keyring.data.passkeys);
  expect(stored).toEqual([{ id: expect.any(String), salt: expect.any(String), iv: expect.any(String), key: expect.any(String), created: expect.any(Number) }]);

  await page.getByRole('button', { name: 'Lock now' }).click();
  await page.getByRole('button', { name: 'Unlock with a passkey' }).click();
  await waitLoaded(page);

  await openSettings(page, 'Security');
  await page.getByRole('button', { name: 'Remove' }).click();
  await dialog(page, 'Remove this passkey?').getByRole('button', { name: 'Remove' }).click();
  await expect(toasts(page).getByText('Passkey removed')).toBeVisible();
  await page.getByRole('button', { name: 'Lock now' }).click();
  await expect(page.getByRole('heading', { name: 'Unlock your notes' })).toBeVisible();
  // Once the unlock screen has read the keyring.
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('button', { name: 'Unlock with a passkey' })).toHaveCount(0);
  await unlock(page, passphrase);
});
