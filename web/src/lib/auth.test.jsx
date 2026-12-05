import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { api, getToken, setToken } from './api.js';
import { AuthProvider, takeSsoReturn, useAuth } from './auth.jsx';
import { mockFetch } from '../test/helpers.jsx';

let auth;
function Probe() {
  auth = useAuth();
  return <p data-testid="who">{auth.status}:{auth.user ? auth.user.login : '-'}:{auth.ended || '-'}</p>;
}
const mount = () => render(
  <QueryClientProvider client={new QueryClient()}>
    <AuthProvider>
      <Probe />
    </AuthProvider>
  </QueryClientProvider>,
);
const who = () => screen.getByTestId('who').textContent;
const user = { id: 3, login: 'asha', name: 'Asha', roles: ['operations'], mfa_enabled: false, mfa_setup_required: false };
const calls = (fetchMock, path) => fetchMock.mock.calls.filter(([url]) => String(url).split('?')[0] === path);

afterEach(() => vi.unstubAllGlobals());

describe('AuthProvider', () => {
  it('signs in with a password alone when no second step is needed', async () => {
    mockFetch({ 'POST /api/auth/login': { token: 'tok-1', user } });
    mount();
    expect(who()).toBe('anon:-:-');
    let result;
    await act(async () => { result = await auth.login('asha', 'pw'); });
    expect(result).toEqual(user);
    expect(getToken()).toBe('tok-1');
    expect(who()).toBe('authed:asha:-');
  });

  it('holds back until the code is given when two-step sign-in is on', async () => {
    const fetchMock = mockFetch({
      'POST /api/auth/login': { mfa_required: true, challenge: 'chal-1' },
      'POST /api/auth/mfa/verify': (url, init) => (JSON.parse(init.body).code === '123456' ? { token: 'tok-2', user: { ...user, mfa_enabled: true } } : [401, { error: { code: 'invalid_code', message: 'That code is not right' } }]),
    });
    mount();
    let result;
    await act(async () => { result = await auth.login('asha', 'pw'); });
    expect(result).toEqual({ mfaRequired: true, challenge: 'chal-1' });
    expect(getToken()).toBeNull();
    expect(who()).toBe('anon:-:-');

    // a wrong code is an error to show, not an expired session
    await act(async () => { await expect(auth.verifyCode('chal-1', '000000')).rejects.toMatchObject({ status: 401, code: 'invalid_code' }); });
    expect(who()).toBe('anon:-:-');

    await act(async () => { await auth.verifyCode('chal-1', '123456'); });
    expect(JSON.parse(calls(fetchMock, '/api/auth/mfa/verify')[1][1].body)).toEqual({ challenge: 'chal-1', code: '123456' });
    expect(getToken()).toBe('tok-2');
    expect(who()).toBe('authed:asha:-');
  });

  it('signs out on the server as well as in the tab', async () => {
    setToken('tok-3');
    const fetchMock = mockFetch({ 'GET /api/auth/me': user, 'POST /api/auth/logout': [204, null] });
    mount();
    await waitFor(() => expect(who()).toBe('authed:asha:-'));
    act(() => auth.logout());
    expect(who()).toBe('anon:-:logout');
    expect(getToken()).toBeNull();
    const [[, init]] = calls(fetchMock, '/api/auth/logout');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization, 'the token being ended, read before it was cleared').toBe('Bearer tok-3');
  });

  it('still signs out in the tab when the server cannot be reached', async () => {
    setToken('tok-4');
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).endsWith('/auth/me')) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => user };
      throw new TypeError('offline');
    }));
    mount();
    await waitFor(() => expect(who()).toBe('authed:asha:-'));
    act(() => auth.logout());
    expect(who()).toBe('anon:-:logout');
    expect(getToken()).toBeNull();
  });

  it('single sign-on: keeps a key in this tab, leaves for the provider, and trades the code on the way back', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    const fetchMock = mockFetch({
      'POST /api/auth/sso/start': { url: 'https://login.example.com/authorize?state=abc', browser_key: 'browser-key-1' },
      'POST /api/auth/sso/exchange': { token: 'tok-5', user },
    });
    mount();
    await act(async () => { await auth.startSso('/reports?x=1'); });
    expect(assign).toHaveBeenCalledWith('https://login.example.com/authorize?state=abc');
    expect(window.sessionStorage.getItem('wc_sso_key')).toBe('browser-key-1');
    expect(window.localStorage.length, 'nothing in storage shared between tabs').toBe(0);
    expect(takeSsoReturn()).toBe('/reports?x=1');
    expect(takeSsoReturn(), 'read once').toBe('');

    await act(async () => { await auth.completeSso('one-time-code'); });
    expect(JSON.parse(calls(fetchMock, '/api/auth/sso/exchange')[0][1].body)).toEqual({ code: 'one-time-code', browser_key: 'browser-key-1' });
    expect(window.sessionStorage.getItem('wc_sso_key'), 'the key is used once').toBeNull();
    expect(getToken()).toBe('tok-5');
    expect(who()).toBe('authed:asha:-');
  });

  it('refresh reads the user again', async () => {
    setToken('tok-6');
    let pending = true;
    mockFetch({ 'GET /api/auth/me': () => ({ ...user, mfa_setup_required: pending }) });
    mount();
    await waitFor(() => expect(auth.user && auth.user.mfa_setup_required).toBe(true));
    pending = false;
    await act(async () => { await auth.refresh(); });
    expect(auth.user.mfa_setup_required).toBe(false);
  });
});

describe('api and sessions', () => {
  it('a refusal to set up two-step sign-in first is not remembered as a missing permission', async () => {
    setToken('tok-7');
    mockFetch({ 'GET /api/brokers': [403, { error: { code: 'mfa_setup_required', message: 'Set up two-step sign-in to continue' } }] });
    await expect(api.get('/brokers')).rejects.toMatchObject({ status: 403, code: 'mfa_setup_required' });
    expect(getToken(), 'still signed in').toBe('tok-7');
  });
});
