import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { SecurityEvents, eventSummary } from './SecurityEvents.jsx';

const admin = { id: 1, login: 'admin', name: 'Admin', roles: ['admin'] };
const rows = [
  { id: 3, at: '2026-03-12T08:35:00Z', kind: 'permission_denied', user_id: 7, login: 'viewer', ip: '10.0.0.7', method: 'POST', path: '/api/alerts/evaluate', detail: { message: 'You do not have permission to do this' }, user_name: 'Vik Sample' },
  { id: 2, at: '2026-03-12T08:30:00Z', kind: 'login_failed', user_id: null, login: 'nobody', ip: '10.0.0.9', method: 'POST', path: '/api/auth/login', detail: { reason: 'unknown_login' }, user_name: null },
  { id: 1, at: '2026-03-12T08:20:00Z', kind: 'rate_limited', user_id: null, login: null, ip: '10.0.0.9', method: 'POST', path: '/api/auth/login', detail: { kind: 'login_ip' }, user_name: null },
];

describe('SecurityEvents', () => {
  it('lists refusals with who, what and where from, and filters by kind', async () => {
    const fetchMock = mockFetch({
      'GET /api/admin/users/lookup': [{ id: 7, label: 'Vik Sample (viewer)', login: 'viewer' }],
      'GET /api/admin/security-events': { rows, total: 3, page: 1, pageSize: 50 },
    });
    render(<Providers route="/admin/security-events" user={admin}><SecurityEvents /></Providers>);

    const denied = (await screen.findByText('Permission denied')).closest('tr');
    expect(within(denied).getByText('Vik Sample')).toBeInTheDocument();
    expect(within(denied).getByText('POST /api/alerts/evaluate')).toBeInTheDocument();
    expect(within(denied).getByText('10.0.0.7')).toBeInTheDocument();
    const failed = screen.getByText('Sign-in failed').closest('tr');
    expect(within(failed).getByText('nobody')).toBeInTheDocument();
    expect(within(failed).getByText('No user has this login')).toBeInTheDocument();
    expect(within(screen.getByText('Rate limited').closest('tr')).getByText('Not signed in')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Filter by event' }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Sign-in failed' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/admin/security-events?kind=login_failed'))).toBe(true));
  });

  it('words an event from its detail', () => {
    expect(eventSummary({ detail: { reason: 'wrong_password' } })).toBe('Wrong password');
    expect(eventSummary({ detail: { failed_logins: 5 } })).toBe('Locked after 5 failed sign-ins');
    expect(eventSummary({ detail: { message: 'This covers every client, and your access is limited to some of them' } })).toBe('This covers every client, and your access is limited to some of them');
    expect(eventSummary({ detail: null })).toBe('—');
  });
});
