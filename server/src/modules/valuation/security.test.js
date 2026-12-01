import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, resetDb } from '../../../test/helpers.js';
import { AS_OF, buildScenario } from '../dashboard/scenario.js';

const db = { query };
let admin; let ops; let rm; let limitedOps; let s;
const RANGE = { from: '2025-05-01', to: AS_OF };

beforeAll(async () => {
  await resetDb();
  s = await buildScenario();
  admin = await api();
  ops = await loginAs('operations');
  // Limited to the South family (account C only): a relationship manager and an operations user.
  rm = await loginAs('relationship_manager');
  limitedOps = await loginAs('operations');
  for (const u of [rm, limitedOps]) await insert(db, 'user_scope', { user_id: u.user.id, scope_kind: 'family_group', scope_id: s.south.id });
});

describe('valuation: per-client isolation', () => {
  it('holdings, summary, account values and series show a limited user only their own accounts', async () => {
    const holdings = (await rm.get('/api/valuation/holdings', { as_of: AS_OF, group_by: 'account' })).body;
    expect([...new Set(holdings.rows.map((r) => r.account_code))]).toEqual(['ACC']);
    expect(holdings.totals.net_value).toBe('505000.0000');
    expect((await rm.get('/api/valuation/accounts', { as_of: AS_OF })).body.rows.map((r) => r.account_code)).toEqual(['ACC']);
    expect((await rm.get('/api/valuation/summary', { as_of: AS_OF })).body.accounts).toBe(1);
    // Another client's account, owner or family by id: nothing of theirs comes back.
    for (const [scope_kind, scope_id] of [['account', s.a.id], ['owner', s.asha.id], ['family_group', s.north.id]]) {
      const res = await rm.get('/api/valuation/holdings', { as_of: AS_OF, scope_kind, scope_id });
      expect(res.body.rows).toEqual([]);
      expect(res.body.totals.net_value).toBe('0.0000');
      expect((await rm.get('/api/valuation/accounts', { as_of: AS_OF, scope_kind, scope_id })).body.rows).toEqual([]);
      expect((await rm.get('/api/valuation/summary', { as_of: AS_OF, scope_kind, scope_id })).body.accounts).toBe(0);
    }
  });

  it('a rebuild is cut down to the accounts the user may see', async () => {
    const mine = await limitedOps.post('/api/valuation/rebuild', { ...RANGE });
    expect(mine.body.accounts).toBe(1);
    const theirs = await limitedOps.post('/api/valuation/rebuild', { ...RANGE, scope_kind: 'account', scope_id: s.a.id });
    expect(theirs.body).toMatchObject({ accounts: 0, positions: 0 });
    expect((await query('select count(*)::int as n from account_value_daily where account_id = $1', [s.a.id])).rows[0].n).toBe(0);
    expect((await rm.get('/api/valuation/series', { ...RANGE, scope_kind: 'account', scope_id: s.a.id })).body.rows).toEqual([]);
    expect((await rm.get('/api/valuation/series', { ...RANGE })).body.rows.length).toBe(15);
  });
});

describe('valuation: roles and audit', () => {
  it('only administrators and operations rebuild, and each rebuild is on the audit trail', async () => {
    for (const role of ['viewer', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance']) {
      expect([role, (await (await loginAs(role)).post('/api/valuation/rebuild', RANGE)).status]).toEqual([role, 403]);
    }
    const before = (await query('select coalesce(max(id), 0) as id from audit_log')).rows[0].id;
    const res = await ops.post('/api/valuation/rebuild', { ...RANGE, scope_kind: 'family_group', scope_id: s.north.id });
    expect(res.body).toMatchObject({ accounts: 2, days: 15 });
    const log = (await query("select action, user_id, after from audit_log where entity = 'valuation' and id > $1", [before])).rows;
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: 'rebuild', user_id: ops.user.id, after: { from: RANGE.from, to: RANGE.to, accounts: 2, scope_kind: 'family_group', scope_id: s.north.id } });
  });
});

describe('valuation: inputs', () => {
  it('the grouping is one of a fixed list: inherited property names are refused, not run', async () => {
    for (const group_by of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect([group_by, (await admin.get('/api/valuation/holdings', { as_of: AS_OF, group_by })).status]).toEqual([group_by, 400]);
    }
    expect((await admin.get(`/api/valuation/holdings?as_of=${AS_OF}&group_by=sector&group_by=account`)).status).toBe(400);
    expect((await admin.get('/api/valuation/holdings', { as_of: AS_OF, group_by: 'sector' })).status).toBe(200);
  });

  it('date ranges are checked and capped', async () => {
    expect((await admin.get('/api/valuation/series', { from: '1900-01-01', to: AS_OF })).status).toBe(400);
    expect((await admin.get('/api/valuation/series', { from: AS_OF, to: '2025-05-01' })).status).toBe(400);
    expect((await admin.get('/api/valuation/series', { from: 'x', to: AS_OF })).status).toBe(400);
    expect((await ops.post('/api/valuation/rebuild', { from: '1900-01-01', to: AS_OF })).status).toBe(400);
    expect((await ops.post('/api/valuation/rebuild', ['2025-05-01', AS_OF])).status).toBe(400);
    expect((await admin.get('/api/valuation/holdings', { as_of: '2025-02-30' })).status).toBe(400);
    expect((await admin.get('/api/valuation/holdings', { as_of: AS_OF, scope_kind: 'account', scope_id: "1; drop table account" })).status).toBe(400);
  });
});
