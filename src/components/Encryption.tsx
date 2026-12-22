import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Copy, Download, Eye, EyeOff, Fingerprint, Lock, LockKeyhole, Shuffle } from 'lucide-react';
import { api, errorMessage } from '../lib/api';
import { useSettings } from '../lib/settings';
import { signOutOfDevice } from '../lib/signout';
import { toast } from '../lib/store';
import { downloadBlob } from '../lib/utils';
import type { KeyringData } from '../lib/types';
import {
  currentKeyring,
  prepareSetup,
  recoverWithKey,
  takeLockNotice,
  unlockWithPasskey,
  unlockWithPassphrase,
  type PreparedSetup,
} from '../lib/vault';
import { BrandMark } from './Sidebar';
import { Spinner } from './ui';

// Anyone with a copy of the encryption settings can try passphrases offline, as fast as their hardware allows.
const MIN_PASSPHRASE = 16;

export function SecretInput({
  value,
  onChange,
  label,
  autoComplete,
  autoFocus,
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
  autoComplete: string;
  autoFocus?: boolean;
}) {
  const [shown, setShown] = useState(false);
  // Uncontrolled on purpose. React copies a controlled input's value into its `value` attribute,
  // where CSS attribute selectors can read it, so any stray style rule (say, from a note's diagram)
  // could leak the passphrase character by character. The property, set here, never reaches the DOM.
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current && ref.current.value !== value) ref.current.value = value;
  }, [value]);
  return (
    <span className="secret-input">
      <input
        ref={ref}
        className="input"
        type={shown ? 'text' : 'password'}
        onChange={(e) => onChange(e.target.value)}
        aria-label={label}
        placeholder={label}
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
      />
      <button
        type="button"
        className="secret-toggle"
        aria-label={shown ? 'Hide' : 'Show'}
        aria-pressed={shown}
        onClick={() => setShown(!shown)}
      >
        {shown ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </span>
  );
}

/** Problems with a new passphrase, in words for the person; null when it's fine. */
export function passphraseProblem(next: string, confirm: string): string | null {
  if (next.length < MIN_PASSPHRASE) return `Use at least ${MIN_PASSPHRASE} characters. A few unrelated words work well.`;
  if (next !== confirm) return 'The two passphrases don’t match.';
  return null;
}

const SUGGEST_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** Four groups of five random letters and digits ("k7qmx-2pd9w-rahb4-t3nzv"): about 103 bits. */
function suggestPassphrase(): string {
  const picked: string[] = [];
  const byte = new Uint8Array(1);
  while (picked.length < 20) {
    crypto.getRandomValues(byte);
    // Below 252 (7 × 36) only, so every character is equally likely.
    if (byte[0] < 252) picked.push(SUGGEST_CHARS[byte[0] % 36]);
  }
  return picked.join('').replace(/(.{5})(?=.)/g, '$1-');
}

/** A new passphrase: typed twice, and a strong one to suggest (shown once so it can be saved, and filled in). */
export function NewPassphrase({
  value,
  onChange,
  again,
  onAgain,
  labels = ['Passphrase', 'Passphrase again'],
  autoFocus,
}: {
  value: string;
  onChange: (v: string) => void;
  again: string;
  onAgain: (v: string) => void;
  labels?: [string, string];
  autoFocus?: boolean;
}) {
  const [suggested, setSuggested] = useState<string | null>(null);
  const suggest = () => {
    const words = suggestPassphrase();
    setSuggested(words);
    onChange(words);
    onAgain(words);
  };
  return (
    <>
      <SecretInput value={value} onChange={onChange} label={labels[0]} autoComplete="new-password" autoFocus={autoFocus} />
      <SecretInput value={again} onChange={onAgain} label={labels[1]} autoComplete="new-password" />
      {suggested && value === suggested ? (
        <div className="suggested-passphrase">
          <p className="setting-hint">Your new passphrase. Save it in your password manager, or write it down: nobody can reset it for you.</p>
          <code className="recovery-key" aria-label="Suggested passphrase">
            {suggested}
          </code>
          <div className="recovery-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                void navigator.clipboard
                  .writeText(suggested)
                  .then(() => toast('Passphrase copied', { kind: 'success' }))
                  .catch(() => toast('Couldn’t copy. Select the passphrase and copy it yourself.', { kind: 'error' }))
              }
            >
              <Copy size={14} /> Copy
            </button>
            <button type="button" className="btn btn-sm" onClick={suggest}>
              <Shuffle size={14} /> Another
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="btn btn-sm btn-ghost suggest-passphrase" onClick={suggest}>
          <Shuffle size={14} /> Suggest a strong passphrase
        </button>
      )}
    </>
  );
}

