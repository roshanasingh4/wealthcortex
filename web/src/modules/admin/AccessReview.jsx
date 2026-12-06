// Access review: who can see which clients, users who no longer sign in, and access rules for many users at once.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, KeyRound, SearchX, ShieldCheck, UserMinus, UserRoundX } from 'lucide-react';
import { api, download, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { SCOPE_KINDS, scopeKind } from '../../lib/coverage.jsx';
import { formatDate } from '../../lib/format.js';
import { Badge, Banner, Button, Checkbox, DataTable, Dialog, Field, FilterBar, NumberInput, PageHeader, RefPicker, SearchInput, SegmentedControl, Select, Tabs, Textarea, useToast } from '../../ui';
import { exactTime, relativeTime } from './relativeTime.js';
import { roleLabel } from './roles.js';
import './reviews.css';

const KIND_OPTIONS = SCOPE_KINDS.map((item) => ({ value: item.kind, label: item.label }));
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const kindLabel = (kind) => scopeKind(kind)?.label || kind;

function Roles({ roles }) {
  if (!Array.isArray(roles) || !roles.length) return '—';
  return <span className="admin-badges">{roles.map((role) => <Badge key={role} tone={role === 'admin' ? 'accent' : 'neutral'}>{roleLabel(role)}</Badge>)}</span>;
}

function LastSignIn({ row }) {
  if (!row.last_login_at) return <span className="admin-quiet">Never</span>;
  return <span title={exactTime(row.last_login_at)}>{relativeTime(row.last_login_at)}</span>;
}

/** What a user's rules let them see: every client, or the rules with what they resolve to. */
function Sees({ row }) {
  if (row.all_clients) return <Badge tone="warning" tooltip="This user has no access rules, or a rule for the whole firm">Every client</Badge>;
  return (
    <span className="admin-sees">
      {row.rules.map((rule, index) => (
        <span key={`${rule.scope_kind}-${rule.scope_id}-${index}`} className="admin-sees__rule"><span className="admin-quiet">{kindLabel(rule.scope_kind)}</span> {rule.label}</span>
      ))}
    </span>
  );
}

/** Add one access rule to the chosen users, or remove it from them. */
function BulkRuleDialog({ open, users, onClose, onDone }) {
  const [action, setAction] = useState('add');
  const [kindKey, setKindKey] = useState('family_group');
  const [picked, setPicked] = useState(null);
  const [allowAll, setAllowAll] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const kind = scopeKind(kindKey) || SCOPE_KINDS[0];
  const reset = () => { setPicked(null); setAllowAll(false); setResult(null); setError(null); };
  const close = () => { reset(); onClose(); };
  const apply = useMutation({
    mutationFn: () => api.post('/admin/users/scopes/bulk', {
      user_ids: users.map((u) => u.id), action, scope_kind: kind.kind, scope_id: kind.resource ? picked.id : null, ...(action === 'remove' && allowAll ? { allow_unrestricted: true } : {}),
    }),
    onSuccess: (out) => { setResult(out); setError(null); onDone(); },
    onError: (e) => setError(errorMessage(e)),
  });
  const ready = !kind.resource || Boolean(picked);
  return (
    <Dialog open={open} onClose={apply.isPending ? undefined : close} dismissable={!apply.isPending} size="md"
      title={`Access rule for ${plural(users.length, 'user')}`}
      description="A user with no rules sees every client; with rules, only what the rules cover."
      footer={result ? <Button variant="primary" onClick={close}>Done</Button> : (
        <>
          <Button variant="ghost" onClick={close} disabled={apply.isPending}>Cancel</Button>
          <Button variant="primary" busy={apply.isPending} disabled={!ready} onClick={() => apply.mutate()}>{action === 'add' ? 'Add the rule' : 'Remove the rule'}</Button>
        </>
      )}>
      {error ? <Banner tone="error" title="Nothing was changed.">{error}</Banner> : null}
      {result ? (
        <div className="admin-bulkresult" role="status">
          <p>{plural(result.changed.length, 'user')} changed{result.unchanged.length ? `, ${result.unchanged.length} already ${action === 'add' ? 'had' : 'did not have'} the rule` : ''}.</p>
          {result.newly_limited.length ? (
            <Banner tone="warning" title="Now limited to this rule.">{result.newly_limited.map((u) => u.login).join(', ')} saw every client before and {result.newly_limited.length === 1 ? 'sees' : 'see'} only what this rule covers now.</Banner>
          ) : null}
          {result.now_unrestricted.length ? (
            <Banner tone="warning" title="Now sees every client.">{result.now_unrestricted.map((u) => u.login).join(', ')}</Banner>
          ) : null}
          {result.skipped.length ? (
            <Banner tone="info" title={`${plural(result.skipped.length, 'user')} left as they were.`}>
              <ul className="admin-bulkresult__list">{result.skipped.map((s) => <li key={s.id}>{s.login || `User ${s.id}`}: {s.reason}</li>)}</ul>
            </Banner>
          ) : null}
        </div>
      ) : (
        <div className="admin-bulkform">
          <Field label="What to do">
            <SegmentedControl value={action} onChange={setAction} options={[{ value: 'add', label: 'Add a rule' }, { value: 'remove', label: 'Remove a rule' }]} />
          </Field>
          <Field label="Covers">
            <Select value={kindKey} options={KIND_OPTIONS} onChange={(value) => { setKindKey(value || 'firm'); setPicked(null); }} />
          </Field>
          {kind.resource ? (
            <Field label={`Which ${kind.label.toLowerCase()}`} required>
              <RefPicker key={kind.kind} resource={kind.resource} value={picked ? picked.id : null} label={picked ? picked.label : undefined} placeholder={`Search for a ${kind.label.toLowerCase()}`} clearable={false}
                onChange={(id, option) => setPicked(id ? { id, label: option ? option.label : undefined } : null)} />
            </Field>
          ) : null}
          {action === 'add' && kind.resource ? <p className="admin-quiet">A chosen user who has no rules yet sees every client today and will see only this afterwards.</p> : null}
          {action === 'remove' ? (
            <Checkbox checked={allowAll} onChange={setAllowAll} label="Also remove it where it is a user's only rule (that user will then see every client)" />
          ) : null}
        </div>
      )}
    </Dialog>
  );
}

/** Confirm deactivating the chosen users, with the reason that goes to the audit log. */
function DeactivateDialog({ open, users, onClose, onDone }) {
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [error, setError] = useState(null);
  const close = () => { setReason(''); setError(null); onClose(); };
  const run = useMutation({
    mutationFn: () => api.post('/admin/users/deactivate', { user_ids: users.map((u) => u.id), reason: reason.trim() }),
    onSuccess: (out) => {
      onDone();
      const skipped = out.skipped.length ? ` ${plural(out.skipped.length, 'user')} left active: ${out.skipped.map((s) => `${s.login || `user ${s.id}`} (${s.reason.toLowerCase()})`).join('; ')}.` : '';
      (out.skipped.length ? toast.info : toast.success)(`${plural(out.deactivated.length, 'user')} deactivated.${skipped}`);
      close();
    },
    onError: (e) => setError(errorMessage(e)),
  });
  return (
    <Dialog open={open} onClose={run.isPending ? undefined : close} dismissable={!run.isPending} size="md" title={`Deactivate ${plural(users.length, 'user')}`}
      description="They are signed out everywhere at once and cannot sign in again until an administrator makes them active. Nothing they did is removed."
      footer={(
        <>
          <Button variant="ghost" onClick={close} disabled={run.isPending}>Cancel</Button>
          <Button variant="danger" busy={run.isPending} disabled={!reason.trim()} onClick={() => run.mutate()}>Deactivate</Button>
        </>
      )}>
      {error ? <Banner tone="error" title="Nobody was deactivated.">{error}</Banner> : null}
      <p className="admin-quiet admin-deactivate__who">{users.map((u) => u.login).join(', ')}</p>
      <Field label="Reason" required help="Kept in the audit log.">
        <Textarea value={reason} onChange={setReason} rows={2} maxLength={500} />
      </Field>
    </Dialog>
  );
}

function WhoSeesWhat({ isAdmin }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState([]);
  const [bulkOpen, setBulkOpen] = useState(false);
  const review = useQuery({ queryKey: ['admin', 'access-review', { q }], queryFn: () => api.get('/admin/access-review', { q: q.trim() }), placeholderData: (previous) => previous });
  const exportCsv = useMutation({
    mutationFn: () => download('/admin/access-review.csv', { q: q.trim() }),
    onError: (error) => toast.error(`The file was not made: ${errorMessage(error)}`),
  });
  const rows = review.data?.rows;
  const chosen = (rows || []).filter((row) => selected.includes(row.id));
  return (
    <>
      <FilterBar aria-label="Filters" actions={<Button icon={Download} busy={exportCsv.isPending} onClick={() => exportCsv.mutate()}>Export CSV</Button>}>
        <SearchInput className="admin-search" aria-label="Search users" placeholder="Search by login or name" value={q} onChange={setQ} />
      </FilterBar>
      <DataTable
        caption="Who can see which clients"
        columns={[
          { key: 'login', label: 'User', render: (row) => (
            <span className="admin-user__text">
              <span className="admin-user__name">{row.name || row.login}{row.active ? null : <> <Badge>Inactive</Badge></>}{row.dormant ? <> <Badge tone="warning">Dormant</Badge></> : null}</span>
              {isAdmin ? <Link className="admin-user__login" to={`/admin/users/${row.id}`} onClick={(event) => event.stopPropagation()}>{row.login}</Link> : <span className="admin-user__login">{row.login}</span>}
            </span>
          ) },
          { key: 'roles', label: 'Roles', render: (row) => <Roles roles={row.roles} /> },
          { key: 'rules', label: 'Sees', render: (row) => <Sees row={row} /> },
          { key: 'accounts', label: 'Accounts', align: 'right', width: 100, render: (row) => <span className="num">{row.accounts}</span> },
          { key: 'owners', label: 'Owners', align: 'right', width: 90, render: (row) => <span className="num">{row.owners}</span> },
          { key: 'two_step', label: 'Two-step', width: 100, render: (row) => (row.two_step ? <Badge tone="positive">On</Badge> : <Badge>Off</Badge>) },
          { key: 'last_login_at', label: 'Last sign-in', width: 140, render: (row) => <LastSignIn row={row} /> },
        ]}
        rows={rows}
        loading={review.isPending}
        error={review.error}
        onRetry={review.refetch}
        selectable={isAdmin}
        selected={selected}
        onSelectedChange={setSelected}
        bulkActions={isAdmin ? () => <Button size="sm" icon={KeyRound} onClick={() => setBulkOpen(true)}>Add or remove an access rule</Button> : undefined}
        empty={q.trim() ? { icon: SearchX, title: `No user matches "${q.trim()}"`, description: 'Check the spelling, or search by part of the login.' } : { icon: ShieldCheck, title: 'No users yet' }}
        footer={review.data ? <p className="admin-quiet admin-tablefoot">{plural(rows.length, 'user')}. The firm has {plural(review.data.totals.accounts, 'account')}. Counts are what each user's rules resolve to today.</p> : null}
      />
      <BulkRuleDialog open={bulkOpen} users={chosen} onClose={() => { setBulkOpen(false); setSelected([]); }}
        onDone={() => queryClient.invalidateQueries({ queryKey: ['admin'] })} />
    </>
  );
}

function Dormant() {
  const queryClient = useQueryClient();
  const [days, setDays] = useState('');
  const [selected, setSelected] = useState([]);
  const [open, setOpen] = useState(false);
  const asked = /^\d{1,4}$/.test(String(days)) && Number(days) > 0 ? Number(days) : null;
  const dormant = useQuery({ queryKey: ['admin', 'dormant-users', asked], queryFn: () => api.get('/admin/dormant-users', asked ? { days: asked } : {}), placeholderData: (previous) => previous });
  const rows = dormant.data?.rows;
  const chosen = (rows || []).filter((row) => selected.includes(row.id));
  return (
    <>
      <FilterBar aria-label="Filters">
        <span className="admin-dormantdays">
          <Field label="No sign-in for at least (days)">
            <NumberInput value={days} onChange={(value) => { setDays(value ?? ''); setSelected([]); }} placeholder={dormant.data ? String(dormant.data.days) : '90'} min={1} max={3650} />
          </Field>
        </span>
        <span className="admin-quiet">Leave empty to use the parameter "dormant_user_days".</span>
      </FilterBar>
      <DataTable
        caption="Dormant users"
        columns={[
          { key: 'login', label: 'User', render: (row) => (
            <span className="admin-user__text">
              <span className="admin-user__name">{row.name || row.login}</span>
              <Link className="admin-user__login" to={`/admin/users/${row.id}`} onClick={(event) => event.stopPropagation()}>{row.login}</Link>
            </span>
          ) },
          { key: 'roles', label: 'Roles', render: (row) => <Roles roles={row.roles} /> },
          { key: 'last_login_at', label: 'Last sign-in', width: 160, render: (row) => (row.last_login_at ? formatDate(row.last_login_at.slice(0, 10)) : <span className="admin-quiet">Never (created {formatDate(String(row.created_at).slice(0, 10))})</span>) },
          { key: 'days_since_login', label: 'Days', align: 'right', width: 90, render: (row) => <span className="num">{row.days_since_login}</span> },
        ]}
        rows={rows}
        loading={dormant.isPending}
        error={dormant.error}
        onRetry={dormant.refetch}
        selectable
        selected={selected}
        onSelectedChange={setSelected}
        bulkActions={() => <Button size="sm" variant="danger" icon={UserMinus} onClick={() => setOpen(true)}>Deactivate</Button>}
        empty={{ icon: UserRoundX, title: 'Nobody is dormant', description: dormant.data ? `Every active user has signed in within the last ${dormant.data.days} days.` : undefined }}
      />
      <DeactivateDialog open={open} users={chosen} onClose={() => setOpen(false)} onDone={() => { setSelected([]); queryClient.invalidateQueries({ queryKey: ['admin'] }); }} />
    </>
  );
}

export function AccessReview() {
  const { user } = useAuth();
  const isAdmin = hasRole(user, 'admin');
  const [tab, setTab] = useState('access');
  // Deactivating is an administrator's job; compliance reads the review.
  const tabs = [{ id: 'access', label: 'Who sees what' }, ...(isAdmin ? [{ id: 'dormant', label: 'Dormant users' }] : [])];
  return (
    <>
      <PageHeader title="Access review" description="Every user with their roles, the clients their access rules reach, and when they last signed in.">
        <Tabs value={tab} onChange={setTab} tabs={tabs} label="Access review" />
      </PageHeader>
      {tab === 'dormant' && isAdmin ? <Dormant /> : <WhoSeesWhat isAdmin={isAdmin} />}
    </>
  );
}
