import { useState } from 'react';
import { Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../lib/auth.jsx';
import { safeReturnPath } from '../lib/returnTo.js';
// Named files, not the 'ui' index: this page loads before the rest of the application.
import { Button } from '../ui/Button.jsx';
import { Banner } from '../ui/feedback.jsx';
import { Field } from '../ui/Field.jsx';
import { TextInput } from '../ui/inputs.jsx';
import { Logo } from './Logo.jsx';
import './login.css';

/**
 * The sign-in page: one centred card on a quiet dotted ground. After signing in the user
 * goes to `?return_to=` when it is a path inside this app (see lib/returnTo.js), else home.
 */
export function Login() {
  const { status, login } = useAuth();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const returning = Boolean(searchParams.get('return_to')) && safeReturnPath(searchParams.get('return_to'), '') !== '';

  if (status === 'authed') {
    // The query string survives a reload; router state covers links made before return_to existed.
    const wanted = searchParams.get('return_to') || (location.state && location.state.from);
    return <Navigate to={safeReturnPath(wanted, '/')} replace />;
  }

  const submit = async (e) => {
    e.preventDefault();
    if (!name.trim() || !password) {
      setError('Enter both your login and your password.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await login(name.trim(), password);
    } catch (err) {
      if (err && err.status === 401) setError('That login and password do not match. Check both and try again.');
      else setError((err && err.message) || 'Could not sign in. Try again.');
      setBusy(false);
    }
  };

  return (
    <div className="wc-login">
      <main className="wc-login__card">
        <div className="wc-login__brand">
          <Logo size={36} />
          <h1>Sign in to WealthCortex</h1>
          <p>{returning ? 'Sign in again and you will be back on the page you were on.' : 'Portfolio accounting for managers, advisors and family offices.'}</p>
        </div>
        <form onSubmit={submit} noValidate className="wc-login__form">
          {error ? <Banner tone="error">{error}</Banner> : null}
          <Field label="Login">
            <TextInput value={name} onChange={setName} autoComplete="username" autoCapitalize="none" spellCheck={false} autoFocus />
          </Field>
          <Field label="Password">
            <TextInput type="password" value={password} onChange={setPassword} autoComplete="current-password" />
          </Field>
          <Button type="submit" variant="primary" busy={busy} className="wc-login__submit">
            Sign in
          </Button>
        </form>
        <p className="wc-login__help">Forgotten your password? An administrator can reset it for you.</p>
      </main>
    </div>
  );
}
