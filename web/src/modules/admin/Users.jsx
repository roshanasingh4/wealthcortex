import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { Button, DataTable, EmptyState, LinkButton, PageHeader, StatusBadge, TextInput, Toolbar, useToast } from '../../ui';
import { roleLabel, userStatus } from './roles.js';
import './admin.css';

export function UserStatus({ user }) {
  const status = userStatus(user);
  if (status === 'locked') return <StatusBadge status="locked" tone="bad" label="Locked" />;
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
        <EmptyState title="Only administrators can manage users" description="Ask an administrator if you need a new user, a role change or a password reset." />
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Users"
        description="Everyone who can sign in, the roles they hold and whether they can sign in now."
        actions={
          <LinkButton to="/admin/users/new" variant="primary">
            Add user
          </LinkButton>
        }
      />
      <Toolbar>
        <TextInput type="search" className="admin-search" aria-label="Search users" placeholder="Search by login or name" value={q} onChange={setQ} />
      </Toolbar>
      <DataTable
        columns={[
          { key: 'login', label: 'Login', width: 180, render: (row) => <Link to={`/admin/users/${row.id}`}>{row.login}</Link> },
          { key: 'name', label: 'Name' },
          { key: 'roles', label: 'Roles', format: (roles) => (Array.isArray(roles) && roles.length ? roles.map(roleLabel).join(', ') : '—') },
          { key: 'status', label: 'Status', width: 120, render: (row) => <UserStatus user={row} /> },
          { key: 'last_login_at', label: 'Last sign-in', format: 'datetime', width: 170 },
          {
            key: 'actions',
            label: '',
            align: 'right',
            width: 90,
            render: (row) =>
              userStatus(row) === 'locked' ? (
                <Button size="sm" onClick={() => unlock.mutate(row)} busy={unlock.isPending && unlock.variables && unlock.variables.id === row.id} aria-label={`Unlock ${row.login}`}>
                  Unlock
                </Button>
              ) : null,
          },
        ]}
        rows={users.data?.rows}
        loading={users.isPending}
        error={users.error}
        onRetry={users.refetch}
        onRowClick={(row) => navigate(`/admin/users/${row.id}`)}
        empty={q.trim() ? { title: `No user matches "${q.trim()}"`, description: 'Check the spelling, or search by part of the login.' } : { title: 'No users yet', description: 'Add the first user to let someone else sign in.' }}
      />
    </>
  );
}
