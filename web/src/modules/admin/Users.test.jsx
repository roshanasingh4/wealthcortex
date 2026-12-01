import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { UserForm } from './UserForm.jsx';
import { Users } from './Users.jsx';

const admin = { id: 1, login: 'admin', name: 'Test admin', roles: ['admin'] };
const ROLES = ['admin', 'operations', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance', 'viewer'];
const future = new Date(Date.now() + 10 * 60000).toISOString();

const rows = [
  { id: 1, login: 'admin', name: 'Test admin', email: null, roles: ['admin'], active: true, failed_logins: 0, locked_until: null, last_login_at: '2026-03-12T08:35:00Z' },
  { id: 2, login: 'meera.ops', name: 'Meera Sample', email: 'meera@example.test', roles: ['operations', 'checker'], active: true, failed_logins: 5, locked_until: future, last_login_at: null },
  { id: 3, login: 'old.viewer', name: 'Former Viewer', email: null, roles: ['viewer'], active: false, failed_logins: 0, locked_until: null, last_login_at: null },
];

function renderAt(route, user = admin) {
  return render(
    <Providers route={route} user={user}>
      <Routes>
        <Route path="/admin/users" element={<Users />} />
        <Route path="/admin/users/new" element={<UserForm />} />
        <Route path="/admin/users/:id" element={<UserForm />} />
      </Routes>
    </Providers>,
  );
}

const bodyOf = (fetchMock, method, path) => {
  const call = fetchMock.mock.calls.find(([url, init]) => String(url).split('?')[0] === path && (init?.method || 'GET') === method);
  return call ? JSON.parse(call[1].body) : undefined;
};

afterEach(() => vi.unstubAllGlobals());

describe('Users', () => {
  it('lists users with roles, status and an unlock action for locked users', async () => {
    const fetchMock = mockFetch({
      'GET /api/admin/users': { rows, total: 3, page: 1, pageSize: 3 },
      'POST /api/admin/users/2/unlock': [204, null],
    });
    renderAt('/admin/users');

    const locked = (await screen.findByText('meera.ops')).closest('tr');
    expect(within(locked).getByText('Operations')).toBeInTheDocument();
    expect(within(locked).getByText('Checker')).toBeInTheDocument();
    expect(within(locked).getByText('Locked')).toBeInTheDocument();
    expect(within(locked).getByText('—')).toBeInTheDocument(); // never signed in

    const active = screen.getByText('admin').closest('tr');
    expect(within(active).getByText('Administrator')).toBeInTheDocument();
    expect(within(active).getByText('Active')).toBeInTheDocument();
    expect(within(active).queryByRole('button', { name: /unlock/i })).not.toBeInTheDocument();
    expect(within(screen.getByText('old.viewer').closest('tr')).getByText('Inactive')).toBeInTheDocument();

    await userEvent.click(within(locked).getByRole('button', { name: 'Unlock meera.ops' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => String(url) === '/api/admin/users/2/unlock' && init.method === 'POST')).toBe(true));
    expect(await screen.findByText('meera.ops unlocked')).toBeInTheDocument();
  });

  it('sends the search text to the server', async () => {
    const fetchMock = mockFetch({ 'GET /api/admin/users': { rows, total: 3, page: 1, pageSize: 3 } });
    renderAt('/admin/users');
    await screen.findByText('meera.ops');
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search users' }), 'meera');
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/admin/users?q=meera')).toBe(true));
  });

  it('does not ask the server for users when the viewer is not an administrator', async () => {
    const fetchMock = mockFetch({});
    renderAt('/admin/users', { id: 7, login: 'ops', name: 'Test operator', roles: ['operations'] });
    expect(screen.getByText('Only administrators can manage users')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('UserForm', () => {
  it('describes each role and shows a server validation error on its field', async () => {
    const fetchMock = mockFetch({
      'GET /api/admin/roles': ROLES,
      'POST /api/admin/users': [400, { error: { code: 'validation', message: 'Some fields are not valid', details: [{ path: 'login', message: 'Use letters, digits, dot, dash or underscore' }] } }],
    });
    renderAt('/admin/users/new');

    expect(await screen.findByRole('checkbox', { name: 'Checker' })).toHaveAccessibleDescription('Approves or rejects changes that other users have made.');
    expect(screen.getAllByRole('checkbox')).toHaveLength(ROLES.length);

    await userEvent.type(screen.getByLabelText(/^Login/), 'meera ops');
    await userEvent.type(screen.getByLabelText(/^Name/), 'Meera Sample');
    await userEvent.type(screen.getByLabelText(/^Email/), 'meera@example.test');
    await userEvent.type(screen.getByLabelText(/^Password/), 'correct-horse-1');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Operations' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Checker' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save user' }));

    expect(await screen.findByText('Use letters, digits, dot, dash or underscore')).toBeInTheDocument();
    const login = screen.getByLabelText(/^Login/);
    expect(login).toBeInvalid();
    expect(login).toHaveAccessibleDescription(expect.stringContaining('Use letters, digits, dot, dash or underscore'));
    expect(screen.getByText(/The user was not saved/)).toBeInTheDocument();
    expect(bodyOf(fetchMock, 'POST', '/api/admin/users')).toEqual({ login: 'meera ops', name: 'Meera Sample', email: 'meera@example.test', roles: ['operations', 'checker'], password: 'correct-horse-1' });
  });

  it('checks the form before sending and creates the user when it is complete', async () => {
    const fetchMock = mockFetch({
      'GET /api/admin/roles': ROLES,
      'POST /api/admin/users': [201, { id: 9, login: 'dev.viewer', name: 'Dev Sample', roles: ['viewer'], active: true }],
      'GET /api/admin/users/9': { id: 9, login: 'dev.viewer', name: 'Dev Sample', email: null, roles: ['viewer'], active: true, failed_logins: 0, locked_until: null, last_login_at: null, scopes: [] },
    });
    renderAt('/admin/users/new');
    await screen.findByRole('checkbox', { name: 'Viewer' });

    await userEvent.click(screen.getByRole('button', { name: 'Save user' }));
    expect(screen.getByText('Choose at least one role.')).toBeInTheDocument();
    expect(screen.getByText('Enter a password.')).toBeInTheDocument();
    expect(screen.getByText(/At least 10 characters \(14 for administrators\)/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);

    await userEvent.type(screen.getByLabelText(/^Login/), 'dev.viewer');
    await userEvent.type(screen.getByLabelText(/^Name/), 'Dev Sample');
    await userEvent.type(screen.getByLabelText(/^Password/), 'a-long-password');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Viewer' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save user' }));

    expect(await screen.findByText('User added')).toBeInTheDocument();
    // Lands on the new user's page, where access is set.
    expect(await screen.findByRole('heading', { name: 'Access' })).toBeInTheDocument();
    expect(screen.getByText(/A user with no rules sees every client/)).toBeInTheDocument();
  });

  it('edits a user, resets the password with the server error on the field, and saves access rules', async () => {
    const user = { id: 2, login: 'meera.ops', name: 'Meera Sample', email: 'meera@example.test', roles: ['operations'], active: true, failed_logins: 5, locked_until: future, last_login_at: null, scopes: [{ id: 11, scope_kind: 'firm', scope_id: null }] };
    const fetchMock = mockFetch({
      'GET /api/admin/roles': ROLES,
      'GET /api/admin/users/2': user,
      'GET /api/admin/users': { rows: [user], total: 1, page: 1, pageSize: 1 },
      'PUT /api/admin/users/2': { ...user, roles: ['operations', 'compliance'] },
      'PUT /api/admin/users/2/scopes': [],
      'POST /api/admin/users/2/reset-password': [400, { error: { code: 'validation', message: 'Some fields are not valid', details: [{ path: 'password', message: 'Use at least 10 characters' }] } }],
    });
    renderAt('/admin/users/2');

    expect(await screen.findByRole('heading', { name: 'Meera Sample' })).toBeInTheDocument();
    expect(screen.getByLabelText(/^Login/)).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Unlock' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Operations' })).toBeChecked();

    // Reset password: the server's message lands on the field.
    await userEvent.click(screen.getByRole('button', { name: 'Reset password' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/^New password/), 'eightchr');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reset password' }));
    expect(await within(dialog).findByText('Use at least 10 characters')).toBeInTheDocument();
    expect(bodyOf(fetchMock, 'POST', '/api/admin/users/2/reset-password')).toEqual({ password: 'eightchr' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    // Access: one whole-firm rule; adding an unfinished rule is refused, removing all saves an empty list.
    // Access: one whole-firm rule as a chip; a rule cannot be added until its record is chosen; removing all saves an empty list.
    const access = screen.getByRole('heading', { name: 'Access' }).closest('section');
    expect(within(access).getByText('Whole firm')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save access' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Add rule' }));
    const adding = screen.getByRole('dialog', { name: 'Add an access rule' });
    expect(within(adding).getByRole('combobox', { name: 'Which account' })).toBeInTheDocument();
    expect(within(adding).getByRole('button', { name: 'Add' })).toBeDisabled();
    await userEvent.click(within(adding).getByRole('button', { name: 'Cancel' }));
    expect(within(access).getAllByRole('listitem')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Remove rule 1' }));
    expect(screen.getByText('No rules. This user sees every client.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save access' }));
    expect(await screen.findByText('Access saved')).toBeInTheDocument();
    expect(bodyOf(fetchMock, 'PUT', '/api/admin/users/2/scopes')).toEqual({ scopes: [] });

    // Edit: roles and active go in the update, login and password do not.
    await userEvent.click(screen.getByRole('checkbox', { name: 'Compliance' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save user' }));
    expect(await screen.findByText('User saved')).toBeInTheDocument();
    expect(bodyOf(fetchMock, 'PUT', '/api/admin/users/2')).toEqual({ name: 'Meera Sample', email: 'meera@example.test', roles: ['operations', 'compliance'], active: true });
  });

  it('saves an access rule picked from a lookup', async () => {
    const user = { id: 4, login: 'rm.one', name: 'Relationship Sample', email: null, roles: ['relationship_manager'], active: true, failed_logins: 0, locked_until: null, last_login_at: null, scopes: [] };
    const fetchMock = mockFetch({
      'GET /api/admin/roles': ROLES,
      'GET /api/admin/users/4': user,
      'GET /api/family-groups': [{ id: 31, label: 'Sample family' }],
      'PUT /api/admin/users/4/scopes': [{ id: 1, scope_kind: 'family_group', scope_id: 31 }],
    });
    renderAt('/admin/users/4');

    await userEvent.click(await screen.findByRole('button', { name: 'Add rule' }));
    const adding = screen.getByRole('dialog', { name: 'Add an access rule' });
    await userEvent.selectOptions(within(adding).getByRole('combobox', { name: 'Covers' }), 'Family group');
    await userEvent.click(within(adding).getByRole('combobox', { name: 'Which family group' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Sample family' }));
    await userEvent.click(within(adding).getByRole('button', { name: 'Add' }));
    const chip = screen.getByText('Sample family').closest('li');
    expect(chip).toHaveTextContent('Family group');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save access' }));

    expect(await screen.findByText('Access saved')).toBeInTheDocument();
    expect(bodyOf(fetchMock, 'PUT', '/api/admin/users/4/scopes')).toEqual({ scopes: [{ scope_kind: 'family_group', scope_id: 31 }] });
  });
});
