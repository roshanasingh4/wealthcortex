import { describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AuthContext } from '../lib/auth.jsx';
import { Login, waitText } from './Login.jsx';

function Where() {
  const location = useLocation();
  return <p data-testid="where">{location.pathname + location.search}</p>;
}

function at(route, auth) {
  const value = { user: null, status: 'anon', ended: null, login: vi.fn(), logout: vi.fn(), ...auth };
  return render(
    <AuthContext.Provider value={value}>
      <MemoryRouter initialEntries={[route]}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </AuthContext.Provider>,
  );
}

describe('Login', () => {
  it('returns a signed-in user to the page named by return_to', () => {
    at(`/login?return_to=${encodeURIComponent('/clients/accounts/4?tab=fees')}`, { status: 'authed', user: { id: 1 } });
    expect(screen.getByTestId('where')).toHaveTextContent('/clients/accounts/4?tab=fees');
  });

  it('goes home instead of following a return_to that leaves the app', () => {
    for (const bad of ['https://example.com/x', '//example.com', '/\\example.com', '/%2F%2Fexample.com', '/%5Cexample.com', '%2F%2Fexample.com', 'javascript:alert(1)']) {
      const view = at(`/login?return_to=${encodeURIComponent(bad)}`, { status: 'authed', user: { id: 1 } });
      expect(screen.getByTestId('where').textContent).toBe('/');
      view.unmount();
    }
  });

  it('says the user will be brought back, and signs in with what was typed', async () => {
    const login = vi.fn().mockResolvedValue({ id: 1 });
    at('/login?return_to=%2Freports', { login });
    expect(screen.getByText('Sign in again and you will be back on the page you were on.')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Login'), 'ops');
    await userEvent.type(screen.getByLabelText('Password'), 'not-a-real-password');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(login).toHaveBeenCalledWith('ops', 'not-a-real-password');
  });

  it('asks for both fields before calling the server', async () => {
    const login = vi.fn();
    at('/login', { login });
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter both your login and your password.');
    expect(login).not.toHaveBeenCalled();
  });

  it('shows the message the server sends for a refused sign-in', async () => {
    const login = vi.fn().mockRejectedValue(Object.assign(new Error('Login or password is incorrect. After 5 failed attempts a user is locked for 15 minutes'), { status: 401, code: 'invalid_login' }));
    at('/login', { login });
    await userEvent.type(screen.getByLabelText('Login'), 'ops');
    await userEvent.type(screen.getByLabelText('Password'), 'not-a-real-password');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Login or password is incorrect. After 5 failed attempts a user is locked for 15 minutes.');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled();
  });

  it('counts down a rate limit with the button disabled until it is over', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const login = vi.fn().mockRejectedValue(Object.assign(new Error('Too many attempts. Wait a few minutes and try again'), { status: 429, code: 'rate_limited', retryAfter: 90 }));
      at('/login', { login });
      await user.type(screen.getByLabelText('Login'), 'ops');
      await user.type(screen.getByLabelText('Password'), 'not-a-real-password');
      await user.click(screen.getByRole('button', { name: 'Sign in' }));
      expect(await screen.findByText('Too many attempts. Try again in 2 minutes.', { selector: '[aria-hidden]' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Sign in' })).toBeDisabled();
      await act(async () => {
        vi.advanceTimersByTime(45_000);
      });
      expect(screen.getByText('Too many attempts. Try again in 45 seconds.', { selector: '[aria-hidden]' })).toBeInTheDocument();
      await act(async () => {
        vi.advanceTimersByTime(46_000);
      });
      expect(screen.queryByText(/Too many attempts/, { selector: '[aria-hidden]' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled();
      expect(login).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('words a wait in seconds up to a minute, then whole minutes', () => {
    expect(waitText(1)).toBe('1 second');
    expect(waitText(45)).toBe('45 seconds');
    expect(waitText(60)).toBe('60 seconds');
    expect(waitText(61)).toBe('2 minutes');
    expect(waitText(600)).toBe('10 minutes');
  });
});

describe('Login: second step', () => {
  const typePassword = async () => {
    await userEvent.type(screen.getByLabelText('Login'), 'ops');
    await userEvent.type(screen.getByLabelText('Password'), 'not-a-real-password');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  };

  it('asks for a code after the password when the server says so, and signs in with it', async () => {
    const login = vi.fn().mockResolvedValue({ mfaRequired: true, challenge: 'chal-1' });
    const verifyCode = vi.fn().mockResolvedValue({ id: 1 });
    at('/login', { login, verifyCode });
    await typePassword();
    expect(await screen.findByRole('heading', { name: 'Enter your code' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    const field = screen.getByLabelText('Code');
    expect(field).toHaveAttribute('autocomplete', 'one-time-code');
    expect(field).toHaveAttribute('inputmode', 'numeric');
    await userEvent.type(field, '123 456');
    await userEvent.click(screen.getByRole('button', { name: 'Verify and sign in' }));
    expect(verifyCode).toHaveBeenCalledWith('chal-1', '123 456');
  });

  it('asks for the code before calling the server, and shows what the server says about a wrong one', async () => {
    const login = vi.fn().mockResolvedValue({ mfaRequired: true, challenge: 'chal-1' });
    const verifyCode = vi.fn().mockRejectedValue(Object.assign(new Error('That code is not right. After 5 failed attempts a user is locked for 15 minutes'), { status: 401, code: 'invalid_code' }));
    at('/login', { login, verifyCode });
    await typePassword();
    await userEvent.click(await screen.findByRole('button', { name: 'Verify and sign in' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter the 6-digit code from your authenticator app.');
    expect(verifyCode).not.toHaveBeenCalled();
    await userEvent.type(screen.getByLabelText('Code'), '000000');
    await userEvent.click(screen.getByRole('button', { name: 'Verify and sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That code is not right. After 5 failed attempts a user is locked for 15 minutes.');
    expect(screen.getByLabelText('Code')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Verify and sign in' })).toBeEnabled();
  });

  it('takes a recovery code instead, and lets the user start again', async () => {
    const login = vi.fn().mockResolvedValue({ mfaRequired: true, challenge: 'chal-1' });
    const verifyCode = vi.fn().mockResolvedValue({ id: 1 });
    at('/login', { login, verifyCode });
    await typePassword();
    await userEvent.click(await screen.findByRole('button', { name: 'Use a recovery code' }));
    await userEvent.type(screen.getByLabelText('Recovery code'), 'abcd-efgh-ijkl-mnop');
    await userEvent.click(screen.getByRole('button', { name: 'Verify and sign in' }));
    expect(verifyCode).toHaveBeenCalledWith('chal-1', 'abcd-efgh-ijkl-mnop');
    await userEvent.click(screen.getByRole('button', { name: 'Start again' }));
    expect(screen.getByRole('heading', { name: 'Sign in to WealthCortex' })).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toHaveValue('');
  });

  it('goes back to the password when the code step took too long', async () => {
    const login = vi.fn().mockResolvedValue({ mfaRequired: true, challenge: 'chal-1' });
    const verifyCode = vi.fn().mockRejectedValue(Object.assign(new Error('That took too long. Sign in again'), { status: 401, code: 'challenge_expired' }));
    at('/login', { login, verifyCode });
    await typePassword();
    await userEvent.type(await screen.findByLabelText('Code'), '123456');
    await userEvent.click(screen.getByRole('button', { name: 'Verify and sign in' }));
    expect(await screen.findByRole('heading', { name: 'Sign in to WealthCortex' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('That took too long. Sign in again.');
  });
});

describe('Login: single sign-on', () => {
  const config = (enabled) => vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ sso: { enabled, label: enabled ? 'Sign in with Example ID' : null } }),
  })));

  it('offers it only when the server says it is set up', async () => {
    try {
      config(false);
      const off = at('/login', {});
      await act(async () => {});
      expect(screen.queryByRole('button', { name: /Example ID|single sign-on/i })).not.toBeInTheDocument();
      off.unmount();

      config(true);
      const startSso = vi.fn().mockResolvedValue(undefined);
      at('/login?return_to=%2Freports', { startSso });
      await userEvent.click(await screen.findByRole('button', { name: 'Sign in with Example ID' }));
      expect(startSso).toHaveBeenCalledWith('/reports');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('trades the one-time code from the address for a session and takes it out of the address', async () => {
    const replace = vi.spyOn(window.history, 'replaceState');
    try {
      const completeSso = vi.fn().mockResolvedValue({ id: 1 });
      at('/login#sso_code=one-time-code-1', { completeSso });
      await act(async () => {});
      expect(completeSso).toHaveBeenCalledTimes(1);
      expect(completeSso).toHaveBeenCalledWith('one-time-code-1');
      expect(replace.mock.calls.at(-1).slice(1)).toEqual(['', '/login']);
    } finally {
      replace.mockRestore();
    }
  });

  it('asks for the code as well when single sign-on is followed by a second step', async () => {
    const completeSso = vi.fn().mockResolvedValue({ mfaRequired: true, challenge: 'chal-sso' });
    const verifyCode = vi.fn().mockResolvedValue({ id: 1 });
    at('/login#sso_code=one-time-code-2', { completeSso, verifyCode });
    await userEvent.type(await screen.findByLabelText('Code'), '654321');
    await userEvent.click(screen.getByRole('button', { name: 'Verify and sign in' }));
    expect(verifyCode).toHaveBeenCalledWith('chal-sso', '654321');
  });

  it('says in plain words why single sign-on did not work', async () => {
    const completeSso = vi.fn();
    const cases = {
      no_account: /not linked to a user here\. Ask an administrator/,
      expired: /took too long or was already used/,
      domain: /Use your work account/,
      something_new: /Single sign-on did not work\. Try again/,
    };
    for (const [reason, text] of Object.entries(cases)) {
      const view = at(`/login#sso_error=${reason}`, { completeSso });
      expect(await screen.findByRole('alert')).toHaveTextContent(text);
      view.unmount();
    }
    expect(completeSso).not.toHaveBeenCalled();
  });

  it('shows an expired one-time code as something to try again', async () => {
    const completeSso = vi.fn().mockRejectedValue(Object.assign(new Error('This sign-in has expired. Start again'), { status: 401, code: 'sso_expired' }));
    at('/login#sso_code=stale', { completeSso });
    expect(await screen.findByRole('alert')).toHaveTextContent('That sign-in took too long or was already used. Try again.');
  });
});
