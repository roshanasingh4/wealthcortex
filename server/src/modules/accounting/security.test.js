import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, resetDb } from '../../../test/helpers.js';
import { AS_OF, buildScenario } from '../dashboard/scenario.js';

const db = { query };
let admin; let viewer; let rm; let s;
const PERIOD = { from: '2025-03-01', to: AS_OF };
const RANGED = ['bank-book', 'security-ledger', 'capital-register', 'realized-gains', 'profit-loss', 'income', 'expenses'];
const DATED = ['open-lots', 'trial-balance', 'balance-sheet'];

/** Every text in a response that could name a client. */
const text = (res) => JSON.stringify(res.body);

beforeAll(async () => {
  await resetDb();
  s = await buildScenario();
  admin = await api();
  viewer = await loginAs('viewer');
  // A relationship manager limited to the South family (account C only).
  rm = await loginAs('relationship_manager');
  await insert(db, 'user_scope', { user_id: rm.user.id, scope_kind: 'family_group', scope_id: s.south.id });
});

describe('books: per-client isolation', () => {
  it('every book shows a limited user only their own accounts, whatever coverage is asked for', async () => {
    for (const scope of [{}, { scope_kind: 'firm' }, { scope_kind: 'account', scope_id: s.a.id }, { scope_kind: 'owner', scope_id: s.asha.id }, { scope_kind: 'family_group', scope_id: s.north.id }]) {
      for (const book of RANGED) {
        const res = await rm.get(`/api/accounting/${book}`, { ...PERIOD, ...scope });
        expect([book, res.status]).toEqual([book, 200]);
        expect(text(res)).not.toMatch(/ACA|ACB|Account A|Account B|Asha|Bhavin|North|BETA|GAMMA/);
      }
      for (const book of DATED) {
        const res = await rm.get(`/api/accounting/${book}`, { as_of: AS_OF, ...scope });
        expect([book, res.status]).toEqual([book, 200]);
        expect(text(res)).not.toMatch(/ACA|ACB|Account A|Account B|Asha|Bhavin|North|BETA|GAMMA/);
      }
    }
    // Their own books are there, and the unlimited view does include the others.
    expect(text(await rm.get('/api/accounting/bank-book', PERIOD))).toMatch(/ACC/);
    expect(text(await rm.get('/api/accounting/open-lots', { as_of: AS_OF }))).toMatch(/ALPHA/);
    expect(text(await admin.get('/api/accounting/bank-book', PERIOD))).toMatch(/ACA/);
  });

  it('figures of another client cannot be read off a total', async () => {
    const mine = (await rm.get('/api/accounting/balance-sheet', { as_of: AS_OF })).body;
    const asked = (await rm.get('/api/accounting/balance-sheet', { as_of: AS_OF, scope_kind: 'account', scope_id: s.a.id })).body;
    const all = (await admin.get('/api/accounting/balance-sheet', { as_of: AS_OF })).body;
    expect(JSON.stringify(asked)).not.toBe(JSON.stringify(all));
    expect(JSON.stringify(mine)).not.toBe(JSON.stringify(all));
    expect(JSON.stringify(asked)).not.toMatch(/950000|1171000/); // account A's cash and net value
  });
});

describe('books: inputs and roles', () => {
  it('dates, ids and options are checked', async () => {
    expect((await admin.get('/api/accounting/bank-book', { from: AS_OF, to: '2025-03-01' })).status).toBe(400);
    expect((await admin.get('/api/accounting/bank-book', { from: '2025-02-30', to: AS_OF })).status).toBe(400);
    expect((await admin.get('/api/accounting/bank-book?from=2025-03-01&from=2025-03-02&to=2025-05-15')).status).toBe(400);
    expect((await admin.get('/api/accounting/bank-book', { ...PERIOD, scope_kind: '__proto__' })).status).toBe(400);
    expect((await admin.get('/api/accounting/bank-book', { ...PERIOD, scope_kind: 'account', scope_id: '1 or 1=1' })).status).toBe(400);
    expect((await admin.get('/api/accounting/security-ledger', { ...PERIOD, security_id: "1' or '1'='1" })).status).toBe(400);
    expect((await admin.get('/api/accounting/realized-gains', { ...PERIOD, security_id: '-1' })).status).toBe(400);
    expect((await admin.get('/api/accounting/income', { ...PERIOD, kind: 'constructor' })).status).toBe(400);
    expect((await admin.get(`/api/accounting/income?from=${PERIOD.from}&to=${PERIOD.to}&kind=dividend&kind=interest`)).status).toBe(400);
    expect((await admin.get('/api/accounting/open-lots', { as_of: 'yesterday' })).status).toBe(400);
    expect((await admin.get('/api/accounting/trial-balance', { as_of: ['2025-05-15', '2025-05-14'] })).status).toBe(400);
  });

  it('the books are read-only for everyone', async () => {
    expect((await viewer.get('/api/accounting/trial-balance', { as_of: AS_OF })).status).toBe(200);
    for (const book of [...RANGED, ...DATED]) {
      expect((await admin.post(`/api/accounting/${book}`, {})).status).toBe(404);
      expect((await admin.put(`/api/accounting/${book}`, {})).status).toBe(404);
      expect((await admin.delete(`/api/accounting/${book}`)).status).toBe(404);
    }
  });
});
