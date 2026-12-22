/** Settings → Security: kept apart from the unlock and set-up screens, so it loads with Settings, not at start. */
import { useEffect, useRef, useState } from 'react';
import { Fingerprint, KeyRound, Lock, LockKeyhole } from 'lucide-react';
import { errorMessage } from '../lib/api';
import { useSettings } from '../lib/settings';
import { confirmDialog, toast } from '../lib/store';
import { dateFormat } from '../lib/utils';
import type { Passkey } from '../lib/types';
import {
  changePassphrase,
  currentKeyring,
  lock,
  MAX_PASSKEYS,
  preparePasskey,
  prepareRecoveryKey,
  removePasskey,
  type PreparedSetup,
} from '../lib/vault';
import { Row, Spinner } from './ui';
import { NewPassphrase, passphraseProblem, RecoveryKeyBox, SecretInput, Step, UsernameHint } from './Encryption';

const AUTO_LOCK = [
  [0, 'Never'],
  [15, 'After 15 minutes'],
  [60, 'After 1 hour'],
  [240, 'After 4 hours'],
  [1440, 'After 1 day'],
  [10080, 'After 1 week'],
] as const;

type Flow =
  | { kind: 'idle' }
  | { kind: 'change' }
  | { kind: 'rotate' }
  | { kind: 'rotate-confirm'; prepared: PreparedSetup };

/** Settings → Security: the passphrase, recovery key and locking. */
export function EncryptionSettings() {
  const autoLock = useSettings((s) => s.autoLockMinutes);
  const update = useSettings((s) => s.update);
  const [flow, setFlow] = useState<Flow>({ kind: 'idle' });
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [c, setC] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);

  const go = (next: Flow) => {
    setFlow(next);
    setA('');
    setB('');
    setC('');
    setSaved(false);
    setError(null);
  };

  const attempt = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    formRef.current?.querySelector<HTMLInputElement>('input:not([hidden])')?.focus();
  }, [flow.kind]);

  const errorLine = error && (
    <p className="form-error" role="alert">
      {error}
    </p>
  );
  const busyLine = busy && (
    <p className="encrypt-busy" role="status">
      <Spinner size={14} label={busy} /> {busy}
    </p>
  );

  return (
    <>
      <div className="callout-card is-ok">
        <LockKeyhole size={20} />
        <div>
          <strong>End-to-end encryption is on</strong>
          <p>
            Note text, titles, tags, folder names, version history, images, files and drawings are encrypted on your devices before
            they’re saved; the server only ever stores ciphertext. Search runs on this device.
          </p>
        </div>
      </div>
      <Row label="Lock this device" hint="Removes the key from this browser. Your passphrase opens Lumen here again.">
        <button type="button" className="btn btn-sm" onClick={() => void lock()}>
          <Lock size={14} /> Lock now
        </button>
      </Row>
      <Row label="Lock automatically" hint="After this long without using Lumen on this device.">
        <select
          className="input input-sm select-input"
          value={autoLock}
          aria-label="Lock automatically"
          onChange={(e) => update({ autoLockMinutes: Number(e.target.value) })}
        >
          {AUTO_LOCK.map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
      </Row>

      {flow.kind === 'change' ? (
        <form
          ref={formRef}
          className="encrypt-flow"
          onSubmit={(e) => {
            e.preventDefault();
            void (async () => {
              const problem = passphraseProblem(b, c);
              if (problem) return setError(problem);
              setError(null);
              await attempt('Changing your passphrase…', async () => {
                await changePassphrase(a, b);
                go({ kind: 'idle' });
                toast('Passphrase changed. Use it next time you unlock, on any device.', { kind: 'success', timeout: 6000 });
              });
            })();
          }}
        >
          <Step title="Change passphrase">
            <UsernameHint />
            <SecretInput value={a} onChange={setA} label="Current passphrase" autoComplete="current-password" />
            <NewPassphrase value={b} onChange={setB} again={c} onAgain={setC} labels={['New passphrase', 'New passphrase again']} />
          </Step>
          {errorLine}
          {busyLine}
          <div className="encrypt-actions">
            <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => go({ kind: 'idle' })}>
              Cancel
            </button>
            <button type="submit" className="btn btn-sm btn-primary" disabled={!!busy}>
              Change passphrase
            </button>
          </div>
        </form>
      ) : (
        <Row label="Passphrase" hint="Devices already unlocked stay unlocked when it changes.">
          <button type="button" className="btn btn-sm" onClick={() => go({ kind: 'change' })}>
            <KeyRound size={14} /> Change
          </button>
        </Row>
      )}

      {flow.kind === 'rotate' ? (
        <form
          ref={formRef}
          className="encrypt-flow"
          onSubmit={(e) => {
            e.preventDefault();
            if (!a) return;
            void attempt('Making a new recovery key…', async () => {
              // Nothing changes yet: the new key is shown first, and replaces the current one only once
              // it's marked saved.
              go({ kind: 'rotate-confirm', prepared: await prepareRecoveryKey(a) });
            });
          }}
        >
          <Step title="New recovery key">
            <p className="setting-hint">
              Lumen stops accepting your current recovery key once you’ve saved the new one. It still opens copies of your
              encryption settings from before then: on a device that hasn’t been online since, and in Cloudflare’s
              database backups for up to 30 days.
            </p>
            <UsernameHint />
            <SecretInput value={a} onChange={setA} label="Passphrase" autoComplete="current-password" />
          </Step>
          {errorLine}
          {busyLine}
          <div className="encrypt-actions">
            <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => go({ kind: 'idle' })}>
              Cancel
            </button>
            <button type="submit" className="btn btn-sm btn-primary" disabled={!!busy}>
              Make new key
            </button>
          </div>
        </form>
      ) : flow.kind === 'rotate-confirm' ? (
        <div className="encrypt-flow">
          <Step title="Your new recovery key">
            <p className="setting-hint">
              Save it somewhere safe, away from this device. It’s shown only now, and replaces your current one once you’ve said
              it’s saved. Until then, your current one keeps working.
            </p>
            <RecoveryKeyBox value={flow.prepared.recoveryKey} />
            <label className="check-row">
              <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
              <span>I’ve saved my new recovery key somewhere safe</span>
            </label>
          </Step>
          {errorLine}
          {busyLine}
          <div className="encrypt-actions">
            <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => go({ kind: 'idle' })}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={!saved || !!busy}
              onClick={() =>
                void attempt('Saving your new recovery key…', async () => {
                  await flow.prepared.commit();
                  go({ kind: 'idle' });
                  toast('New recovery key saved. Your old one no longer works.', { kind: 'success', timeout: 6000 });
                })
              }
            >
              Use new key
            </button>
          </div>
        </div>
      ) : (
        <Row
          label="Recovery key"
          hint="Make a new one if yours may have been seen. Lumen then stops accepting the old one, though it still opens older copies of your encryption settings."
        >
          <button type="button" className="btn btn-sm" onClick={() => go({ kind: 'rotate' })}>
            <KeyRound size={14} /> New key
          </button>
        </Row>
      )}
      {typeof PublicKeyCredential !== 'undefined' && <PasskeySettings />}
    </>
  );
}

