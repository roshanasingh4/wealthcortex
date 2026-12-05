// The only place the frontend talks to the server.
//
//   api.get('/brokers', { q: 'abc', page: 1 })
//   api.post('/brokers', { code: 'B1', name: 'Example broker' })
//   api.put('/brokers/12', body)
//   api.del('/brokers/12')
//   download('/reports/holdings/export', { format: 'xlsx', ...coverage.params })
//
// Paths are relative to /api. Every failure is thrown as an ApiError.

import { noteForbidden, resetAccess } from './access.js';

const TOKEN_KEY = 'wc_token';
const BASE = '/api';

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = Array.isArray(details) ? details : [];
    /** Seconds the server asked us to wait (429 `Retry-After`), or null. */
    this.retryAfter = null;
  }
}

// The session token is held in memory and mirrored to sessionStorage, never localStorage:
// it survives a reload of this tab, is gone when the tab or the browser closes, and is not
// shared with other tabs (each tab signs in on its own). See "Where the session token lives"
// in web/README.md for the trade-off.
let memoryToken = null;
let restored = false;

function tabStore() {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function restoreToken() {
  restored = true;
  try {
    // Earlier builds kept the token in localStorage; never leave one behind.
    window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Storage is unavailable; nothing to remove.
  }
  try {
    const store = tabStore();
    memoryToken = (store && store.getItem(TOKEN_KEY)) || null;
  } catch {
    memoryToken = null;
  }
}

export function getToken() {
  if (!restored) restoreToken();
  return memoryToken;
}

export function setToken(token) {
  if (!restored) restoreToken();
  // What was learnt about one session's access says nothing about the next one.
  if (!token) resetAccess();
  memoryToken = token || null;
  try {
    const store = tabStore();
    if (!store) return;
    if (memoryToken) store.setItem(TOKEN_KEY, memoryToken);
    else store.removeItem(TOKEN_KEY);
  } catch {
    // Storage can be unavailable (private mode); the session then lasts until reload.
  }
}

export function clearToken() {
  setToken(null);
}

// Calls that are part of signing in: the password, the second step, single sign-on.
const SIGN_IN_PATHS = ['/auth/login', '/auth/mfa/verify', '/auth/sso/'];

/**
 * Ends the current session on the server, so that the token stops working there and not only in this tab.
 * Call it before clearToken(). It never throws and its answer is not waited for: signing out must work
 * offline too, and a session the server has already ended needs no further handling.
 */
export function endSessionOnServer() {
  const token = getToken();
  if (!token) return;
  try {
    fetch(`${BASE}/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, keepalive: true }).catch(() => {});
  } catch {
    // No network layer at all (very old browser, test without fetch): the tab still signs out.
  }
}

// What to do when the server says the session is no longer valid. The default is a
// full navigation to /login; AuthProvider replaces it with a softer in-app redirect.
let onUnauthorized = () => {
  if (window.location.pathname !== '/login') window.location.assign('/login');
};

export function setUnauthorizedHandler(fn) {
  const previous = onUnauthorized;
  onUnauthorized = fn;
  return () => {
    onUnauthorized = previous;
  };
}

/**
 * Builds a query string (with leading "?") from an object. Skips undefined, null
 * and empty strings; repeats the key for arrays; booleans become "true"/"false".
 */
export function qs(params) {
  if (!params) return '';
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null && item !== '') search.append(key, String(item));
      }
    } else {
      search.append(key, String(value));
    }
  }
  const out = search.toString();
  return out ? `?${out}` : '';
}

function url(path, params) {
  const full = path.startsWith(`${BASE}/`) || path === BASE ? path : `${BASE}${path.startsWith('/') ? '' : '/'}${path}`;
  return full + qs(params);
}

const FALLBACK_MESSAGES = {
  400: 'The server could not read this request. Check the values and try again.',
  401: 'Your session has ended. Sign in again.',
  403: 'Your role does not allow this action. Ask an administrator for access.',
  404: 'This record was not found. It may have been deleted.',
  409: 'This conflicts with an existing record. Reload and check for duplicates.',
  422: 'This breaks a business rule. Check the values and try again.',
  429: 'Too many attempts. Wait a few minutes and try again.',
};

async function toApiError(response) {
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  const err = payload && payload.error;
  const message =
    (err && err.message) ||
    FALLBACK_MESSAGES[response.status] ||
    `The server returned an error (${response.status}). Try again; if it keeps failing, tell an administrator.`;
  const error = new ApiError(response.status, (err && err.code) || 'http_error', message, err && err.details);
  if (response.status === 429) error.retryAfter = retryAfterSeconds(response);
  return error;
}

/** The `Retry-After` header as whole seconds (it may be a number of seconds or an HTTP date), or null. */
function retryAfterSeconds(response) {
  const raw = response.headers && response.headers.get && response.headers.get('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds > 0 ? Math.ceil(seconds) : null;
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return null;
  const wait = Math.ceil((at - Date.now()) / 1000);
  return wait > 0 ? wait : null;
}

async function send(method, path, { params, body, signal } = {}) {
  const headers = { Accept: 'application/json' };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const init = { method, headers, signal };
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    // The browser sets the multipart content type and its boundary.
    init.body = body;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(url(path, params), init);
  } catch (cause) {
    if (cause && cause.name === 'AbortError') throw cause;
    throw new ApiError(0, 'network', 'Could not reach the server. Check your connection and try again.');
  }

  if (!response.ok) {
    const error = await toApiError(response);
    // A 401 from a sign-in call itself means wrong credentials or a wrong code, not an expired session.
    if (response.status === 401 && !SIGN_IN_PATHS.some((p) => path.includes(p))) {
      clearToken();
      onUnauthorized();
    }
    // "Set up two-step sign-in first" says nothing about what the user's role allows.
    if (response.status === 403 && error.code !== 'mfa_setup_required') noteForbidden(error.message);
    throw error;
  }
  return response;
}

async function request(method, path, options) {
  const response = await send(method, path, options);
  if (response.status === 204) return null;
  const type = (response.headers && response.headers.get('content-type')) || '';
  if (!type.includes('json')) return null;
  return response.json();
}

export const api = {
  /** GET. Second argument is the query object; third may carry `{ signal }`. */
  get: (path, params, options) => request('GET', path, { ...options, params }),
  post: (path, body, options) => request('POST', path, { ...options, body }),
  put: (path, body, options) => request('PUT', path, { ...options, body }),
  del: (path, options) => request('DELETE', path, options),
  /** POST multipart/form-data. `form` is a FormData holding the file and any other fields. */
  upload: (path, form, options) => request('POST', path, { ...options, body: form }),
};

/** Lookup rows for pickers: always resolves to `[{ id, label }]`. */
export async function lookup(resource, q, extra, options) {
  const data = await api.get(`/${resource}`, { ...extra, lookup: 1, q }, options);
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.rows)) return data.rows;
  return [];
}

function filenameFrom(response, fallback) {
  const header = (response.headers && response.headers.get('content-disposition')) || '';
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      // fall through to the plain form
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain ? plain[1].trim() : fallback;
}

/**
 * Fetches a file with the user's token and hands it to the browser to save.
 * Resolves to `{ filename, blob }`. Pass `{ save: false }` to only fetch.
 */
export async function download(path, params, { filename, save = true, signal } = {}) {
  const response = await send('GET', path, { params, signal });
  const blob = await response.blob();
  const name = filenameFrom(response, filename || path.split('/').filter(Boolean).pop() || 'download');
  if (save) {
    const href = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = href;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  }
  return { filename: name, blob };
}

/** Turns an ApiError's `details` into `{ [path]: message }` for forms. */
export function fieldErrors(error) {
  const out = {};
  if (error && Array.isArray(error.details)) {
    for (const item of error.details) {
      if (item && item.path != null && out[item.path] === undefined) out[String(item.path)] = item.message;
    }
  }
  return out;
}

/** A sentence fit to show a user for any thrown value. */
export function errorMessage(error) {
  if (error instanceof ApiError) return error.message;
  if (error && error.message) return error.message;
  return 'Something went wrong. Try again.';
}
