import { useEffect, useRef, useState } from 'react';
import { Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api.js';
import { takeSsoReturn, useAuth } from '../lib/auth.jsx';
import { safeReturnPath } from '../lib/returnTo.js';
// Named files, not the 'ui' index: this page loads before the rest of the application.
import { Button } from '../ui/Button.jsx';
import { Banner } from '../ui/feedback.jsx';
import { Field } from '../ui/Field.jsx';
import { TextInput } from '../ui/inputs.jsx';
import { Logo } from './Logo.jsx';
import './login.css';

/** "45 seconds", "1 minute", "3 minutes": how long is left of a wait, rounded up to whole minutes above one. */
export function waitText(seconds) {
  if (seconds <= 60) return seconds === 1 ? '1 second' : `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minutes`;
}

// When the server limits attempts without saying for how long.
const DEFAULT_WAIT_SECONDS = 60;

// Why single sign-on did not go through, by the reason the server puts in the address after "#sso_error=".
const SSO_ERRORS = {
  no_account: 'Your single sign-on account is not linked to a user here. Ask an administrator to add your email address to your user.',
  not_verified: 'Your sign-in provider has not confirmed your email address. Ask your IT team, then try again.',
  domain: 'This email address may not sign in here. Use your work account.',
  expired: 'That sign-in took too long or was already used. Try again.',
  cancelled: 'Single sign-on was cancelled. Try again, or sign in with your password.',
  busy: 'Too many attempts. Wait a few minutes and try again.',
  off: 'Single sign-on is not set up on this server. Sign in with your password.',
};
const SSO_FAILED = 'Single sign-on did not work. Try again; if it keeps failing, tell an administrator.';

const sentence = (message, fallback) => {
  const text = message || fallback;
  return /[.!?]$/.test(text) ? text : `${text}.`;
};

/**
 * The sign-in page: one centred card on a quiet dotted ground. After signing in the user
 * goes to `?return_to=` when it is a path inside this app (see lib/returnTo.js), else home.
 * With two-step sign-in on, the card asks for a code after the password. When the server
 * says single sign-on is set up, a second button leaves for the provider and comes back here.
 */
export function Login() {
  const { status, login, verifyCode, startSso, completeSso } = useAuth();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Second step: the challenge from the first one, and what the user types.
  const [challenge, setChallenge] = useState(null);
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState(false);
  // Single sign-on: what the server offers, and the page to go back to after the round trip.
  const [sso, setSso] = useState(null);
  const [ssoBusy, setSsoBusy] = useState(false);
  const [ssoReturn, setSsoReturn] = useState('');
  const exchanged = useRef(false);
  // Rate limited (429): the moment the server will listen again, and a clock to count down to it.
  const [retryAt, setRetryAt] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  const [announced, setAnnounced] = useState('');

  useEffect(() => {
    if (retryAt === null) return undefined;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      if (current >= retryAt) setRetryAt(null);
    };
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);

  // Ask once whether single sign-on is set up. No answer (old server, no network) means no button.
  useEffect(() => {
    let cancelled = false;
    api
      .get('/auth/config')
      .then((data) => {
        if (!cancelled && data && data.sso && data.sso.enabled) setSso({ label: data.sso.label || 'Sign in with single sign-on' });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const rateLimited = (err) => {
    const started = Date.now();
    setNow(started);
    const wait = err.retryAfter || DEFAULT_WAIT_SECONDS;
    setRetryAt(started + wait * 1000);
    // Read out once; the visible countdown below is not announced every second.
    setAnnounced(`Too many attempts. Try again in ${waitText(wait)}.`);
    setError('');
  };

  // Back from the provider: the address ends in #sso_code=... or #sso_error=... Take it out of the address
  // (and of the history entry) at once, then trade the code for a session.
  useEffect(() => {
    const params = new URLSearchParams(String(location.hash || '').replace(/^#/, ''));
    const oneTime = params.get('sso_code');
    const failed = params.get('sso_error');
    if ((!oneTime && !failed) || exchanged.current) return;
    exchanged.current = true;
    try {
      window.history.replaceState(window.history.state, '', location.pathname + location.search);
    } catch {
      // The fragment stays visible; nothing else depends on it.
    }
    const wanted = takeSsoReturn();
    if (failed) {
      setError(SSO_ERRORS[failed] || SSO_FAILED);
      return;
    }
    if (!completeSso) return;
    setSsoReturn(wanted);
    setSsoBusy(true);
    completeSso(oneTime)
      .then((result) => {
        if (result && result.mfaRequired) setChallenge(result.challenge);
      })
      .catch((err) => {
        if (err && err.status === 429) rateLimited(err);
        else setError(err && err.code === 'sso_expired' ? SSO_ERRORS.expired : sentence(err && err.message, SSO_FAILED));
      })
      .finally(() => setSsoBusy(false));
    // Runs for the address the page was opened with; the handlers it uses do not change what it should do.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.hash]);

  const waiting = retryAt !== null && retryAt > now ? Math.ceil((retryAt - now) / 1000) : 0;

  const returnTo = searchParams.get('return_to');
  const returning = Boolean(returnTo) && safeReturnPath(returnTo, '') !== '';

  if (status === 'authed') {
    // The query string survives a reload; router state covers links made before return_to existed.
    const wanted = returnTo || ssoReturn || (location.state && location.state.from);
    return <Navigate to={safeReturnPath(wanted, '/')} replace />;
  }

  const submit = async (e) => {
    e.preventDefault();
    if (waiting) return;
    if (!name.trim() || !password) {
      setError('Enter both your login and your password.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await login(name.trim(), password);
      if (result && result.mfaRequired) {
        setChallenge(result.challenge);
        setCode('');
        setRecovery(false);
        setPassword('');
        setBusy(false);
      }
    } catch (err) {
      if (err && err.status === 429) rateLimited(err);
      // Every refusal reads the same on purpose (unknown login, wrong password, locked): show what the server says.
      else setError(sentence(err && err.message, 'Could not sign in. Try again'));
      setBusy(false);
    }
  };

  const backToPassword = (message = '') => {
    setChallenge(null);
    setCode('');
    setRecovery(false);
    setError(message);
  };

  const submitCode = async (e) => {
    e.preventDefault();
    if (waiting) return;
    if (!code.trim()) {
      setError(recovery ? 'Enter one of your recovery codes.' : 'Enter the 6-digit code from your authenticator app.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await verifyCode(challenge, code.trim());
    } catch (err) {
      if (err && err.status === 429) rateLimited(err);
      else if (err && err.code === 'challenge_expired') backToPassword('That took too long. Sign in again.');
      else {
        setError(sentence(err && err.message, 'That code is not right. Try again'));
        setCode('');
      }
      setBusy(false);
    }
  };

  const leaveForSso = async () => {
    if (!startSso) return;
    setSsoBusy(true);
    setError('');
    try {
      await startSso(returning ? returnTo : '');
    } catch (err) {
      if (err && err.status === 429) rateLimited(err);
      else setError(sentence(err && err.message, SSO_FAILED));
      setSsoBusy(false);
    }
  };

  const notice = waiting ? (
    <Banner tone="warning" role="alert">
      <span className="visually-hidden">{announced}</span>
      <span aria-hidden="true">Too many attempts. Try again in {waitText(waiting)}.</span>
    </Banner>
  ) : error ? (
    <Banner tone="error">{error}</Banner>
  ) : null;

  if (challenge) {
    return (
      <div className="wc-login">
        <main className="wc-login__card">
          <div className="wc-login__brand">
            <Logo size={36} />
            <h1>Enter your code</h1>
            <p>{recovery ? 'Use one of the recovery codes you saved when you set up two-step sign-in. Each works once.' : 'Open your authenticator app and enter the 6-digit code for WealthCortex.'}</p>
          </div>
          <form onSubmit={submitCode} noValidate className="wc-login__form">
            {notice}
            <Field label={recovery ? 'Recovery code' : 'Code'}>
              <TextInput
                key={recovery ? 'recovery' : 'code'}
                value={code}
                onChange={setCode}
                autoComplete="one-time-code"
                inputMode={recovery ? 'text' : 'numeric'}
                autoCapitalize="characters"
                spellCheck={false}
                maxLength={recovery ? 40 : 12}
                placeholder={recovery ? 'XXXX-XXXX-XXXX-XXXX' : '123 456'}
                className="wc-login__code"
                autoFocus
              />
            </Field>
            <Button type="submit" variant="primary" busy={busy} disabled={Boolean(waiting)} className="wc-login__submit">
              Verify and sign in
            </Button>
          </form>
          <div className="wc-login__alt">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setRecovery((current) => !current);
                setCode('');
                setError('');
              }}
            >
              {recovery ? 'Use a code from the app' : 'Use a recovery code'}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => backToPassword()}>
              Start again
            </Button>
          </div>
          <p className="wc-login__help">Lost your phone and your recovery codes? An administrator can reset two-step sign-in for you.</p>
        </main>
      </div>
    );
  }

  return (
    <div className="wc-login">
      <main className="wc-login__card">
        <div className="wc-login__brand">
          <Logo size={36} />
          <h1>Sign in to WealthCortex</h1>
          <p>{returning ? 'Sign in again and you will be back on the page you were on.' : 'Portfolio accounting for managers, advisors and family offices.'}</p>
        </div>
        <form onSubmit={submit} noValidate className="wc-login__form">
          {notice}
          <Field label="Login">
            <TextInput value={name} onChange={setName} autoComplete="username" autoCapitalize="none" spellCheck={false} autoFocus />
          </Field>
          <Field label="Password">
            <TextInput type="password" value={password} onChange={setPassword} autoComplete="current-password" />
          </Field>
          <Button type="submit" variant="primary" busy={busy} disabled={Boolean(waiting) || ssoBusy} className="wc-login__submit">
            Sign in
          </Button>
        </form>
        {sso ? (
          <div className="wc-login__sso">
            <span className="wc-login__or" aria-hidden="true">
              or
            </span>
            <Button onClick={leaveForSso} busy={ssoBusy} disabled={Boolean(waiting) || busy} className="wc-login__submit">
              {sso.label}
            </Button>
          </div>
        ) : null}
        <p className="wc-login__help">Forgotten your password? An administrator can reset it for you.</p>
      </main>
    </div>
  );
}
