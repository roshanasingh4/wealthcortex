import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { UserSignIn } from './UserSignIn.jsx';

const admin = { id: 1, login: 'admin', name: 'Test admin', roles: ['admin'] };
const target = { id: 2, login: 'meera.ops' };
const session = { id: 'aaaaaaaa-0000-4000-8000-000000000001', created_at: '2026-03-12T08:35:00Z', last_seen_at: '2026-03-12T09:00:00Z', ip: '203.0.113.7', user_agent: 'x', method: 'password' };
const posts = (fetchMock, path) => fetchMock.mock.calls.filter(([url, init]) => String(url) === path && init?.method === 'POST');
const show = (security, extra = {}, props = {}) => {
  const fetchMock = mockFetch({ 'GET /api/admin/users/2/security': security, ...extra });
  render(<Providers user={admin}><ul><UserSignIn user={target} {...props} /></ul></Providers>);
  return fetchMock;
};

afterEach(() => vi.unstubAllGlobals());

describe('UserSignIn', () => {
  it('resets two-step sign-in only after the administrator confirms', async () => {
    const fetchMock = show({ mfa: { enabled: true, recovery_codes_left: 1, required: true }, sessions: [session, { ...session, id: 'b' }] }, { 'POST /api/admin/users/2/mfa/reset': [204, null] });
    expect(await screen.findByText(/On\. 1 recovery code left\..*must set it up again at once/)).toBeInTheDocument();
    expect(screen.getByText('Required for their role')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reset two-step sign-in' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Make sure it really is them asking.');
    expect(posts(fetchMock, '/api/admin/users/2/mfa/reset')).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reset two-step sign-in' }));
    expect(await screen.findByText('Two-step sign-in reset for meera.ops')).toBeInTheDocument();
    expect(posts(fetchMock, '/api/admin/users/2/mfa/reset')).toHaveLength(1);
  });

  it('signs the user out everywhere, saying how many sessions are open', async () => {
    const fetchMock = show({ mfa: { enabled: false, recovery_codes_left: 0, required: false }, sessions: [session, { ...session, id: 'b' }] }, { 'POST /api/admin/users/2/revoke-sessions': { revoked: 2 } });
    expect(await screen.findByText(/2 open sessions\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reset two-step sign-in' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Sign out everywhere' }));
    expect(await screen.findByText('meera.ops signed out everywhere')).toBeInTheDocument();
    await waitFor(() => expect(posts(fetchMock, '/api/admin/users/2/revoke-sessions')).toHaveLength(1));
  });

  it('offers nothing to do when there is nothing to do, and never a reset of your own second step', async () => {
    show({ mfa: { enabled: true, recovery_codes_left: 10, required: false }, sessions: [] }, {}, { isSelf: true });
    expect(await screen.findByText('Not signed in anywhere right now.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reset two-step sign-in' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Sign out everywhere' })).not.toBeInTheDocument();
  });

  it('shows nothing when the server has no answer', async () => {
    const fetchMock = mockFetch({});
    const { container } = render(<Providers user={admin}><ul><UserSignIn user={target} /></ul></Providers>);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container.querySelectorAll('li')).toHaveLength(0);
  });
});
