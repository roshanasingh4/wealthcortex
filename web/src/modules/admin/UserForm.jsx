import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { KeyRound, LockOpen, ShieldAlert } from 'lucide-react';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDateTime } from '../../lib/format.js';
import { passwordHint } from '../../lib/passwordRule.js';
import { Banner, Button, Checkbox, Dialog, EmptyState, ErrorState, Field, FormActions, FormSection, KeyValue, LinkButton, PageHeader, SkeletonText, TextInput, useToast } from '../../ui';
import { AccessRules } from './AccessRules.jsx';
import { isLocked, roleDescription, roleLabel } from './roles.js';
import { UserStatus } from './Users.jsx';
import { UserSignIn } from './UserSignIn.jsx';
import './admin.css';

const FIELDS = ['login', 'name', 'email', 'roles', 'password', 'active'];

/** Server paths such as "roles.0" are shown against the field they belong to. */
function byField(error) {
  const out = {};
  const loose = [];
  for (const [path, message] of Object.entries(fieldErrors(error))) {
    const key = path.split('.')[0];
    if (FIELDS.includes(key)) out[key] = out[key] || message;
    else loose.push(path ? `${path}: ${message}` : message);
  }
  return { fields: out, loose };
}

function ResetPassword({ user, open, onClose }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setPassword('');
      setError('');
    }
  }, [open]);

  const reset = useMutation({
    mutationFn: () => api.post(`/admin/users/${user.id}/reset-password`, { password }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      toast.success(`Password reset for ${user.login}`);
      onClose();
    },
    onError: (err) => setError(fieldErrors(err).password || errorMessage(err)),
  });

  const submit = (e) => {
    e.preventDefault();
    if (!password) setError('Enter a new password.');
    else reset.mutate();
  };

  return (
    <Dialog
      open={open}
      onClose={reset.isPending ? undefined : onClose}
      dismissable={!reset.isPending}
      title={`Reset password for ${user.login}`}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={reset.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="admin-reset-password" variant="primary" busy={reset.isPending}>
            Reset password
          </Button>
        </>
      }
    >
      <form id="admin-reset-password" onSubmit={submit} noValidate className="stack">
        <p>The old password stops working at once, and the user is unlocked. Tell them the new password yourself; it is not emailed.</p>
        <Field label="New password" help={passwordHint(user.roles, 'their')} error={error}>
          <TextInput
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(value) => {
              setPassword(value);
              setError('');
            }}
          />
        </Field>
      </form>
    </Dialog>
  );
}

