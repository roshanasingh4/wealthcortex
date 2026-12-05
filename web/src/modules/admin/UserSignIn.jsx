import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { LogOut, ShieldOff } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { Badge, Button, ConfirmDialog, useToast } from '../../ui';

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * Rows for the Security card of a user's page: their two-step sign-in (with a reset for a lost phone) and
 * their open sessions (with "sign out everywhere"). Renders list items; nothing while it loads or when the
 * server has no answer, so the rest of the card is never held up.
 */
export function UserSignIn({ user, isSelf = false }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(null); // 'mfa' | 'sessions'
  const key = ['admin', 'users', 'security', String(user.id)];
  const security = useQuery({ queryKey: key, queryFn: () => api.get(`/admin/users/${user.id}/security`) });
  const done = (message) => () => {
    setAsking(null);
    queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    toast.success(message);
  };
  const failed = (error) => {
    setAsking(null);
    toast.error(errorMessage(error));
  };
  const resetMfa = useMutation({ mutationFn: () => api.post(`/admin/users/${user.id}/mfa/reset`), onSuccess: done(`Two-step sign-in reset for ${user.login}`), onError: failed });
  const signOut = useMutation({ mutationFn: () => api.post(`/admin/users/${user.id}/revoke-sessions`), onSuccess: done(`${user.login} signed out everywhere`), onError: failed });

  if (!security.data) return null;
  const { mfa, sessions } = security.data;
  const open = Array.isArray(sessions) ? sessions.length : 0;
  const mfaText = mfa.enabled
    ? `On. ${count(mfa.recovery_codes_left, 'recovery code', 'recovery codes')} left. Reset it if they have lost their phone: they sign in with the password alone${mfa.required ? ' and must set it up again at once' : ' until they set it up again'}.`
    : mfa.required
      ? 'Not set up. Their role requires it, so they will be asked to set it up when they next sign in.'
      : 'Not set up. They can turn it on from Security in the user menu.';

  return (
    <>
      <li>
        <span className="admin-security__text">
          <span>
            Two-step sign-in{' '}
            <Badge tone={mfa.enabled ? 'positive' : mfa.required ? 'warning' : 'neutral'}>{mfa.enabled ? 'On' : 'Off'}</Badge>
            {mfa.required ? <> <Badge>Required for their role</Badge></> : null}
          </span>
          <span>{isSelf ? 'Manage your own two-step sign-in from Security in the user menu.' : mfaText}</span>
        </span>
        {mfa.enabled ? (
          <Button icon={ShieldOff} onClick={() => setAsking('mfa')} disabled={isSelf} title={isSelf ? 'You cannot reset your own two-step sign-in here. Use Security in the user menu.' : undefined}>
            Reset two-step sign-in
          </Button>
        ) : null}
      </li>
      <li>
        <span className="admin-security__text">
          <span>Signed-in devices</span>
          <span>{open ? `${count(open, 'open session', 'open sessions')}. Signing them out takes effect at once; they can sign in again.` : 'Not signed in anywhere right now.'}</span>
        </span>
        {open ? (
          <Button icon={LogOut} onClick={() => setAsking('sessions')}>
            Sign out everywhere
          </Button>
        ) : null}
      </li>
      <ConfirmDialog
        open={asking === 'mfa'}
        title={`Reset two-step sign-in for ${user.login}?`}
        message="Their authenticator app and recovery codes stop working and they are signed out everywhere. Until they set it up again, their password alone signs them in. Make sure it really is them asking."
        confirmLabel="Reset two-step sign-in"
        destructive
        busy={resetMfa.isPending}
        onConfirm={() => resetMfa.mutate()}
        onCancel={() => setAsking(null)}
      />
      <ConfirmDialog
        open={asking === 'sessions'}
        title={`Sign ${user.login} out everywhere?`}
        message={isSelf ? 'Every device signed in with your login is signed out at once, this one included.' : 'Every device signed in with this login is signed out at once. Their password still works, so reset it too if someone else may know it.'}
        confirmLabel="Sign out everywhere"
        destructive
        busy={signOut.isPending}
        onConfirm={() => signOut.mutate()}
        onCancel={() => setAsking(null)}
      />
    </>
  );
}
