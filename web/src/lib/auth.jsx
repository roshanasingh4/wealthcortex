import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { resetAccess } from './access.js';
import { api, clearToken, endSessionOnServer, getToken, setToken, setUnauthorizedHandler } from './api.js';

export const AuthContext = createContext(null);

/**
 * True when the user holds at least one of the given roles.
 *   hasRole(user, 'admin', 'operations')   hasRole(user, resource.writeRoles)
 */
export function hasRole(user, ...roles) {
  const wanted = roles.flat().filter(Boolean);
  if (!user || !Array.isArray(user.roles)) return false;
  return wanted.some((role) => user.roles.includes(role));
}

// Single sign-on leaves the app for the provider and comes back: these survive the round trip in this tab only.
const SSO_KEY = 'wc_sso_key';
const SSO_RETURN = 'wc_sso_return';

function tabStore() {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** The page the user wanted before single sign-on took them away, once; '' when there is none. */
export function takeSsoReturn() {
  const store = tabStore();
  if (!store) return '';
  try {
    const value = store.getItem(SSO_RETURN) || '';
    store.removeItem(SSO_RETURN);
    return value;
  } catch {
    return '';
  }
}

/**
 * Holds the signed-in user. `status` is 'loading' while an existing token is being
 * checked, then 'authed' or 'anon'. `ended` says why a session that was open is not any
 * more: 'expired' (the server refused the token) or 'logout' (the user signed out); null
 * otherwise. The router uses it to bring the user back to their page after an expiry.
 *
 * Signing in can take two steps. `login` resolves to the user, or to
 * `{ mfaRequired: true, challenge }` when a code is needed: pass both to `verifyCode`.
 * A user whose role requires two-step sign-in and who has not set it up is signed in with
 * `user.mfa_setup_required` true and can reach nothing else until they have (see App.jsx).
 */
export function AuthProvider({ children }) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState(null);
  const [status, setStatus] = useState(() => (getToken() ? 'loading' : 'anon'));
  const [ended, setEnded] = useState(null);
  const statusRef = useRef(status);
  statusRef.current = status;

  useEffect(() => {
    // When any call returns 401, drop the session; the router then shows /login.
    return setUnauthorizedHandler(() => {
      setUser(null);
      // Only a session that was open can expire; a stale token at start-up is just "not signed in".
      if (statusRef.current === 'authed') setEnded('expired');
      setStatus('anon');
      queryClient.clear();
    });
  }, [queryClient]);

  useEffect(() => {
    if (!getToken()) return undefined;
    let cancelled = false;
    api
      .get('/auth/me')
      .then((data) => {
        if (cancelled) return;
        setUser(data && data.user ? data.user : data);
        setStatus('authed');
      })
      .catch(() => {
        if (cancelled) return;
        clearToken();
        setUser(null);
        setStatus('anon');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /** The answer of a sign-in step: a session, or the news that a code is needed first. */
  const settle = useCallback(
    (data) => {
      if (data && data.mfa_required) return { mfaRequired: true, challenge: data.challenge };
      resetAccess();
      setToken(data.token);
      queryClient.clear();
      setEnded(null);
      setUser(data.user);
      setStatus('authed');
      return data.user;
    },
    [queryClient],
  );

  const login = useCallback(async (loginName, password) => settle(await api.post('/auth/login', { login: loginName, password })), [settle]);

  /** Second step: the challenge from `login` and a code from the app (or a recovery code). */
  const verifyCode = useCallback(async (challenge, code) => settle(await api.post('/auth/mfa/verify', { challenge, code })), [settle]);

  /** Leave for the identity provider. `returnTo` is where to land after coming back. */
  const startSso = useCallback(async (returnTo) => {
    const data = await api.post('/auth/sso/start', {});
    const store = tabStore();
    try {
      if (store) {
        store.setItem(SSO_KEY, data.browser_key);
        if (returnTo) store.setItem(SSO_RETURN, returnTo);
        else store.removeItem(SSO_RETURN);
      }
    } catch {
      // Without tab storage the key cannot survive the round trip, and the exchange will be refused.
    }
    window.location.assign(data.url);
  }, []);

  /** Back from the provider with a one-time code: trade it (and this tab's key) for a session. */
  const completeSso = useCallback(
    async (code) => {
      const store = tabStore();
      let key = '';
      try {
        key = (store && store.getItem(SSO_KEY)) || '';
        if (store) store.removeItem(SSO_KEY);
      } catch {
        key = '';
      }
      return settle(await api.post('/auth/sso/exchange', { code, browser_key: key || 'missing' }));
    },
    [settle],
  );

  /** Read the user again (after setting up two-step sign-in, for instance). */
  const refresh = useCallback(async () => {
    const data = await api.get('/auth/me');
    setUser(data);
    return data;
  }, []);

  const logout = useCallback(() => {
    // The server ends the session; the tab forgets the token whether or not the server could be reached.
    endSessionOnServer();
    clearToken();
    queryClient.clear();
    setEnded('logout');
    setUser(null);
    setStatus('anon');
  }, [queryClient]);

  const value = useMemo(
    () => ({ user, status, ended, login, verifyCode, startSso, completeSso, refresh, logout }),
    [user, status, ended, login, verifyCode, startSso, completeSso, refresh, logout],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** `{ user, status, ended, login(login, password), verifyCode(challenge, code), startSso(returnTo), completeSso(code), refresh(), logout() }` */
export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside <AuthProvider>.');
  return value;
}
