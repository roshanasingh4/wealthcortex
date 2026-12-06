import { beforeAll, describe, expect, it } from 'vitest';
import { api, loginAs, resetDb, makeAccount, makeSecurity, makeStrategy } from '../../../test/helpers.js';
import { query } from '../../db.js';
import { allResources } from '../../lib/crud.js';

// What the approvals inbox shows for each kind of record: a name a person recognises, never a stored code,
// a row number or a timestamp.
describe('labels in the approvals inbox', () => {
  let admin;
  let maker;
  let compliance;
  const pending = async () => (await admin.get('/api/approvals/pending')).body.rows;
  const labelOf = async (resource, id) => (await pending()).find((r) => r.resource === resource && r.id === id).label;

  beforeAll(async () => {
    await resetDb();
    admin = await api();
    maker = await loginAs('operations');
    compliance = await loginAs('compliance');
  });

  it('names a corporate action by its kind, security and date', async () => {
    const security = await makeSecurity({ name: 'Northfield Industries' });
    const dated = await maker.post('/api/corporate-actions', { security_id: security.id, kind: 'dividend', ex_date: '2026-03-31', payment_date: '2026-04-10', rate: '2.5' });
    expect(dated.status).toBe(201);
    // The date stays 'YYYY-MM-DD' (the web app formats it); no time of day, no '#1'.
    expect(await labelOf('corporate-actions', dated.body.id)).toBe('Cash dividend, Northfield Industries, 2026-03-31');

    // A record with no date at all still has a label.
    const { rows } = await query(
      "insert into corporate_action (security_id, kind, approval_status) values ($1, 'name_change', 'pending') returning id", [security.id]);
    expect(await labelOf('corporate-actions', rows[0].id)).toBe('Name change, Northfield Industries');
  });

  it('names a constraint rule by the rule and what it applies to', async () => {
    const firm = await compliance.post('/api/constraint-rules', { kind: 'max_positions', limit_value: '25' });
    expect(firm.status).toBe(201);
    expect(await labelOf('constraint-rules', firm.body.id)).toBe('Maximum number of positions, every account');

    const strategy = await makeStrategy({ name: 'Focused Equity' });
    const scoped = await compliance.post('/api/constraint-rules', { kind: 'min_cash_pct', scope_kind: 'strategy', scope_id: strategy.id, limit_value: '2' });
    expect(scoped.status).toBe(201);
    expect(await labelOf('constraint-rules', scoped.body.id)).toBe('Minimum cash (%), Focused Equity');
  });

  it('gives every kind of pending record a readable label', async () => {
    // One pending row of each remaining maker-checker record.
    const account = await makeAccount({ name: 'Growth Portfolio' });
    await query("update account set approval_status = 'pending' where id = $1", [account.id]);
    await query("update owner set approval_status = 'pending' where id = $1", [account.owner_id]);
    await query("update family_group set approval_status = 'pending' where id = (select family_group_id from owner where id = $1)", [account.owner_id]);
    await query("update security set approval_status = 'pending' where name = 'Northfield Industries'");
    await query("insert into model (code, name, approval_status) values ('MDL1', 'Balanced Model', 'pending')");
    await query("insert into fee_template (name, approval_status) values ('Standard Advisory', 'pending')");
    await query("insert into distributor (code, name, approval_status) values ('DS1', 'Coastal Partners', 'pending')");
    await query("insert into recon_tolerance (kind, approval_status) values ('holdings', 'pending') on conflict do nothing");
    await query("update recon_tolerance set approval_status = 'pending' where kind = 'holdings'");

    const rows = await pending();
    const waiting = new Set(rows.map((r) => r.resource));
    // A new maker-checker record must be added above, so that its label is checked too.
    expect(allResources().filter((d) => d.approval).map((d) => d.name).filter((name) => !waiting.has(name))).toEqual([]);
    for (const row of rows) {
      const where = `${row.resource} ${row.id}: ${row.label}`;
      expect(row.label, where).toBeTruthy();
      expect(row.label, where).not.toMatch(/\d{2}:\d{2}/); // a time of day
      expect(row.label, where).not.toMatch(/#\d/); // a row number
      expect(row.label, where).not.toMatch(/\b[a-z]+_[a-z_]+\b/); // a stored code such as max_security_pct
      expect(row.label, where).not.toMatch(/[{}[\]]/); // JSON
    }
    expect(rows.find((r) => r.resource === 'accounts').label).toBe(`${account.code} - Growth Portfolio`);
  });
});
