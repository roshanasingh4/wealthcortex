import { useQuery } from '@tanstack/react-query';
import { ShieldCheck } from 'lucide-react';
import { api } from '../../lib/api.js';
import { humanize } from '../../lib/format.js';
import { Badge, Banner, Card, DescriptionList, SkeletonText } from '../../ui';

/** The firm's security settings in one place, from GET /api/admin/security-posture (administrators only). */
export function useSecurityPosture(enabled = true) {
  return useQuery({ queryKey: ['admin', 'security-posture'], queryFn: () => api.get('/admin/security-posture'), enabled, retry: false });
}

const roleNames = (roles) => roles.map((role) => (role === '*' || role === 'all' ? 'everyone' : humanize(role).toLowerCase())).join(', ');
const state = (good, text, tone = good ? 'positive' : 'warning') => <Badge tone={tone} dot>{text}</Badge>;

/**
 * A read-only card: second approver, two-step sign-in, single sign-on, password sign-in, the data key and how many
 * users have no two-step sign-in. It shows what is set; the settings themselves are parameters or deployment settings.
 */
export function SecurityPosture({ posture }) {
  if (posture.isPending) {
    return (
      <Card title="Security posture" icon={ShieldCheck} role="status">
        <span className="visually-hidden">Loading the security posture</span>
        <SkeletonText lines={4} />
      </Card>
    );
  }
  if (posture.error || !posture.data) {
    return <Banner tone="warning" title="The security posture could not be loaded.">The settings below can still be changed. Reload the page to try again.</Banner>;
  }
  const p = posture.data;
  const roles = p.mfa_required_roles || [];
  const users = p.active_users === 1 ? '1 active user' : `${p.active_users} active users`;
  const items = [
    {
      label: 'Second approver',
      value: state(p.second_approval_required, p.second_approval_required ? 'On' : 'Off'),
      help: p.second_approval_required ? 'Sensitive actions wait for a second person.' : 'Fee credit notes, cancelled fee runs, NAV corrections, deleted imports and distribution payments are done by one person alone.',
    },
    {
      label: 'Two-step sign-in required for',
      value: roles.length ? state(true, roleNames(roles)) : state(false, 'Nobody', p.production ? 'warning' : 'neutral'),
      help: roles.length ? null : p.production ? 'Optional for everyone. Requiring it for administrators is recommended.' : 'Optional for everyone.',
    },
    {
      label: 'Users without two-step sign-in',
      value: p.users_without_mfa ? state(false, `${p.users_without_mfa} of ${users}`, p.admins_without_mfa ? 'warning' : 'neutral') : state(true, `None of ${users}`),
      help: p.admins_without_mfa ? `${p.admins_without_mfa === 1 ? '1 administrator is' : `${p.admins_without_mfa} administrators are`} among them.` : null,
    },
    { label: 'Single sign-on', value: state(p.sso_configured, p.sso_configured ? 'Configured' : 'Not configured', p.sso_configured ? 'positive' : 'neutral') },
    {
      label: 'Password sign-in',
      value: p.password_sign_in_allowed ? state(true, 'Allowed', 'neutral') : state(true, 'Administrators only'),
      help: p.password_sign_in_allowed ? null : 'Everyone else signs in with single sign-on.',
    },
    {
      label: 'Data key',
      value: state(p.data_key_present, p.data_key_present ? 'Set' : 'Not set'),
      help: p.data_key_present ? 'Tax ids, bank account numbers and two-step sign-in secrets are encrypted with the firm\'s own key.' : 'The built-in development key is in use. Never keep real data on this server.',
    },
  ];
  return (
    <Card title="Security posture" icon={ShieldCheck} description={p.production ? 'How this server is set up. Read only.' : 'How this server is set up. Read only. It is not running in production mode.'}>
      <DescriptionList items={items} labelWidth={240} className="admin-posture" aria-label="Security posture" />
    </Card>
  );
}
