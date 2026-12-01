import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { resetAccess } from './access.js';
import { api, clearToken, getToken, setToken, setUnauthorizedHandler } from './api.js';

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

/**
 * Holds the signed-in user. `status` is 'loading' while an existing token is being
 * checked, then 'authed' or 'anon'. `ended` says why a session that was open is not any
 * more: 'expired' (the server refused the token) or 'logout' (the user signed out); null
 * otherwise. The router uses it to bring the user back to their page after an expiry.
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

  const login = useCallback(
    async (loginName, password) => {
      const data = await api.post('/auth/login', { login: loginName, password });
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

  const logout = useCallback(() => {
    clearToken();
    queryClient.clear();
    setEnded('logout');
    setUser(null);
    setStatus('anon');
  }, [queryClient]);

  const value = useMemo(() => ({ user, status, ended, login, logout }), [user, status, ended, login, logout]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** `{ user, status, ended, login(login, password), logout() }` */
export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside <AuthProvider>.');
  return value;
}
