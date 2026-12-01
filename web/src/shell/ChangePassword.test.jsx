import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { getToken, setToken } from '../lib/api.js';
import { Providers, mockFetch } from '../test/helpers.jsx';

const renderWithProviders = (ui, { user } = {}) => render(user ? <Providers user={user}>{ui}</Providers> : <Providers>{ui}</Providers>);
import { ChangePassword } from './ChangePassword.jsx';

const fill = async (current, next, again = next) => {
  await userEvent.type(screen.getByLabelText('Current password'), current);
  await userEvent.type(screen.getByLabelText('New password'), next);
  await userEvent.type(screen.getByLabelText('New password again'), again);
  await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
};

describe('ChangePassword', () => {
  it('keeps the user signed in with the token the server returns', async () => {
    setToken('old-token');
    const onClose = vi.fn();
    const fetchMock = mockFetch({ 'POST /api/auth/change-password': { token: 'new-token' } });
    renderWithProviders(<ChangePassword open onClose={onClose} />);
    expect(screen.getByText(/At least 10 characters \(14 for administrators\)/)).toBeInTheDocument();
    await fill('not-a-real-old-one', 'not-a-real-new-one');
    expect(await screen.findByText('Password changed')).toBeInTheDocument();
    expect(getToken()).toBe('new-token');
    expect(onClose).toHaveBeenCalled();
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers.Authorization).toBe('Bearer old-token');
    expect(JSON.parse(init.body)).toEqual({ current_password: 'not-a-real-old-one', new_password: 'not-a-real-new-one' });
  });

  it('does not judge the length itself and shows the server field error', async () => {
    setToken('old-token');
    const fetchMock = mockFetch({
      'POST /api/auth/change-password': [400, { error: { code: 'validation', message: 'Use at least 14 characters', details: [{ path: 'new_password', message: 'Use at least 14 characters' }] } }],
    });
    renderWithProviders(<ChangePassword open onClose={() => {}} />, { user: { id: 1, login: 'admin', name: 'Admin', roles: ['admin'] } });
    expect(screen.getByText(/At least 14 characters/)).toBeInTheDocument();
    await fill('x', 'short');
    expect(await screen.findByText('Use at least 14 characters')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getToken()).toBe('old-token');
  });

  it('asks for matching passwords before calling the server', async () => {
    const fetchMock = mockFetch({});
    renderWithProviders(<ChangePassword open onClose={() => {}} />);
    await fill('x', 'not-a-real-new-one', 'something-else');
    expect(screen.getByText('This does not match the new password.')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
