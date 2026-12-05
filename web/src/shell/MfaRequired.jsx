import { useAuth } from '../lib/auth.jsx';
import { Button } from '../ui/Button.jsx';
import { Logo } from './Logo.jsx';
import { MfaEnrol } from './MfaEnrol.jsx';
import './login.css';

/**
 * Shown instead of the application to a signed-in user whose role requires two-step sign-in and who has
 * not set it up: the server lets them reach nothing else until they have (see docs/security.md).
 */
export default function MfaRequired() {
  const { user, refresh, logout } = useAuth();
  return (
    <div className="wc-login">
      <main className="wc-login__card wc-login__card--wide">
        <div className="wc-login__brand">
          <Logo size={36} />
          <h1>Set up two-step sign-in</h1>
          <p>Your role needs a code from your phone as well as your password. It takes about a minute.</p>
        </div>
        <MfaEnrol needsPassword={false} login={user && user.login} onDone={() => refresh().catch(() => logout())} doneLabel="Continue to WealthCortex" />
        <p className="wc-login__help">
          Not now?{' '}
          <Button variant="ghost" size="sm" onClick={logout}>
            Sign out
          </Button>
        </p>
      </main>
    </div>
  );
}