/** Passkeys that unlock in place of the passphrase: listed by when they were added, each removable. */
function PasskeySettings() {
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  // After the passphrase: the step that makes the passkey, run from the next click.
  const [step, setStep] = useState<'idle' | 'passphrase' | { create: () => Promise<Passkey[]> }>('idle');
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void currentKeyring().then((k) => setPasskeys(k?.data.passkeys ?? []), () => undefined);
  }, []);

  const go = (next: typeof step) => {
    setStep(next);
    setPassphrase('');
    setError(null);
  };

  const attempt = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (p: Passkey) => {
    const ok = await confirmDialog({
      title: 'Remove this passkey?',
      message: 'It stops unlocking Lumen. To delete it for good, remove it in your password manager too.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    try {
      setPasskeys(await removePasskey(p.id));
      toast('Passkey removed', { kind: 'success' });
    } catch (err) {
      toast(errorMessage(err), { kind: 'error' });
    }
  };

  const lines = (
    <>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {busy && (
        <p className="encrypt-busy" role="status">
          <Spinner size={14} label={busy} /> {busy}
        </p>
      )}
    </>
  );
  const cancel = (
    <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => go('idle')}>
      Cancel
    </button>
  );

  return (
    <>
      {passkeys.map((p) => (
        <Row key={p.id} label={`Passkey added ${dateFormat({ dateStyle: 'medium', timeStyle: 'short' }).format(p.created)}`} hint="Unlocks Lumen in place of your passphrase.">
          <button type="button" className="btn btn-sm" onClick={() => void remove(p)}>
            Remove
          </button>
        </Row>
      ))}
      {step === 'passphrase' ? (
        <form
          className="encrypt-flow"
          onSubmit={(e) => {
            e.preventDefault();
            if (passphrase) void attempt('Checking your passphrase…', async () => go({ create: await preparePasskey(passphrase) }));
          }}
        >
          <Step title="Add a passkey">
            <UsernameHint />
            <SecretInput value={passphrase} onChange={setPassphrase} label="Passphrase" autoComplete="current-password" autoFocus />
          </Step>
          {lines}
          <div className="encrypt-actions">
            {cancel}
            <button type="submit" className="btn btn-sm btn-primary" disabled={!!busy}>
              Continue
            </button>
          </div>
        </form>
      ) : typeof step === 'object' ? (
        <div className="encrypt-flow">
          <Step title="Add a passkey">
            <p className="setting-hint">
              Your browser asks where to keep it. In Google Password Manager or iCloud Keychain, it unlocks your other devices too.
            </p>
          </Step>
          {lines}
          <div className="encrypt-actions">
            {cancel}
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={!!busy}
              autoFocus
              onClick={() =>
                void attempt('Adding the passkey…', async () => {
                  setPasskeys(await step.create());
                  go('idle');
                  toast('Passkey added. Use it next time Lumen is locked.', { kind: 'success' });
                })
              }
            >
              <Fingerprint size={14} /> Create passkey
            </button>
          </div>
        </div>
      ) : (
        <Row label="Passkeys" hint="Unlock with your fingerprint, face or screen lock in place of your passphrase, which keeps working.">
          <button type="button" className="btn btn-sm" disabled={passkeys.length >= MAX_PASSKEYS} onClick={() => go('passphrase')}>
            <Fingerprint size={14} /> Add a passkey
          </button>
        </Row>
      )}
    </>
  );
}
