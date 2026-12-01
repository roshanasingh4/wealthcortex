import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { AuthContext } from '../lib/auth.jsx';
import { CoverageProvider } from '../lib/coverage.jsx';
import { ToastProvider } from '../ui/Toast.jsx';

/** A JSON Response-like object for a mocked fetch. */
export function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
    blob: async () => new Blob([JSON.stringify(body)]),
  };
}

/**
 * Replaces global fetch with a router. `routes` maps "METHOD /api/path" to a
 * response body, a [status, body] pair, or a function (url, init) => either.
 * The query string is ignored when matching. Returns the mock for assertions.
 */
export function mockFetch(routes) {
  const fn = vi.fn(async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const path = String(url).split('?')[0];
    const hit = routes[`${method} ${path}`];
    if (hit === undefined) return jsonResponse({ error: { code: 'not_found', message: `No mock for ${method} ${path}` } }, 404);
    const out = typeof hit === 'function' ? await hit(String(url), init) : hit;
    if (Array.isArray(out) && typeof out[0] === 'number') return jsonResponse(out[1], out[0]);
    return jsonResponse(out);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

export const testUser = { id: 7, login: 'ops', name: 'Test operator', roles: ['operations'] };

/** Wraps children in the providers every page expects. */
export function Providers({ children, route = '/', user = testUser }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const auth = { user, status: user ? 'authed' : 'anon', login: vi.fn(), logout: vi.fn() };
  return (
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={auth}>
        <ToastProvider>
          <CoverageProvider>
            <MemoryRouter initialEntries={[route]}>{children}</MemoryRouter>
          </CoverageProvider>
        </ToastProvider>
      </AuthContext.Provider>
    </QueryClientProvider>
  );
}
