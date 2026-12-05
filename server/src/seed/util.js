// Small helpers shared by the seeder: bulk inserts, an in-process API client, rounding, logging.

import { startSession } from '../auth.js';
import { addDays, isWeekend } from '../lib/dates.js';
import { protectRow } from '../lib/sensitive.js';

/** Insert many rows with multi-row VALUES. Returns the inserted rows (`returning`) in input order. */
export async function bulkInsert(db, table, columns, rows, { returning = 'id', casts = {} } = {}) {
  const out = [];
  if (!rows.length) return out;
  const perChunk = Math.max(1, Math.floor(30000 / columns.length));
  for (let i = 0; i < rows.length; i += perChunk) {
    const chunk = rows.slice(i, i + perChunk);
    const params = [];
    const tuples = chunk.map((row) => `(${columns.map((c) => {
      const v = row[c];
      params.push(v === undefined ? null : (v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) ? JSON.stringify(v) : v));
      return `$${params.length}${casts[c] ? `::${casts[c]}` : ''}`;
    }).join(', ')})`);
    const sql = `insert into ${table} (${columns.map((c) => `"${c}"`).join(', ')}) values ${tuples.join(', ')}${returning ? ` returning ${returning}` : ''}`;
    const res = await db.query(sql, params);
    if (returning) out.push(...res.rows);
  }
  return out;
}

/** Insert objects that all have the same keys; returns them with `id` filled in. */
export async function insertAll(db, table, objects, extra = {}) {
  if (!objects.length) return [];
  // Encrypted columns (tax ids, bank account numbers...) are encrypted here as they are everywhere else.
  const prepared = objects.map((o) => protectRow(table, { ...o, ...extra }));
  const columns = Object.keys(prepared[0]);
  const rows = await bulkInsert(db, table, columns, prepared);
  return objects.map((o, i) => ({ ...o, id: rows[i].id }));
}

/** Round a JS number to 2 decimals and return it as a decimal string. */
export const r2 = (n) => (Math.round((n + Number.EPSILON) * 100) / 100).toFixed(2);
export const num2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
export const pad = (n, width) => String(n).padStart(width, '0');
export const inr = (n) => Math.round(n).toLocaleString('en-IN');

/** Weekdays from `from` to `to` that are not in the `holidays` set. */
export function businessDays(from, to, holidays = new Set()) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (!isWeekend(d) && !holidays.has(d)) out.push(d);
  return out;
}

/**
 * The real application served on a local port, so the seeder can go through the same routes (validation,
 * maker-checker, role checks) the screens use. `as(user)` returns { get, post, put, delete }; `login(name, password)` signs in.
 */
export async function startApi(app) {
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  // One session per user row, started without a password the way a sign-in would. Keyed by the row itself, so
  // that a run after --reset (new rows, sessions gone) starts new ones.
  const tokens = new WeakMap();
  const tokenOf = (user) => {
    if (!tokens.has(user)) tokens.set(user, startSession(user));
    return tokens.get(user);
  };
  const call = (user, method) => async (path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${await tokenOf(user)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const e = data?.error;
      const details = e?.details?.length ? ` (${e.details.map((d) => `${d.path}: ${d.message}`).join('; ')})` : '';
      const err = new Error(`${method.toUpperCase()} ${path} -> ${res.status}: ${e?.message ?? text}${details}`);
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data;
  };
  /** A sign-in attempt through the real route. Returns the HTTP status (200, or 401 for a wrong login or password). */
  const login = async (loginName, password) => (await fetch(`${base}/auth/login`, {
    method: 'post', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login: loginName, password }),
  })).status;
  return {
    login,
    as: (user) => ({ get: call(user, 'get'), post: call(user, 'post'), put: call(user, 'put'), delete: call(user, 'delete') }),
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

/**
 * An action that needs a second approver (lib/secondApproval.js), through its route: `maker` asks, `checker`
 * approves. Returns what the action returned. `body` must carry a `reason`.
 */
export async function askAndApprove(S, maker, checker, path, body) {
  const asked = await S.api.as(maker).post(path, body);
  if (!asked?.pending_approval) return asked; // the firm setting is off: done at once
  return (await S.api.as(checker).post(`/action-requests/${asked.action_request.id}/approve`)).result;
}

/** Run an optional part of the seed; a failure is recorded as a note instead of stopping the run. */
export async function optional(S, label, fn) {
  try {
    return await fn();
  } catch (err) {
    S.problems.push(`${label}: ${err.message}`);
    S.log(`  ! ${label} skipped: ${err.message}`);
    return null;
  }
}
