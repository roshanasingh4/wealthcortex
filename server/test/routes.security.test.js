// Walks every route of the API and checks the rules that must hold for all of them:
// nothing answers without a session, and a viewer can never change state.
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listRoutes } from '../src/lib/routeTable.js';
import { closeDb, getApp, loginAs, resetDb } from './helpers.js';

// Routes open without a session.
const PUBLIC = new Set([
  'GET /api/health', 'POST /api/auth/login',
  // readiness probe: answers ok / not ok and one fixed word, nothing else (lib/health.js)
  'GET /api/ready',
  // second step of signing in (needs the challenge from the first), and what the sign-in page shows
  'POST /api/auth/mfa/verify', 'GET /api/auth/config',
  // single sign-on: start, the provider's redirect, and the one-time code exchange (404 or refusal unless configured)
  'POST /api/auth/sso/start', 'GET /api/auth/sso/callback', 'POST /api/auth/sso/exchange',
]);
// POST routes any signed-in user may call: they act on the caller's own session, or compute an answer and store
// nothing about clients. Adding a route here is a security decision: say why.
const OPEN_WRITES = new Map([
  ['POST /api/auth/logout', 'ends the caller\'s own session'],
  ['POST /api/auth/logout-all', 'ends the caller\'s own sessions'],
  ['DELETE /api/auth/sessions/:id', 'ends one of the caller\'s own sessions; anyone else\'s is a 404'],
  ['POST /api/auth/mfa/setup', 'the caller\'s own two-step sign-in, with their password'],
  ['POST /api/auth/mfa/enable', 'the caller\'s own two-step sign-in, with a code from the new secret'],
  ['POST /api/auth/mfa/recovery-codes', 'the caller\'s own recovery codes, with password and code'],
  ['POST /api/auth/mfa/disable', 'the caller\'s own two-step sign-in, with password and code'],
  ['POST /api/auth/change-password', 'the caller\'s own password, with the current one'],
  ['POST /api/alert-rules/:id/test', 'evaluates a rule over the caller\'s coverage; stores nothing'],
  ['POST /api/constraints/check', 'what-if check over the caller\'s coverage; stores nothing'],
  ['POST /api/fees/example', 'pure calculation on the numbers sent; reads no data'],
  ['POST /api/orders/check', 'pre-trade check over the caller\'s coverage; stores nothing'],
  ['POST /api/reports/:code/run', 'runs a report over the caller\'s coverage (report roles are checked inside)'],
]);

let app; let routes; let viewer;
beforeAll(async () => {
  await resetDb();
  app = await getApp();
  routes = listRoutes(app);
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

const concrete = (path) => path.replace(/:[A-Za-z]+/g, '987654');
const key = (r) => `${r.method} ${r.path}`;

describe('every route', () => {
  it('is listed', () => {
    expect(routes.length).toBeGreaterThan(500);
    expect(new Set(routes.map((r) => r.method))).toEqual(new Set(['GET', 'POST', 'PUT', 'DELETE']));
  });

  it('needs a session, and does not take one from the URL', async () => {
    for (const r of routes.filter((x) => !PUBLIC.has(key(x)))) {
      const res = await request(app)[r.method.toLowerCase()](`${concrete(r.path)}?token=${viewer.token}`);
      expect(res.status, key(r)).toBe(401);
    }
  });

  it('that changes state names the roles that may call it', () => {
    const unguarded = routes.filter((r) => r.method !== 'GET' && !r.roles && !PUBLIC.has(key(r)) && !OPEN_WRITES.has(key(r))).map(key);
    expect(unguarded).toEqual([]);
    for (const k of OPEN_WRITES.keys()) expect(routes.map(key), `${k} is on the list but no longer exists`).toContain(k);
  });

  it('that changes state refuses a viewer before doing anything else', async () => {
    const allowed = [];
    for (const r of routes.filter((x) => x.method !== 'GET' && !PUBLIC.has(key(x)) && !OPEN_WRITES.has(key(x)))) {
      const res = await viewer[r.method.toLowerCase()](concrete(r.path), {});
      if (res.status !== 403) allowed.push(`${key(r)} -> ${res.status}`);
    }
    expect(allowed).toEqual([]);
  });

  it('with viewer among its roles is a deliberate choice', () => {
    const viewerWrites = routes.filter((r) => r.method !== 'GET' && r.roles?.includes('viewer')).map(key);
    expect(viewerWrites).toEqual(['POST /api/reports/:code/run']);
  });
});
