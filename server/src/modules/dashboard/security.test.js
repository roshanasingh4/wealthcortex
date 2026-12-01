import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, resetDb } from '../../../test/helpers.js';
import { AS_OF, buildScenario } from './scenario.js';

const db = { query };
let admin; let viewer; let rm; let s;

beforeAll(async () => {
  await resetDb();
  s = await buildScenario();
  admin = await api();
  viewer = await loginAs('viewer');
  // A relationship manager limited to the South family (account C only).
  rm = await loginAs('relationship_manager');
  await insert(db, 'user_scope', { user_id: rm.user.id, scope_kind: 'family_group', scope_id: s.south.id });
});

const WIDGETS = ['summary', 'allocation', 'top-holdings', 'top-clients', 'best-worst', 'recent-activity', 'flows', 'new-accounts', 'attention', 'aum-series', 'overview'];

describe('dashboard: per-client isolation', () => {
  it('every widget shows a limited user only their own clients, whatever coverage the query asks for', async () => {
    const own = (await rm.get('/api/dashboard/summary')).body;
    expect(own).toMatchObject({ net_value: '505000.0000', accounts: 1, owners: 1, family_groups: 1 });
    const clients = (await rm.get('/api/dashboard/top-clients', { by: 'account', limit: 200 })).body.rows;
    expect(clients.map((c) => c.label)).toEqual(['ACC - Account C']);
    const activity = (await rm.get('/api/dashboard/recent-activity', { limit: 200 })).body.rows;
    expect([...new Set(activity.map((t) => t.account_code))]).toEqual(['ACC']);
    expect((await rm.get('/api/dashboard/new-accounts', { days: 3660 })).body.rows.map((a) => a.code)).toEqual(['ACC']);
    // Firm, or a strategy, list, advisor... : still only what they may see.
    const firm = (await rm.get('/api/dashboard/overview', { scope_kind: 'firm' })).body;
    expect(firm.summary.net_value).toBe('505000.0000');
    expect(JSON.stringify(firm)).not.toMatch(/North|ACA|ACB|Account A|Account B|Asha|Bhavin/);
  });

  it('asking for another client\'s account, owner or family by id answers 404 on every widget and never names the client', async () => {
    for (const [scope_kind, scope_id] of [['account', s.a.id], ['owner', s.asha.id], ['family_group', s.north.id], ['account', 99999999]]) {
      for (const widget of WIDGETS) {
        const res = await rm.get(`/api/dashboard/${widget}`, { scope_kind, scope_id });
        expect([widget, res.status]).toEqual([widget, 404]);
        expect(JSON.stringify(res.body)).not.toMatch(/North|Asha|ACA/);
      }
    }
    // Their own client by id is fine, and an unlimited user is not affected.
    expect((await rm.get('/api/dashboard/overview', { scope_kind: 'account', scope_id: s.c.id })).body.scope_label).toBe('ACC - Account C');
    expect((await admin.get('/api/dashboard/overview', { scope_kind: 'owner', scope_id: s.asha.id })).body.scope_label).toBe('Asha North');
  });

  it('the things-to-do list of a limited user counts only what belongs to their clients', async () => {
    const rule = await insert(db, 'alert_rule', { name: 'North watch', kind: 'portfolio', scope_kind: 'family_group', scope_id: s.north.id, condition: JSON.stringify({ type: 'cash_negative', level: 'coverage' }) });
    await insert(db, 'alert_event', { alert_rule_id: rule.id, account_id: null, triggered_on: AS_OF, message: 'North Family: cash balance is negative.' });
    await insert(db, 'alert_event', { alert_rule_id: rule.id, account_id: s.a.id, triggered_on: AS_OF, message: 'Account A (ACA): cash balance is negative.' });
    const kinds = (res) => Object.fromEntries(res.body.rows.map((r) => [r.kind, r.count]));
    expect(kinds(await admin.get('/api/dashboard/attention')).open_alerts).toBe(2);
    expect(kinds(await rm.get('/api/dashboard/attention')).open_alerts).toBeUndefined();
    await insert(db, 'alert_event', { alert_rule_id: rule.id, account_id: s.c.id, triggered_on: AS_OF, message: 'Account C (ACC): cash balance is negative.' });
    expect(kinds(await rm.get('/api/dashboard/attention')).open_alerts).toBe(1);
    await query('delete from alert_rule where id = $1', [rule.id]);
  });
});

describe('dashboard: inputs', () => {
  it('the grouping level is one of a fixed list: inherited property names are refused, not run', async () => {
    for (const by of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      const res = await admin.get('/api/dashboard/top-clients', { by });
      expect([by, res.status]).toEqual([by, 400]);
    }
    expect((await admin.get('/api/dashboard/top-clients?by=owner&by=account')).status).toBe(400);
    expect((await admin.get('/api/dashboard/top-clients', { by: 'owner' })).status).toBe(200);
  });

  it('numbers are clamped and dates checked', async () => {
    const big = await admin.get('/api/dashboard/top-holdings', { limit: '1e9' });
    expect(big.status).toBe(200);
    expect((await admin.get('/api/dashboard/flows', { months: '999999' })).body.rows).toHaveLength(120);
    expect((await admin.get('/api/dashboard/aum-series', { months: 'Infinity' })).status).toBe(200);
    expect((await admin.get('/api/dashboard/best-worst', { min_value: '1e5' })).status).toBe(400);
    expect((await admin.get('/api/dashboard/best-worst', { min_value: '9'.repeat(40) })).status).toBe(400);
    expect((await admin.get('/api/dashboard/summary', { as_of: '2025-13-45' })).status).toBe(400);
    expect((await admin.get('/api/dashboard/summary', { scope_kind: 'constructor' })).status).toBe(400);
    expect((await admin.get('/api/dashboard/summary', { scope_kind: 'account', scope_id: '1 or 1=1' })).status).toBe(400);
  });

  it('a viewer reads the dashboard; nothing on it changes state', async () => {
    expect((await viewer.get('/api/dashboard/overview')).status).toBe(200);
    for (const widget of WIDGETS) {
      expect((await viewer.post(`/api/dashboard/${widget}`, {})).status).toBe(404);
      expect((await viewer.put(`/api/dashboard/${widget}`, {})).status).toBe(404);
      expect((await viewer.delete(`/api/dashboard/${widget}`)).status).toBe(404);
    }
  });
});
