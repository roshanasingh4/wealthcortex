import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { LockOpen, Pencil, SearchX, ShieldAlert, UserPlus, Users as UsersIcon } from 'lucide-react';
import { Avatar, Badge, Button, DataTable, EmptyState, FilterBar, IconButton, LinkButton, PageHeader, SearchInput, StatusBadge, useToast } from '../../ui';
import { exactTime, relativeTime } from './relativeTime.js';
import { roleLabel, userStatus } from './roles.js';
import './admin.css';

export function UserStatus({ user }) {
  const status = userStatus(user);
  // A locked user cannot sign in until someone acts, so it is not a neutral state.
  if (status === 'locked') return <StatusBadge status="locked" tone="negative" />;
  return <StatusBadge status={status} />;
}

export function Users() {
  const { user: me } = useAuth();
  const isAdmin = hasRole(me, 'admin');
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [q, setQ] = useState('');

  const users = useQuery({
    queryKey: ['admin', 'users', { q }],
    queryFn: () => api.get('/admin/users', { q: q.trim() }),
    enabled: isAdmin,
    placeholderData: (previous) => previous,
  });

  const unlock = useMutation({
    mutationFn: (row) => api.post(`/admin/users/${row.id}/unlock`),
    onSuccess: (_data, row) => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      toast.success(`${row.login} unlocked`);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  if (!isAdmin) {
    return (
      <>
        <PageHeader title="Users" />
        <EmptyState icon={ShieldAlert} title="Only administrators can manage users" description="Ask an administrator if you need a new user, a role change or a password reset." />
      </>
    );
  }

  const newButton = <LinkButton to="/admin/users/new" variant="primary" icon={UserPlus}>Add user</LinkButton>;
  return (
    <>
      <PageHeader title="Users" description="Everyone who can sign in, the roles they hold and whether they can sign in now." actions={newButton} />
      <FilterBar aria-label="Filters">
        <SearchInput className="admin-search" aria-label="Search users" placeholder="Search by login or name" value={q} onChange={setQ} />
      </FilterBar>
      <DataTable
        caption="Users"
        columns={[
          {
            key: 'login', label: 'User',
            render: (row) => (
              <span className="admin-user">
                <Avatar name={row.name || row.login} size={28} />
                <span className="admin-user__text">
                  <span className="admin-user__name">{row.name || row.login}</span>
                  <Link className="admin-user__login" to={`/admin/users/${row.id}`}>{row.login}</Link>
                </span>
              </span>
            ),
          },
          {
            key: 'roles', label: 'Roles',
            render: (row) => (Array.isArray(row.roles) && row.roles.length
              ? <span className="admin-badges">{row.roles.map((role) => <Badge key={role} tone={role === 'admin' ? 'accent' : 'neutral'}>{roleLabel(role)}</Badge>)}</span>
              : '—'),
          },
          { key: 'status', label: 'Status', width: 120, render: (row) => <UserStatus user={row} /> },
          { key: 'last_login_at', label: 'Last sign-in', width: 150, render: (row) => (row.last_login_at ? <span title={exactTime(row.last_login_at)}>{relativeTime(row.last_login_at)}</span> : '—') },
        ]}
        rows={users.data?.rows}
        loading={users.isPending}
        error={users.error}
        onRetry={users.refetch}
        onRowClick={(row) => navigate(`/admin/users/${row.id}`)}
        rowActions={(row) => (
          <>
            {userStatus(row) === 'locked' ? (
              <Button size="sm" icon={LockOpen} onClick={() => unlock.mutate(row)} busy={unlock.isPending && unlock.variables && unlock.variables.id === row.id} aria-label={`Unlock ${row.login}`}>
                Unlock
              </Button>
            ) : null}
            <IconButton size="sm" icon={Pencil} label={`Edit ${row.login}`} to={`/admin/users/${row.id}`} />
          </>
        )}
        empty={q.trim()
          ? { icon: SearchX, title: `No user matches "${q.trim()}"`, description: 'Check the spelling, or search by part of the login.' }
          : { icon: UsersIcon, title: 'No users yet', description: 'Add the first user to let someone else sign in.', action: newButton }}
      />
    </>
  );
}