/** Create a user at /admin/users/new; edit one, reset the password and set access at /admin/users/:id. */
export function UserForm() {
  const { id } = useParams();
  const isNew = id === undefined;
  const { user: me } = useAuth();
  const isAdmin = hasRole(me, 'admin');
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const roles = useQuery({ queryKey: ['admin', 'roles'], queryFn: () => api.get('/admin/roles'), staleTime: Infinity, enabled: isAdmin });
  const userQuery = useQuery({ queryKey: ['admin', 'users', 'row', id], queryFn: () => api.get(`/admin/users/${id}`), enabled: isAdmin && !isNew });
  const row = isNew ? null : userQuery.data || null;

  const [values, setValues] = useState({ login: '', name: '', email: '', roles: [], password: '', active: true });
  const [errors, setErrors] = useState({});
  const [formError, setFormError] = useState(null);
  const [resetting, setResetting] = useState(false);

  // Load the form once per user; a background refetch must not wipe typing.
  const loadedId = row ? row.id : null;
  useEffect(() => {
    if (!row) return;
    setValues({ login: row.login, name: row.name || '', email: row.email || '', roles: row.roles || [], password: '', active: Boolean(row.active) });
    setErrors({});
    setFormError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedId]);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });

  const save = useMutation({
    mutationFn: (body) => (isNew ? api.post('/admin/users', body) : api.put(`/admin/users/${id}`, body)),
    onSuccess: (saved) => {
      invalidate();
      toast.success(isNew ? 'User added' : 'User saved');
      // A new user usually needs access rules next, so stay on their page.
      navigate(isNew && saved && saved.id ? `/admin/users/${saved.id}` : '/admin/users');
    },
    onError: (error) => {
      const { fields, loose } = byField(error);
      setErrors(fields);
      const count = Object.keys(fields).length;
      setFormError({
        message: count ? `${errorMessage(error)}. ${count === 1 ? 'Fix the field marked below' : `Fix the ${count} fields marked below`} and save again.` : errorMessage(error),
        loose,
      });
    },
  });

  const unlock = useMutation({
    mutationFn: () => api.post(`/admin/users/${id}/unlock`),
    onSuccess: () => {
      invalidate();
      toast.success(`${row.login} unlocked`);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const back = { to: '/admin/users', label: 'users' };

  if (!isAdmin) {
    return (
      <>
        <PageHeader title="Users" />
        <EmptyState icon={ShieldAlert} title="Only administrators can manage users" description="Ask an administrator if you need a new user, a role change or a password reset." />
      </>
    );
  }
  if (!isNew && userQuery.isPending) {
    return (
      <>
        <PageHeader title="User" back={back} />
        <FormSection title="Profile" columns={0} role="status">
          <span className="visually-hidden">Loading user</span>
          <SkeletonText lines={4} />
        </FormSection>
      </>
    );
  }
  if (!isNew && userQuery.error) {
    return (
      <>
        <PageHeader title="User" back={back} />
        <ErrorState error={userQuery.error} title={userQuery.error.status === 404 ? 'This user no longer exists' : 'The user could not be loaded'} onRetry={userQuery.error.status === 404 ? undefined : userQuery.refetch} />
      </>
    );
  }

  const set = (key) => (value) => {
    setValues((current) => ({ ...current, [key]: value }));
    if (errors[key]) setErrors((current) => ({ ...current, [key]: undefined }));
  };

  const toggleRole = (role) => (checked) => set('roles')(checked ? [...values.roles, role] : values.roles.filter((r) => r !== role));

  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (isNew && values.login.trim().length < 3) found.login = 'Enter a login of at least 3 characters.';
    if (!values.name.trim()) found.name = 'Enter a name.';
    if (!values.roles.length) found.roles = 'Choose at least one role.';
    // Length and content are checked by the server: the rule depends on the roles chosen.
    if (isNew && !values.password) found.password = 'Enter a password.';
    if (Object.keys(found).length) {
      setErrors(found);
      const count = Object.keys(found).length;
      setFormError({ message: count === 1 ? 'Fix the field marked below and save again.' : `Fix the ${count} fields marked below and save again.`, loose: [] });
      return;
    }
    setErrors({});
    setFormError(null);
    const body = { name: values.name.trim(), email: values.email.trim(), roles: values.roles };
    if (isNew) save.mutate({ ...body, login: values.login.trim(), password: values.password });
    else save.mutate({ ...body, active: values.active });
  };

  // Roles the user holds are listed even if the role list could not be loaded.
  const roleList = [...new Set([...(Array.isArray(roles.data) ? roles.data : []), ...values.roles])];
  const locked = isLocked(row);
  const isSelf = row && me && String(row.id) === String(me.id);

  return (
    <>
      <PageHeader
        title={isNew ? 'New user' : row.name || row.login}
        description={row ? row.login : 'They can sign in as soon as you save.'}
        back={back}
        status={row ? <UserStatus user={row} /> : null}
      />

      <div className="admin-userpage">
        {locked ? (
          <Banner tone="warning" title="Locked after too many failed sign-ins">
            Stays locked until {formatDateTime(row.locked_until)}. Unlock the user under Security to let them try again now.
          </Banner>
        ) : null}
        {formError ? (
          <Banner tone="error" title="The user was not saved.">
            {formError.message}
            {formError.loose.length ? (
              <ul className="admin-loose">
                {formError.loose.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : null}
          </Banner>
        ) : null}

        <form id="admin-user-form" onSubmit={submit} noValidate>
          <FormSection title="Profile" description="Who they are and how they sign in.">
            <Field label="Login" required={isNew} help={isNew ? 'What they type to sign in. Letters, digits, dot, dash or underscore. It cannot be changed later.' : 'The login cannot be changed.'} error={errors.login}>
              <TextInput value={values.login} onChange={set('login')} disabled={!isNew} autoComplete="off" autoCapitalize="none" spellCheck={false} />
            </Field>
            <Field label="Name" required error={errors.name}>
              <TextInput value={values.name} onChange={set('name')} autoComplete="off" />
            </Field>
            <Field label="Email" optional error={errors.email}>
              <TextInput type="email" value={values.email} onChange={set('email')} autoComplete="off" />
            </Field>
            {isNew ? (
              <Field label="Password" required help={`${passwordHint(values.roles, 'their')} Tell the user yourself; it is not emailed.`} error={errors.password}>
                <TextInput type="password" value={values.password} onChange={set('password')} autoComplete="new-password" />
              </Field>
            ) : (
              <Field error={errors.active}>
                <Checkbox checked={values.active} onChange={set('active')} label="Active" description={isSelf ? 'You cannot deactivate yourself.' : 'An inactive user cannot sign in. Their history is kept.'} disabled={isSelf} />
              </Field>
            )}
          </FormSection>

          <FormSection title="Roles" description="What they may do. Choose at least one." columns={0} className="admin-rolesection">
            <fieldset className="admin-roles" aria-describedby={errors.roles ? 'admin-roles-error' : undefined}>
              <legend className="visually-hidden">Roles (required)</legend>
              {roles.isPending ? <SkeletonText lines={4} /> : null}
              {roles.error ? <Banner tone="error">The list of roles could not be loaded. {errorMessage(roles.error)}</Banner> : null}
              <ul>
                {roleList.map((role) => (
                  <li key={role} className={values.roles.includes(role) ? 'is-on' : undefined}>
                    <Checkbox checked={values.roles.includes(role)} onChange={toggleRole(role)} label={roleLabel(role)} aria-describedby={`admin-role-${role}`} />
                    <p className="admin-roles__what" id={`admin-role-${role}`}>
                      {roleDescription(role)}
                    </p>
                  </li>
                ))}
              </ul>
              {errors.roles ? (
                <p className="admin-roles__error" id="admin-roles-error" role="alert">
                  {errors.roles}
                </p>
              ) : null}
            </fieldset>
          </FormSection>
        </form>

        {row ? (
          <>
            <AccessRules userId={row.id} scopes={row.scopes || []} />
            <KeyValue
              card
              className="admin-inset"
              title="Sign-in history"
              columns={3}
              items={[
                { label: 'Last sign-in', value: row.last_login_at ? formatDateTime(row.last_login_at) : 'Never' },
                { label: 'Failed sign-ins in a row', value: String(row.failed_logins ?? 0) },
                { label: 'Added', value: row.created_at ? formatDateTime(row.created_at) : null },
              ]}
            />
            <FormSection tone="danger" title="Security" description="These take effect at once, without saving the form." columns={0}>
              <ul className="admin-security">
                <li>
                  <span className="admin-security__text">
                    <span>Reset password</span>
                    <span>{isSelf ? 'Change your own password from the user menu, with your current password.' : 'Set a new password and tell them yourself. The old one stops working at once.'}</span>
                  </span>
                  <Button icon={KeyRound} onClick={() => setResetting(true)} disabled={isSelf} title={isSelf ? 'You cannot reset your own password here. Use Change password in the user menu.' : undefined}>
                    Reset password
                  </Button>
                </li>
                {locked ? (
                  <li>
                    <span className="admin-security__text">
                      <span>Unlock</span>
                      <span>Clears the lock from failed sign-ins so they can try again now.</span>
                    </span>
                    <Button icon={LockOpen} onClick={() => unlock.mutate()} busy={unlock.isPending}>
                      Unlock
                    </Button>
                  </li>
                ) : null}
                <UserSignIn user={row} isSelf={Boolean(isSelf)} />
              </ul>
            </FormSection>
            <ResetPassword user={row} open={resetting} onClose={() => setResetting(false)} />
          </>
        ) : null}
      </div>

      <FormActions>
        <LinkButton to="/admin/users" variant="ghost">Cancel</LinkButton>
        <Button type="submit" form="admin-user-form" variant="primary" busy={save.isPending}>
          Save user
        </Button>
      </FormActions>
    </>
  );
}
