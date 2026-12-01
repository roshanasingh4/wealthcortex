import { useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../lib/auth.jsx';
import { Button, Field, TextInput } from '../ui';
import './login.css';

const RULED_ROWS = Array.from({ length: 16 }, (_, i) => i);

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
      <main className="wc-login__form">
        <h1 className="wc-login__mark">WealthCortex</h1>
        <p className="wc-login__lede">Portfolio accounting for managers, advisors and family offices.</p>
        <form onSubmit={submit} noValidate>
          <Field label="Login">
            <TextInput value={name} onChange={setName} autoComplete="username" autoCapitalize="none" spellCheck={false} autoFocus />
          </Field>
          <Field label="Password">
            <TextInput type="password" value={password} onChange={setPassword} autoComplete="current-password" />
          </Field>
          {error ? (
            <p className="wc-login__error" role="alert">
              {error}
            </p>
          ) : null}
          <Button type="submit" variant="primary" busy={busy}>
            Sign in
          </Button>
        </form>
        <p className="wc-login__help">Forgotten your password? An administrator can reset it for you.</p>
      </main>
      {/* An empty ledger page: ruled rows, a margin column, and the closing double rule. */}
      <div className="wc-login__ledger" aria-hidden="true">
        {RULED_ROWS.map((row) => (
          <span key={row} />
        ))}
      </div>
    </div>
  );
}
