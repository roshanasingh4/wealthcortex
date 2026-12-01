import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, clearToken, download, fieldErrors, getToken, lookup, qs, setToken, setUnauthorizedHandler } from './api.js';
import { jsonResponse } from '../test/helpers.jsx';

let restore;
let unauthorized;

beforeEach(() => {
  unauthorized = vi.fn();
  restore = setUnauthorizedHandler(unauthorized);
});

afterEach(() => {
  restore();
  vi.unstubAllGlobals();
});

function stubFetch(response) {
  const fn = vi.fn(async () => response);
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('qs', () => {
  it('skips blanks and repeats arrays', () => {
    expect(qs({ q: 'abc', page: 1, empty: '', none: null, missing: undefined, active: false, ids: [1, 2] })).toBe('?q=abc&page=1&active=false&ids=1&ids=2');
    expect(qs({})).toBe('');
    expect(qs()).toBe('');
  });

  it('encodes values', () => {
    expect(qs({ q: 'a&b c' })).toBe('?q=a%26b+c');
  });
});

describe('api requests', () => {
  it('prefixes /api, adds the query and the bearer token', async () => {
    setToken('tok-1');
    const fetchMock = stubFetch(jsonResponse({ rows: [], total: 0 }));
    const data = await api.get('/brokers', { q: 'x', page: 2 });
    expect(data).toEqual({ rows: [], total: 0 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/brokers?q=x&page=2');
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer tok-1');
  });

  it('sends JSON bodies', async () => {
    const fetchMock = stubFetch(jsonResponse({ id: 1 }, 201));
    await api.post('/brokers', { code: 'B1' });
    const [, init] = fetchMock.mock.calls[0];
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.body).toBe('{"code":"B1"}');
    expect(init.headers.Authorization).toBeUndefined();
  });

  it('returns null for 204', async () => {
    stubFetch({ ok: true, status: 204, headers: { get: () => null } });
    await expect(api.del('/brokers/3')).resolves.toBeNull();
  });
});

describe('error mapping', () => {
  it('maps the server error envelope onto ApiError', async () => {
    stubFetch(jsonResponse({ error: { code: 'validation', message: 'Check the fields', details: [{ path: 'name', message: 'Required' }] } }, 400));
    const error = await api.post('/brokers', {}).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(400);
    expect(error.code).toBe('validation');
    expect(error.message).toBe('Check the fields');
    expect(error.details).toEqual([{ path: 'name', message: 'Required' }]);
    expect(fieldErrors(error)).toEqual({ name: 'Required' });
  });

  it('falls back to a useful message when the body is not JSON', async () => {
    stubFetch({
      ok: false,
      status: 502,
      headers: { get: () => 'text/html' },
      json: async () => {
        throw new SyntaxError('bad json');
      },
    });
    const error = await api.get('/brokers').catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(502);
    expect(error.code).toBe('http_error');
    expect(error.message).toMatch(/502/);
    expect(error.details).toEqual([]);
  });

  it('reports network failures as status 0', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    const error = await api.get('/brokers').catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(0);
    expect(error.code).toBe('network');
  });

  it('clears the token and calls the unauthorized handler on 401', async () => {
    setToken('stale');
    stubFetch(jsonResponse({ error: { code: 'unauthorized', message: 'Token expired' } }, 401));
    const error = await api.get('/brokers').catch((e) => e);
    expect(error.status).toBe(401);
    expect(getToken()).toBeNull();
    expect(unauthorized).toHaveBeenCalledTimes(1);
  });

  it('does not treat a failed login as an expired session', async () => {
    stubFetch(jsonResponse({ error: { code: 'unauthorized', message: 'Wrong password' } }, 401));
    const error = await api.post('/auth/login', { login: 'a', password: 'b' }).catch((e) => e);
    expect(error.status).toBe(401);
    expect(unauthorized).not.toHaveBeenCalled();
  });
});

describe('session token storage', () => {
  it('keeps the token in memory and this tab\'s sessionStorage, never in localStorage', () => {
    setToken('tok-2');
    expect(getToken()).toBe('tok-2');
    expect(window.sessionStorage.getItem('wc_token')).toBe('tok-2');
    expect(window.localStorage.getItem('wc_token')).toBeNull();
    clearToken();
    expect(getToken()).toBeNull();
    expect(window.sessionStorage.getItem('wc_token')).toBeNull();
  });

  it('still works for this page when storage refuses writes', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    setToken('tok-3');
    expect(getToken()).toBe('tok-3');
    spy.mockRestore();
    clearToken();
  });

  it('restores from sessionStorage after a reload and removes a token an older build left in localStorage', async () => {
    window.sessionStorage.setItem('wc_token', 'tab-token');
    window.localStorage.setItem('wc_token', 'old-shared-token');
    vi.resetModules();
    const fresh = await import('./api.js');
    expect(fresh.getToken()).toBe('tab-token');
    expect(window.localStorage.getItem('wc_token')).toBeNull();
    fresh.clearToken();
  });

  it('carries Retry-After on a 429', async () => {
    stubFetch({
      ok: false,
      status: 429,
      headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? '90' : 'application/json') },
      json: async () => ({ error: { code: 'rate_limited', message: 'Too many attempts. Wait a few minutes and try again' } }),
    });
    const error = await api.post('/auth/login', { login: 'a', password: 'b' }).catch((e) => e);
    expect(error.status).toBe(429);
    expect(error.code).toBe('rate_limited');
    expect(error.retryAfter).toBe(90);
    expect(unauthorized).not.toHaveBeenCalled();
  });
});

describe('lookup', () => {
  it('asks for lookup rows and accepts either response shape', async () => {
    const fetchMock = stubFetch(jsonResponse([{ id: 1, label: 'One' }]));
    await expect(lookup('brokers', 'on')).resolves.toEqual([{ id: 1, label: 'One' }]);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/brokers?lookup=1&q=on');
    stubFetch(jsonResponse({ rows: [{ id: 2, label: 'Two' }] }));
    await expect(lookup('brokers', '')).resolves.toEqual([{ id: 2, label: 'Two' }]);
  });
});

describe('download', () => {
  it('reads the filename from the response and returns the blob', async () => {
    const blob = new Blob(['a,b']);
    const fetchMock = stubFetch({
      ok: true,
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === 'content-disposition' ? 'attachment; filename="holdings.csv"' : null) },
      blob: async () => blob,
    });
    const result = await download('/reports/holdings/export', { format: 'csv' }, { save: false });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/reports/holdings/export?format=csv');
    expect(result).toEqual({ filename: 'holdings.csv', blob });
  });
});
