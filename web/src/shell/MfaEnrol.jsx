import { useEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { api, errorMessage, fieldErrors } from '../lib/api.js';
// Named files, not the 'ui' index: this is also shown before the rest of the application has loaded.
import { Button } from '../ui/Button.jsx';
import { Banner, Spinner } from '../ui/feedback.jsx';
import { Field } from '../ui/Field.jsx';
import { Checkbox, TextInput } from '../ui/inputs.jsx';
import { CopyButton } from '../ui/patterns.jsx';
import { QrCode } from './QrCode.jsx';
import './login.css';

/** "ABCD EFGH IJKL ...": a secret is easier to type in groups of four. */
export const groupSecret = (secret) => String(secret || '').replace(/(.{4})(?=.)/g, '$1 ');

function saveAsFile(name, text) {
  const href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const link = document.createElement('a');
  link.href = href;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

/**
 * Recovery codes, shown once. The user must say they have saved them before `onDone` can be pressed.
 * <RecoveryCodes codes={codes} login={user.login} onDone={close} doneLabel="Done" />
 */
export function RecoveryCodes({ codes, login, onDone, doneLabel = 'Done' }) {
  const [saved, setSaved] = useState(false);
  const text = `WealthCortex recovery codes${login ? ` for ${login}` : ''}\nEach code works once. Keep them somewhere safe, away from your phone.\n\n${codes.join('\n')}\n`;
  return (
    <div className="wc-mfa">
      <Banner tone="warning" title="Save these recovery codes now">
        They are shown only this once. If you lose your phone, one of these codes signs you in. Each works a single time.
      </Banner>
      <ul className="wc-mfa__codes" aria-label="Recovery codes">
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="wc-mfa__actions">
        <CopyButton value={codes.join('\n')} label="Copy the codes" mono={false}>
          Copy all
        </CopyButton>
        <Button size="sm" icon={Download} onClick={() => saveAsFile('wealthcortex-recovery-codes.txt', text)}>
          Download as a text file
        </Button>
      </div>
      <Checkbox checked={saved} onChange={setSaved} label="I have saved these codes somewhere safe" />
      <div className="wc-mfa__actions">
        <Button variant="primary" onClick={onDone} disabled={!saved}>
          {doneLabel}
        </Button>
      </div>
    </div>
  );
}

/**
 * Setting up two-step sign-in, in three steps: (the password,) scan the code and prove the app has it,
 * then save the recovery codes. `needsPassword` is false for someone who was made to set it up right
 * after typing their password. `onDone` runs once the recovery codes have been saved; `onCancel`
 * (optional) adds a way out before anything has changed.
 */
export function MfaEnrol({ needsPassword = true, login, onDone, onCancel, doneLabel }) {
  const [stage, setStage] = useState(needsPassword ? 'password' : 'starting');
  const [password, setPassword] = useState('');
  const [setup, setSetup] = useState(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const begun = useRef(false);

  const begin = async (withPassword) => {
    setBusy(true);
    setError('');
    try {
      const data = await api.post('/auth/mfa/setup', withPassword ? { password: withPassword } : {});
      setSetup(data);
      setPassword('');
      setStage('scan');
    } catch (err) {
      setError(fieldErrors(err).password ? 'That password is not right. Try again.' : errorMessage(err));
      if (!needsPassword) setStage('failed');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (needsPassword || begun.current) return;
    begun.current = true;
    begin();
    // Starts once when no password is needed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const confirm = async (e) => {
    e.preventDefault();
    if (!code.trim()) {
      setError('Enter the 6-digit code your app shows.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const data = await api.post('/auth/mfa/enable', { code: code.trim() });
      setCodes(data.recovery_codes || []);
      setStage('codes');
    } catch (err) {
      setError(errorMessage(err));
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  if (stage === 'codes') return <RecoveryCodes codes={codes} login={login} onDone={onDone} doneLabel={doneLabel} />;

  if (stage === 'starting' || stage === 'failed') {
    return (
      <div className="wc-mfa">
        {stage === 'failed' ? (
          <Banner tone="error" actions={<Button size="sm" onClick={() => { setStage('starting'); begin(); }}>Try again</Button>}>
            {error || 'Set-up could not be started.'}
          </Banner>
        ) : (
          <Spinner label="Preparing your code" />
        )}
      </div>
    );
  }

  if (stage === 'password') {
    return (
      <form
        className="wc-mfa"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!password) setError('Enter your password.');
          else begin(password);
        }}
      >
        <p>You will need an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator, Authy or 1Password. After this, signing in asks for your password and a 6-digit code from the app.</p>
        <Field label="Your password" help="To confirm it is you making this change." error={error}>
          <TextInput type="password" autoComplete="current-password" value={password} onChange={(value) => { setPassword(value); setError(''); }} autoFocus />
        </Field>
        <div className="wc-mfa__actions">
          <Button type="submit" variant="primary" busy={busy}>
            Continue
          </Button>
          {onCancel ? (
            <Button variant="ghost" onClick={onCancel} disabled={busy}>
              Cancel
            </Button>
          ) : null}
        </div>
      </form>
    );
  }

  return (
    <form className="wc-mfa" noValidate onSubmit={confirm}>
      <ol className="wc-mfa__steps">
        <li>Open your authenticator app (Google Authenticator, Microsoft Authenticator, Authy, 1Password or similar) and add an account.</li>
        <li>Scan this code, or type the key into the app.</li>
        <li>Enter the 6-digit code the app shows.</li>
      </ol>
      <div className="wc-mfa__scan">
        <QrCode value={setup.uri} label="QR code to scan with your authenticator app" className="wc-mfa__qr" />
        <div className="wc-mfa__manual">
          <span>Cannot scan? Type this key into the app (time-based, 6 digits):</span>
          <CopyButton value={setup.secret} label="Copy the key">
            <span className="wc-mfa__secret">{groupSecret(setup.secret)}</span>
          </CopyButton>
          <span>
            Account: {setup.account}. Issuer: {setup.issuer}.
          </span>
        </div>
      </div>
      <Field label="Code from the app" error={error}>
        <TextInput
          value={code}
          onChange={(value) => { setCode(value); setError(''); }}
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={12}
          placeholder="123 456"
          className="wc-login__code"
          autoFocus
        />
      </Field>
      <div className="wc-mfa__actions">
        <Button type="submit" variant="primary" busy={busy}>
          Turn on two-step sign-in
        </Button>
        {onCancel ? (
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        ) : null}
      </div>
    </form>
  );
}