/** For password managers, which file a passphrase under a username. */
export const UsernameHint = () => (
  <input type="text" name="username" autoComplete="username" value="Lumen encryption" readOnly hidden aria-hidden="true" />
);

/* ------------------------------------------------------------ unlock --- */

export function UnlockScreen() {
  const [mode, setMode] = useState<'passphrase' | 'recovery'>('passphrase');
  const [passphrase, setPassphrase] = useState('');
  const [recovery, setRecovery] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Edits that couldn't be kept as it locked: say so.
  const [notice] = useState(takeLockNotice);
  // Read ahead of the click: Safari allows a passkey only straight from one.
  const [passkeyRing, setPasskeyRing] = useState<KeyringData | null>(null);
  useEffect(() => {
    if (typeof PublicKeyCredential === 'undefined') return;
    void currentKeyring().then((k) => setPasskeyRing(k?.data.passkeys?.length ? k.data : null), () => undefined);
  }, []);

  const unlockPasskey = async (data: KeyringData) => {
    setBusy(true);
    setError(null);
    try {
      await unlockWithPasskey(data);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    if (mode === 'passphrase') {
      if (!passphrase) return;
    } else {
      const problem = passphraseProblem(next, confirm);
      if (problem) return setError(problem);
    }
    setBusy(true);
    try {
      if (mode === 'passphrase') await unlockWithPassphrase(passphrase);
      else {
        await recoverWithKey(recovery, next);
        toast('Unlocked. Your new passphrase works on every device.', { kind: 'success', timeout: 6000 });
      }
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const signOut = async () => {
    const me = await api.me().catch(() => null);
    await signOutOfDevice(me?.via === 'local');
  };

  return (
    // The whole page while locked: its main landmark.
    <main className="splash unlock">
      <BrandMark size={44} />
      <h1>{mode === 'passphrase' ? 'Unlock your notes' : 'Use your recovery key'}</h1>
      <p>
        {mode === 'passphrase'
          ? 'Your notes are end-to-end encrypted. Enter your passphrase to open them on this device.'
          : 'Enter the recovery key you saved when you turned on encryption, then choose a new passphrase.'}
      </p>
      {notice && mode === 'passphrase' && (
        <p className="unlock-notice" role="status">
          {notice}
        </p>
      )}
      <form className="unlock-form" onSubmit={(e) => void submit(e)}>
        <UsernameHint />
        {mode === 'passphrase' ? (
          <SecretInput value={passphrase} onChange={setPassphrase} label="Passphrase" autoComplete="current-password" autoFocus />
        ) : (
          <>
            <textarea
              className="input recovery-input"
              value={recovery}
              onChange={(e) => setRecovery(e.target.value)}
              aria-label="Recovery key"
              placeholder="XXXX-XXXX-XXXX-…"
              rows={3}
              autoFocus
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
            />
            <NewPassphrase value={next} onChange={setNext} again={confirm} onAgain={setConfirm} labels={['New passphrase', 'New passphrase again']} />
          </>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? <Spinner label="Unlocking" size={15} /> : <LockKeyhole size={15} />}
          {busy ? 'Unlocking…' : mode === 'passphrase' ? 'Unlock' : 'Unlock and save passphrase'}
        </button>
        {passkeyRing && mode === 'passphrase' && (
          <button type="button" className="btn" disabled={busy} onClick={() => void unlockPasskey(passkeyRing)}>
            <Fingerprint size={15} /> Unlock with a passkey
          </button>
        )}
      </form>
      <div className="unlock-links">
        <button
          type="button"
          className="link-btn"
          onClick={() => {
            setMode(mode === 'passphrase' ? 'recovery' : 'passphrase');
            setError(null);
            // Nothing typed on one screen is kept for the other: secrets go once they're not needed.
            setPassphrase('');
            setRecovery('');
            setNext('');
            setConfirm('');
          }}
        >
          {mode === 'passphrase' ? 'Forgot your passphrase?' : 'Use your passphrase instead'}
        </button>
        <button type="button" className="link-btn" onClick={() => void signOut()}>
          Sign out of this device
        </button>
      </div>
    </main>
  );
}

function recoveryFile(key: string): Blob {
  const text = [
    'Lumen recovery key',
    '',
    key,
    '',
    'This key unlocks your notes if you forget your passphrase. Keep it somewhere safe and private,',
    'such as a password manager, or printed and stored away. Anyone with this key and access to your',
    'Lumen can read your notes. Making a new recovery key in Settings replaces this one, but it still',
    'opens copies of your encryption settings from before then: on a device that hasn’t been online',
    'since, and in Cloudflare’s database backups for up to 30 days.',
    '',
    `Made ${new Date().toLocaleString()}.`,
    '',
  ].join('\n');
  return new Blob([text], { type: 'text/plain' });
}

export function RecoveryKeyBox({ value }: { value: string }) {
  return (
    <div className="recovery-box">
      <code className="recovery-key" aria-label="Recovery key">
        {value}
      </code>
      <div className="recovery-actions">
        <button
          type="button"
          className="btn btn-sm"
          onClick={() =>
            void navigator.clipboard
              .writeText(value)
              .then(() => toast('Recovery key copied', { kind: 'success' }))
              .catch(() => toast('Couldn’t copy. Select the key and copy it yourself.', { kind: 'error' }))
          }
        >
          <Copy size={14} /> Copy
        </button>
        <button type="button" className="btn btn-sm" onClick={() => downloadBlob(recoveryFile(value), 'lumen-recovery-key.txt')}>
          <Download size={14} /> Download
        </button>
      </div>
    </div>
  );
}

export function Step({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="encrypt-step">
      <p className="encrypt-step-title">{title}</p>
      {children}
    </div>
  );
}

/* ------------------------------------------------------------ set-up --- */

/** A new library (no keyring on the server): a passphrase and a recovery key before anything is written. */
export function SetUpScreen() {
  const [prepared, setPrepared] = useState<PreparedSetup | null>(null);
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const attempt = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const finish = async () => {
    await prepared!.commit();
    // Images from other websites (each one loaded tells that site this device opened the note) wait for a click.
    const { remoteImages, autoLockMinutes, update } = useSettings.getState();
    if (remoteImages === 'load') update({ remoteImages: 'ask' });
    toast('Your notes are end-to-end encrypted.', {
      kind: 'success',
      ...(autoLockMinutes ? {} : { action: { label: 'Lock after 1 hour unused', run: () => update({ autoLockMinutes: 60 }) } }),
    });
  };

  return (
    // The whole page until it's done: its main landmark.
    <main className="splash unlock">
      <BrandMark size={44} />
      <h1>Set up encryption</h1>
      <p>
        Your notes are encrypted on your devices before they’re saved, so your Cloudflare account only ever stores unreadable data:
        note text, titles, tags, folder names, version history, images, files and drawings.
      </p>
      {prepared ? (
        <div className="unlock-form">
          <Step title="Step 2 of 2: Save your recovery key">
            <p className="setting-hint">
              If you forget your passphrase, this key is the only way back into your notes. Save it somewhere safe, away from this
              device. It’s shown only now.
            </p>
            <RecoveryKeyBox value={prepared.recoveryKey} />
            <label className="check-row">
              <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
              <span>I’ve saved my recovery key somewhere safe</span>
            </label>
          </Step>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button type="button" className="btn btn-primary" disabled={!saved || busy} onClick={() => void attempt(finish)}>
            {busy ? <Spinner label="Setting up" size={15} /> : <Lock size={15} />}
            {busy ? 'Setting up…' : 'Finish set-up'}
          </button>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => (setPrepared(null), setError(null))}>
            Back
          </button>
        </div>
      ) : (
        <form
          className="unlock-form"
          onSubmit={(e) => {
            e.preventDefault();
            const problem = passphraseProblem(a, b);
            if (problem) return setError(problem);
            void attempt(async () => {
              const next = await prepareSetup(a);
              setSaved(false);
              setBusy(false);
              setPrepared(next);
            });
          }}
        >
          <Step title="Step 1 of 2: Choose a passphrase">
            <p className="setting-hint">
              You’ll enter it once on each device you use. It never leaves your devices, so nobody can reset it for you: keep it in a
              password manager.
            </p>
            <UsernameHint />
            <NewPassphrase value={a} onChange={setA} again={b} onAgain={setB} autoFocus />
          </Step>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy && <Spinner label="Getting ready" size={15} />}
            {busy ? 'Getting ready…' : 'Continue'}
          </button>
        </form>
      )}
    </main>
  );
}

/* ---------------------------------------------------------- settings --- */
