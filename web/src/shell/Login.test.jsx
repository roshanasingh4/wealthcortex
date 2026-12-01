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
