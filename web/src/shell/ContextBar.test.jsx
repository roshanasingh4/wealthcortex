import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../test/helpers.jsx';
import { ContextBar } from './ContextBar.jsx';
import { Rail } from './Rail.jsx';

const context = { name: 'Example Wealth Advisors Private Limited', short_name: 'Example Wealth', base_currency: 'INR', processing_date: '2025-03-31' };

const show = (routes) => {
  const fetchMock = mockFetch({ 'GET /api/meta/resources': [], ...routes });
  render(
    <Providers>
      <Rail />
      <ContextBar />
    </Providers>,
  );
  return fetchMock;
};

afterEach(() => vi.unstubAllGlobals());

describe('firm context in the shell', () => {
  it('shows the firm short name in the rail and the processing date as the latest processed date', async () => {
    const fetchMock = show({ 'GET /api/meta/context': context });
    expect(await screen.findByText('Latest processed, 31 Mar 2025')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /WealthCortex/ })).toHaveTextContent('Example Wealth');
    // One request serves both the rail and the bar.
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/api/meta/context')).toHaveLength(1);
  });

  it('falls back to the plain wording when the context cannot be loaded', async () => {
    show({});
    expect(await screen.findByText('Latest processed')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'WealthCortex' })).toBeInTheDocument();
  });
});

describe('change password', () => {
  const open = async () => {
    // The user row at the foot of the sidebar opens a menu.
    await userEvent.click(screen.getByRole('button', { name: /Test operator/ }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Change password' }));
    return screen.getByRole('dialog', { name: 'Change password' });
  };

  it('checks the two new passwords match before sending', async () => {
    const fetchMock = show({ 'GET /api/meta/context': context });
    const dialog = await open();
    await userEvent.type(within(dialog).getByLabelText('Current password'), 'old-password');
    await userEvent.type(within(dialog).getByLabelText('New password'), 'new-password-1');
    await userEvent.type(within(dialog).getByLabelText('New password again'), 'new-password-2');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change password' }));
    expect(within(dialog).getByText('This does not match the new password.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('shows the server error on the current password, then changes it', async () => {
    let attempts = 0;
    const fetchMock = show({
      'GET /api/meta/context': context,
      'POST /api/auth/change-password': () => (attempts++ ? [204, null] : [400, { error: { code: 'validation', message: 'Current password is incorrect', details: [{ path: 'current_password', message: 'Incorrect' }] } }]),
    });
    const dialog = await open();
    await userEvent.type(within(dialog).getByLabelText('Current password'), 'wrong-password');
    await userEvent.type(within(dialog).getByLabelText('New password'), 'new-password-1');
    await userEvent.type(within(dialog).getByLabelText('New password again'), 'new-password-1');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change password' }));
    expect(await within(dialog).findByText('Incorrect')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Current password')).toBeInvalid();

    await userEvent.clear(within(dialog).getByLabelText('Current password'));
    await userEvent.type(within(dialog).getByLabelText('Current password'), 'old-password');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText('Password changed')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const call = fetchMock.mock.calls.filter(([url]) => String(url) === '/api/auth/change-password').at(-1);
    expect(JSON.parse(call[1].body)).toEqual({ current_password: 'old-password', new_password: 'new-password-1' });
  });
});
