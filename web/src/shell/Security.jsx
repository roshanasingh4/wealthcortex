import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, LogOut, MonitorSmartphone, RefreshCw, ShieldCheck, ShieldOff } from 'lucide-react';
import { api, errorMessage, fieldErrors } from '../lib/api.js';
import { useAuth } from '../lib/auth.jsx';
import { describeDevice } from '../lib/device.js';
import { formatDateTime } from '../lib/format.js';
import { Badge, Button, ConfirmDialog, DataTable, Dialog, ErrorState, Field, FormSection, PageHeader, RelativeTime, Section, SkeletonText, TextInput, useToast } from '../ui';
import { ChangePassword } from './ChangePassword.jsx';
import { MfaEnrol, RecoveryCodes } from './MfaEnrol.jsx';
import './security.css';

const BLANK = { password: '', code: '' };

/**
 * A dialog that asks for the password and a code before changing two-step sign-in: new recovery codes, or
 * turning it off. `run({ password, code })` does the change; `children(result)` renders what comes back.
 */
function ConfirmWithCode({ open, onClose, title, intro, confirmLabel, destructive = false, askPassword = true, run, onSuccess }) {
  const [values, setValues] = useState(BLANK);
  const [errors, setErrors] = useState({});
  useEffect(() => {
    if (open) {
      setValues(BLANK);
      setErrors({});
    }
  }, [open]);
  const change = useMutation({
    mutationFn: () => run(askPassword ? values : { code: values.code }),
    onSuccess,
    onError: (error) => {
      const found = fieldErrors(error);
      setErrors(found.password || found.code ? { password: found.password && 'That password is not right.', code: found.code && 'That code is not right. Enter the newest code from your app.' } : { form: errorMessage(error) });
    },
  });
  const set = (key) => (value) => {
    setValues((current) => ({ ...current, [key]: value }));
    setErrors({});
  };
  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (askPassword && !values.password) found.password = 'Enter your password.';
    if (!values.code.trim()) found.code = 'Enter a code from your app, or a recovery code.';
    setErrors(found);
    if (!Object.keys(found).length) change.mutate();
  };
  return (
    <Dialog
      open={open}
      onClose={change.isPending ? undefined : onClose}
      dismissable={!change.isPending}
      title={title}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={change.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="wc-mfa-confirm" variant={destructive ? 'danger' : 'primary'} busy={change.isPending}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <form id="wc-mfa-confirm" onSubmit={submit} noValidate className="stack">
        <p>{intro}</p>
        {askPassword ? (
          <Field label="Your password" error={errors.password}>
            <TextInput type="password" autoComplete="current-password" value={values.password} onChange={set('password')} />
          </Field>
        ) : null}
        <Field label="Code" help="The 6-digit code from your authenticator app, or one of your recovery codes." error={errors.code}>
          <TextInput value={values.code} onChange={set('code')} autoComplete="one-time-code" spellCheck={false} />
        </Field>
        {errors.form ? (
          <p className="wc-field__error" role="alert">
            {errors.form}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}

function TwoStep() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { user, refresh } = useAuth();
  const [dialog, setDialog] = useState(null); // 'enrol' | 'codes' | 'off' | 'newCodes'
  const [newCodes, setNewCodes] = useState(null);
  const status = useQuery({ queryKey: ['auth', 'mfa'], queryFn: () => api.get('/auth/mfa') });
  const session = useQuery({ queryKey: ['auth', 'me'], queryFn: () => api.get('/auth/me'), staleTime: 60000 });
  // Someone who signs in through the firm's provider has no password to confirm with.
  const askPassword = !(session.data && session.data.session && session.data.session.method === 'sso');

  const changed = () => {
    queryClient.invalidateQueries({ queryKey: ['auth'] });
    // The user object carries the two-step state the rest of the app reads.
    Promise.resolve(refresh ? refresh() : null).catch(() => {});
  };
  const close = () => setDialog(null);

  const data = status.data;
  let body;
  if (status.isPending) body = <SkeletonText lines={2} />;
  else if (status.error) body = <ErrorState compact error={status.error} title="Two-step sign-in could not be loaded" onRetry={status.refetch} />;
  else if (!data.enabled) {
    body = (
      <ul className="wc-security__list">
        <li>
          <span className="wc-security__text">
            <span>
              Off <Badge tone={data.required ? 'warning' : 'neutral'}>{data.required ? 'Required for your role' : 'Recommended'}</Badge>
            </span>
            <span>Signing in asks for your password only. With two-step sign-in it also asks for a 6-digit code from an app on your phone, so a stolen password is not enough.</span>
          </span>
          <Button variant="primary" icon={ShieldCheck} onClick={() => setDialog('enrol')}>
            Set up
          </Button>
        </li>
      </ul>
    );
  } else {
    body = (
      <ul className="wc-security__list">
        <li>
          <span className="wc-security__text">
            <span>
              On <Badge tone="positive">Protected</Badge>
            </span>
            <span>
              Since {formatDateTime(data.enabled_at)}. Signing in asks for your password and a code from your authenticator app.
            </span>
          </span>
        </li>
        <li>
          <span className="wc-security__text">
            <span>Recovery codes</span>
            <span>
              {data.recovery_codes_left === 0
                ? 'You have none left. Make new ones now: without them a lost phone means asking an administrator.'
                : `${data.recovery_codes_left} of 10 left. Each signs you in once if you do not have your phone. Making new ones cancels the old ones.`}
            </span>
          </span>
          <Button icon={RefreshCw} onClick={() => setDialog('codes')}>
            New recovery codes
          </Button>
        </li>
        <li>
          <span className="wc-security__text">
            <span>Turn off</span>
            <span>{data.required ? 'Your role requires two-step sign-in, so it cannot be turned off. With a new phone, ask an administrator to reset it.' : 'Signing in goes back to your password alone. Your recovery codes stop working.'}</span>
          </span>
          <Button variant="danger" icon={ShieldOff} onClick={() => setDialog('off')} disabled={data.required} title={data.required ? 'Required for your role' : undefined}>
            Turn off
          </Button>
        </li>
      </ul>
    );
  }

  return (
    <FormSection title="Two-step sign-in" description="A code from your phone as well as your password." columns={0}>
      {body}
      <Dialog open={dialog === 'enrol'} onClose={close} title="Set up two-step sign-in" size="md">
        {dialog === 'enrol' ? (
          <MfaEnrol
            needsPassword={askPassword}
            login={user && user.login}
            onCancel={close}
            onDone={() => {
              close();
              changed();
              toast.success('Two-step sign-in is on', { description: 'Your other sessions have been signed out.' });
            }}
          />
        ) : null}
      </Dialog>
      <ConfirmWithCode
        open={dialog === 'codes'}
        onClose={close}
        title="New recovery codes"
        intro="The codes you have now stop working, and ten new ones are shown once."
        confirmLabel="Make new codes"
        askPassword={askPassword}
        run={(body) => api.post('/auth/mfa/recovery-codes', body)}
        onSuccess={(result) => {
          setNewCodes(result.recovery_codes || []);
          setDialog('newCodes');
          changed();
        }}
      />
      <Dialog open={dialog === 'newCodes'} onClose={undefined} dismissable={false} title="Your new recovery codes" size="md">
        {dialog === 'newCodes' && newCodes ? (
          <RecoveryCodes
            codes={newCodes}
            login={user && user.login}
            onDone={() => {
              setNewCodes(null);
              close();
            }}
          />
        ) : null}
      </Dialog>
      <ConfirmWithCode
        open={dialog === 'off'}
        onClose={close}
        title="Turn off two-step sign-in"
        intro="After this, your password alone signs you in. You can set it up again at any time."
        confirmLabel="Turn off"
        destructive
        askPassword={askPassword}
        run={(body) => api.post('/auth/mfa/disable', body)}
        onSuccess={() => {
          close();
          changed();
          toast.success('Two-step sign-in is off');
        }}
      />
    </FormSection>
  );
}

function Devices() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { logout } = useAuth();
  const [asking, setAsking] = useState(false);
  const sessions = useQuery({ queryKey: ['auth', 'sessions'], queryFn: () => api.get('/auth/sessions') });
  const end = useMutation({
    mutationFn: (row) => api.del(`/auth/sessions/${row.id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['auth', 'sessions'] });
      toast.success('Signed out on that device');
    },
    onError: (error) => {
      queryClient.invalidateQueries({ queryKey: ['auth', 'sessions'] });
      toast.error(error && error.status === 404 ? 'That session had already ended.' : errorMessage(error));
    },
  });
  const endAll = useMutation({
    mutationFn: () => api.post('/auth/logout-all'),
    onSuccess: () => logout(),
    onError: (error) => {
      setAsking(false);
      toast.error(errorMessage(error));
    },
  });
  const rows = sessions.data && sessions.data.rows;
  return (
    <Section
      title="Signed-in devices"
      description="Everywhere your login is in use right now. Sign out anything you do not recognise, then change your password."
      actions={
        <Button icon={LogOut} onClick={() => setAsking(true)}>
          Sign out everywhere
        </Button>
      }
    >
      <DataTable
        caption="Signed-in devices"
        columns={[
          {
            key: 'user_agent', label: 'Device',
            render: (row) => (
              <span className="wc-security__device">
                {describeDevice(row.user_agent)}
                {row.current ? <Badge tone="accent">This device</Badge> : null}
              </span>
            ),
          },
          { key: 'method', label: 'Signed in with', width: 150, hideBelow: 640, render: (row) => (row.method === 'sso' ? 'Single sign-on' : 'Password') },
          { key: 'ip', label: 'Address', width: 150, mono: true, hideBelow: 900, render: (row) => row.ip || '—' },
          { key: 'created_at', label: 'Signed in', width: 150, hideBelow: 900, render: (row) => <RelativeTime value={row.created_at} /> },
          { key: 'last_seen_at', label: 'Last active', width: 130, render: (row) => (row.current ? 'Now' : <RelativeTime value={row.last_seen_at} />) },
        ]}
        rows={rows}
        loading={sessions.isPending}
        error={sessions.error}
        onRetry={sessions.refetch}
        actionsAlwaysVisible
        rowActions={(row) => (row.current ? null : (
          <Button size="sm" onClick={() => end.mutate(row)} busy={end.isPending && end.variables && end.variables.id === row.id} aria-label={`Sign out ${describeDevice(row.user_agent)}`}>
            Sign out
          </Button>
        ))}
        empty={{ icon: MonitorSmartphone, title: 'No open sessions', description: 'Sign in again to see this device here.' }}
      />
      <ConfirmDialog
        open={asking}
        title="Sign out everywhere?"
        message="Every device signed in with your login is signed out at once, this one included. You will need to sign in again."
        confirmLabel="Sign out everywhere"
        cancelLabel="Stay signed in"
        destructive
        busy={endAll.isPending}
        onConfirm={() => endAll.mutate()}
        onCancel={() => setAsking(false)}
      />
    </Section>
  );
}

/** The user's own security settings at /account/security: password, two-step sign-in and signed-in devices. */
export function Security() {
  const [changing, setChanging] = useState(false);
  return (
    <>
      <PageHeader title="Security" description="How you sign in, and where you are signed in." />
      <div className="wc-security">
        <FormSection title="Password" description="Changing it signs out your other devices." columns={0}>
          <ul className="wc-security__list">
            <li>
              <span className="wc-security__text">
                <span>Change password</span>
                <span>You will need your current password. Forgotten it? An administrator can reset it for you.</span>
              </span>
              <Button icon={KeyRound} onClick={() => setChanging(true)}>
                Change password
              </Button>
            </li>
          </ul>
        </FormSection>
        <TwoStep />
        <Devices />
      </div>
      <ChangePassword open={changing} onClose={() => setChanging(false)} />
    </>
  );
}
