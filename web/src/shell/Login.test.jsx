import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AuthContext } from '../lib/auth.jsx';
import { Login } from './Login.jsx';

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
});
