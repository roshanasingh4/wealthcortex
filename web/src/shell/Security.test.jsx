import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../test/helpers.jsx';
import { Security } from './Security.jsx';

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const now = new Date().toISOString();
const sessions = {
  rows: [
    { id: 'aaaaaaaa-0000-4000-8000-000000000001', created_at: now, last_seen_at: now, expires_at: now, ip: '203.0.113.7', user_agent: CHROME, method: 'password', current: true },
    { id: 'aaaaaaaa-0000-4000-8000-000000000002', created_at: now, last_seen_at: now, expires_at: now, ip: '198.51.100.9', user_agent: PHONE, method: 'sso', current: false },
  ],
};
const me = { id: 7, login: 'ops', name: 'Test operator', roles: ['operations'], session: { id: sessions.rows[0].id, method: 'password' } };
const off = { enabled: false, enabled_at: null, recovery_codes_left: 0, required: false };
const on = { enabled: true, enabled_at: '2026-03-12T08:35:00Z', recovery_codes_left: 7, required: false };
const sent = (fetchMock, method, path) => fetchMock.mock.calls.filter(([url, init]) => String(url).split('?')[0] === path && (init?.method || 'GET') === method);

function show(routes, auth) {
  const fetchMock = mockFetch({ 'GET /api/auth/me': me, 'GET /api/auth/sessions': sessions, 'GET /api/auth/mfa': off, ...routes });
  const view = render(<Providers {...auth}><Security /></Providers>);
  return { fetchMock, ...view };
}

afterEach(() => vi.unstubAllGlobals());

describe('Security: signed-in devices', () => {
  it('lists where the login is in use, marks this device, and signs another one out', async () => {
    const { fetchMock } = show({ 'DELETE /api/auth/sessions/aaaaaaaa-0000-4000-8000-000000000002': [204, null] });
    const mine = (await screen.findByText('Chrome on macOS')).closest('tr');
    expect(within(mine).getByText('This device')).toBeInTheDocument();
    expect(within(mine).getByText('Now')).toBeInTheDocument();
    expect(within(mine).queryByRole('button', { name: /Sign out/ })).not.toBeInTheDocument();
    const phone = screen.getByText('Safari on iPhone').closest('tr');
    expect(within(phone).getByText('Single sign-on')).toBeInTheDocument();
    expect(within(phone).getByText('198.51.100.9')).toBeInTheDocument();

    await userEvent.click(within(phone).getByRole('button', { name: 'Sign out Safari on iPhone' }));
    expect(await screen.findByText('Signed out on that device')).toBeInTheDocument();
    expect(sent(fetchMock, 'DELETE', '/api/auth/sessions/aaaaaaaa-0000-4000-8000-000000000002')).toHaveLength(1);
    await waitFor(() => expect(sent(fetchMock, 'GET', '/api/auth/sessions').length).toBeGreaterThan(1));
  });

  it('signs out everywhere only after asking, then signs this tab out too', async () => {
    const { fetchMock } = show({ 'POST /api/auth/logout-all': [204, null] });
    await screen.findByText('Chrome on macOS');
    await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('this one included');
    expect(sent(fetchMock, 'POST', '/api/auth/logout-all')).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign out everywhere' }));
    await waitFor(() => expect(sent(fetchMock, 'POST', '/api/auth/logout-all')).toHaveLength(1));
  });
});

describe('Security: two-step sign-in', () => {
  it('offers to set it up when it is off, and says when the role requires it', async () => {
    show({ 'GET /api/auth/mfa': { ...off, required: true } });
    expect(await screen.findByText('Required for your role')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Set up' }));
    expect(within(screen.getByRole('dialog')).getByLabelText('Your password')).toBeInTheDocument();
  });

  it('when on: shows the codes left, makes new ones with password and code, and shows them once', async () => {
    const codes = Array.from({ length: 10 }, (_, i) => `QQQQ-RRRR-SSSS-TTT${i}`);
    const { fetchMock } = show({
      'GET /api/auth/mfa': on,
      'POST /api/auth/mfa/recovery-codes': (url, init) => (JSON.parse(init.body).code === '123456' ? { recovery_codes: codes } : [400, { error: { code: 'validation', message: 'That code is not right', details: [{ path: 'code', message: 'Not the current code' }] } }]),
    });
    expect(await screen.findByText(/7 of 10 left/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'New recovery codes' }));
    let dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make new codes' }));
    expect(within(dialog).getByText('Enter your password.')).toBeInTheDocument();
    expect(sent(fetchMock, 'POST', '/api/auth/mfa/recovery-codes')).toHaveLength(0);
    await userEvent.type(within(dialog).getByLabelText('Your password'), 'not-a-real-password');
    await userEvent.type(within(dialog).getByLabelText('Code'), '000000');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make new codes' }));
    expect(await within(dialog).findByText('That code is not right. Enter the newest code from your app.')).toBeInTheDocument();
    await userEvent.clear(within(dialog).getByLabelText('Code'));
    await userEvent.type(within(dialog).getByLabelText('Code'), '123456');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make new codes' }));
    dialog = await screen.findByRole('dialog', { name: 'Your new recovery codes' });
    expect(within(dialog).getByRole('list', { name: 'Recovery codes' })).toHaveTextContent('QQQQ-RRRR-SSSS-TTT9');
    expect(JSON.parse(sent(fetchMock, 'POST', '/api/auth/mfa/recovery-codes')[1][1].body)).toEqual({ password: 'not-a-real-password', code: '123456' });
  });

  it('turns off with password and code, and cannot be turned off while the role requires it', async () => {
    const required = show({ 'GET /api/auth/mfa': { ...on, required: true } });
    expect(await screen.findByText(/Your role requires two-step sign-in, so it cannot be turned off/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Turn off' })).toBeDisabled();
    required.unmount();

    const { fetchMock } = show({ 'GET /api/auth/mfa': on, 'POST /api/auth/mfa/disable': [204, null] });
    await userEvent.click(await screen.findByRole('button', { name: 'Turn off' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Your password'), 'not-a-real-password');
    await userEvent.type(within(dialog).getByLabelText('Code'), '123456');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn off' }));
    expect(await screen.findByText('Two-step sign-in is off')).toBeInTheDocument();
    expect(JSON.parse(sent(fetchMock, 'POST', '/api/auth/mfa/disable')[0][1].body)).toEqual({ password: 'not-a-real-password', code: '123456' });
  });

  it('does not ask a single sign-on user for a password they do not have', async () => {
    show({ 'GET /api/auth/mfa': on, 'GET /api/auth/me': { ...me, session: { id: 'x', method: 'sso' } } });
    await screen.findByText(/7 of 10 left/);
    await waitFor(async () => {
      await userEvent.click(screen.getByRole('button', { name: 'New recovery codes' }));
      expect(within(screen.getByRole('dialog')).queryByLabelText('Your password')).not.toBeInTheDocument();
    });
    expect(within(screen.getByRole('dialog')).getByLabelText('Code')).toBeInTheDocument();
  });
});
