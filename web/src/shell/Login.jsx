import { useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../lib/auth.jsx';
import { Banner, Button, Field, TextInput } from '../ui';
import { Logo } from './Logo.jsx';
import './login.css';

/** The sign-in page: one centred card on a quiet dotted ground. */
export function Login() {
  const { status, login } = useAuth();
  const location = useLocation();
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (status === 'authed') {
    const from = location.state && location.state.from;
    return <Navigate to={from && from !== '/login' ? from : '/'} replace />;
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
          <p>Portfolio accounting for managers, advisors and family offices.</p>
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
