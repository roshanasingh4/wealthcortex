import { beforeAll, describe, expect, it } from 'vitest';
import { query } from '../../db.js';
import { createUser, makeAccount, makeFamilyGroup, makeFirm, makeOwner, makeStrategy, resetDb } from '../../../test/helpers.js';
import { registerReport } from '../../lib/reports.js';
import { catalogue, coerceParam, consolidationGroups, resolveParams, runReport } from './runner.js';

const db = { query };
const admin = { id: null, roles: ['admin'] };
let calls = [];
let group; let ownerA; let ownerB; let a1; let a2; let b1; let strategy;

const echo = {
  code: 'test-echo', name: 'Echo', category: 'Operations', splittable: true,
  params: [
    { name: 'as_of', label: 'As of', type: 'date', required: true, default: 'processing_date' },
    { name: 'from', label: 'From', type: 'date', default: 'fy_start' },
    { name: 'month_from', label: 'Month from', type: 'date', default: 'month_start' },
    { name: 'compare', label: 'Compare', type: 'date', default: 'year_ago' },
    { name: 'top_n', label: 'Top', type: 'integer', default: 10, min: 1, max: 50 },
    { name: 'threshold', label: 'Threshold', type: 'decimal' },
    { name: 'detail', label: 'Detail', type: 'boolean' },
    { name: 'mode', label: 'Mode', type: 'select', required: true, default: 'a', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
    { name: 'security_id', label: 'Security', type: 'ref', resource: 'securities' },
    { name: 'note', label: 'Note', type: 'text' },
  ],
  async run(_db, ctx) {
    calls.push(ctx);
    return {
      title: 'Echo report', subtitle: 'Sub',
      columns: [{ key: 'n', label: 'Accounts', type: 'integer' }, { key: 'label', label: 'Label' }],
      rows: ctx.accountIds.map((id) => ({ n: id, label: 'x' })), totals: { n: ctx.accountIds.length }, notes: ['A note'],
    };
  },
};

beforeAll(async () => {
  await resetDb();
  await makeFirm({ processing_date: '2025-05-20' });
  strategy = await makeStrategy({ name: 'Core Equity' });
  group = await makeFamilyGroup({ name: 'Meridian Family' });
  ownerA = await makeOwner({ family_group_id: group.id, name: 'Asha Meridian' });
  ownerB = await makeOwner({ family_group_id: group.id, name: 'Bharat Meridian' });
  a1 = await makeAccount({ owner_id: ownerA.id, name: 'A one', strategy_id: strategy.id });
  a2 = await makeAccount({ owner_id: ownerA.id, name: 'A two' });
  b1 = await makeAccount({ owner_id: ownerB.id, name: 'B one', strategy_id: strategy.id });
  await makeAccount({ name: 'Somebody else' });
  registerReport(echo);
  registerReport({ ...echo, code: 'test-plain', name: 'Plain', splittable: false, params: [{ name: 'to', label: 'To', type: 'date', default: 'processing_date' }, { name: 'from', label: 'From', type: 'date', default: 'month_start' }] });
  registerReport({ code: 'test-restricted', name: 'Restricted', category: 'Compliance', roles: ['compliance'], coverage: false, async run() { return { sections: [{ title: 'One', columns: [{ key: 'a', label: 'A' }], rows: [{ a: 1 }] }, { title: 'Two', columns: [{ key: 'b', label: 'B', type: 'money' }], rows: [], totals: {} }] }; } });
});

describe('parameter validation and defaults', () => {
  it('resolves date defaults from the processing date and the as-of date', async () => {
    expect(await resolveParams(db, echo, {})).toEqual({
      as_of: '2025-05-20', from: '2025-04-01', month_from: '2025-05-01', compare: '2024-05-20', top_n: 10, threshold: null, detail: false, mode: 'a', security_id: null, note: null,
    });
    // relative defaults follow the as-of date that was asked for, not the processing date
    expect(await resolveParams(db, echo, { as_of: '2025-02-14' })).toMatchObject({ as_of: '2025-02-14', from: '2024-04-01', month_from: '2025-02-01', compare: '2024-02-14' });
    expect(await resolveParams(db, echo, { as_of: '2024-02-29' })).toMatchObject({ compare: '2023-02-28', from: '2023-04-01' });
    // a report with from/to anchors on `to`
    const plain = { code: 'p', params: [{ name: 'to', type: 'date', default: 'processing_date' }, { name: 'from', type: 'date', default: 'month_start' }] };
    expect(await resolveParams(db, plain, { to: '2025-01-18' })).toEqual({ to: '2025-01-18', from: '2025-01-01' });
    expect(await resolveParams(db, plain, {})).toEqual({ to: '2025-05-20', from: '2025-05-01' });
  });

  it('falls back to today when the firm has no processing date', async () => {
    await query('update firm set processing_date = null');
    const today = new Date().toISOString().slice(0, 10);
    expect((await resolveParams(db, echo, {})).as_of).toBe(today);
    await query("update firm set processing_date = '2025-05-20'");
  });

  it('coerces values that arrive as strings', async () => {
    expect(await resolveParams(db, echo, { top_n: '25', threshold: '1.5', detail: 'true', mode: 'b', security_id: '7', note: 42 }))
      .toMatchObject({ top_n: 25, threshold: '1.5', detail: true, mode: 'b', security_id: 7, note: '42' });
    expect(coerceParam({ type: 'boolean' }, '0')).toEqual({ value: false });
    expect(coerceParam({ type: 'integer' }, '1.5').error).toBeTruthy();
  });

  it('rejects bad values with one detail per field', async () => {
    const err = await resolveParams(db, echo, { as_of: '31-03-2025', top_n: 'ten', threshold: 'abc', detail: 'maybe', mode: 'z', security_id: -1 }).catch((e) => e);
    expect(err.status).toBe(400);
    expect(err.details.map((d) => d.path).sort()).toEqual(['as_of', 'detail', 'mode', 'security_id', 'threshold', 'top_n']);
    await expect(resolveParams(db, echo, { top_n: 51 })).rejects.toMatchObject({ details: [{ path: 'top_n', message: 'Must be at most 50' }] });
    await expect(resolveParams(db, echo, { as_of: '2025-02-30' })).rejects.toMatchObject({ status: 400 });
    await expect(resolveParams(db, echo, { from: '2025-06-01', as_of: '2025-05-01' })).resolves.toBeTruthy(); // no `to`, so no range check
    const plain = { code: 'p', params: [{ name: 'from', type: 'date', required: true }, { name: 'to', type: 'date', required: true }] };
    await expect(resolveParams(db, plain, {})).rejects.toMatchObject({ details: [{ path: 'from', message: 'Required' }, { path: 'to', message: 'Required' }] });
    await expect(resolveParams(db, plain, { from: '2025-02-01', to: '2025-01-01' })).rejects.toMatchObject({ details: [{ path: 'from' }] });
  });
});

describe('runReport', () => {
  it('normalises a top-level table into one section', async () => {
    calls = [];
    const out = await runReport(db, 'test-echo', { scope_kind: 'family_group', scope_id: group.id, top_n: '5' }, admin);
    expect(out).toMatchObject({
      code: 'test-echo', title: 'Echo report', subtitle: 'Sub', coverage_label: 'Meridian Family', notes: ['A note'], row_count: 3, consolidate_by: null,
      coverage: { scope_kind: 'family_group', scope_id: group.id },
    });
    expect(out.params.top_n).toBe(5);
    expect(new Date(out.generated_at).getTime()).not.toBeNaN();
    expect(out.sections).toEqual([{
      title: '', columns: [{ key: 'n', label: 'Accounts', type: 'integer' }, { key: 'label', label: 'Label', type: 'text' }],
      rows: [a1, a2, b1].map((a) => ({ n: a.id, label: 'x' })), totals: { n: 3 },
    }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].accountIds).toEqual([a1.id, a2.id, b1.id]);
    expect(calls[0].coverage).toMatchObject({ scope_kind: 'family_group', scope_id: group.id, label: 'Meridian Family' });
    expect(calls[0].user).toBe(admin);
  });

  it('keeps sections, drops empty totals and uses the definition name without a title', async () => {
    const out = await runReport(db, 'test-restricted', {}, admin);
    expect(out.title).toBe('Restricted');
    expect(out.coverage_label).toBeNull();
    expect(out.sections.map((s) => [s.title, s.totals, s.columns[0].type])).toEqual([['One', null, 'text'], ['Two', null, 'money']]);
  });

  it('checks coverage input and limits a scoped user to their accounts', async () => {
    await expect(runReport(db, 'test-echo', { scope_kind: 'planet' }, admin)).rejects.toMatchObject({ status: 400 });
    await expect(runReport(db, 'test-echo', { scope_kind: 'owner' }, admin)).rejects.toMatchObject({ status: 400 });
    await expect(runReport(db, 'test-echo', { scope_kind: 'owner', scope_id: 'x' }, admin)).rejects.toMatchObject({ status: 400 });
    await expect(runReport(db, 'no-such-report', {}, admin)).rejects.toMatchObject({ status: 404 });

    const scoped = await createUser({ roles: ['relationship_manager'] });
    await query("insert into user_scope (user_id, scope_kind, scope_id) values ($1, 'owner', $2)", [scoped.id, ownerA.id]);
    expect((await runReport(db, 'test-echo', {}, scoped)).sections[0].rows.map((r) => r.n)).toEqual([a1.id, a2.id]);
    // An owner outside their coverage is a 404 (not an empty report labelled with that owner's name).
    await expect(runReport(db, 'test-echo', { scope_kind: 'owner', scope_id: ownerB.id }, scoped)).rejects.toMatchObject({ status: 404 });
    // A firm-wide report (coverage: false) is refused to a user limited to some clients, whatever their role.
    await expect(runReport(db, 'test-restricted', {}, { ...scoped, roles: ['compliance'] })).rejects.toMatchObject({ status: 403 });
    expect((await runReport(db, 'test-echo', { scope_kind: 'firm' }, admin)).row_count).toBe(4);
  });

  it('enforces roles, with admin always allowed', async () => {
    const someone = await createUser({ roles: ['viewer'] }); // no access rules: sees every client
    await expect(runReport(db, 'test-restricted', {}, { id: someone.id, roles: ['operations'] })).rejects.toMatchObject({ status: 403 });
    await expect(runReport(db, 'test-restricted', {}, null)).rejects.toMatchObject({ status: 403 });
    await expect(runReport(db, 'test-restricted', {}, { id: someone.id, roles: ['viewer', 'compliance'] })).resolves.toMatchObject({ code: 'test-restricted' });
    const codes = (user) => catalogue(user).flatMap((c) => c.reports.map((r) => r.code));
    expect(codes({ roles: ['viewer'] })).not.toContain('test-restricted');
    expect(codes({ roles: ['admin'] })).toContain('test-restricted');
    expect(catalogue({ roles: ['admin'] }).find((c) => c.category === 'Compliance').reports[0]).toMatchObject({ code: 'test-restricted', coverage: false, splittable: false, roles: ['compliance'] });
  });

  it('runs a splittable report once per consolidation group', async () => {
    calls = [];
    const out = await runReport(db, 'test-echo', { scope_kind: 'family_group', scope_id: group.id, consolidate_by: 'owner' }, admin);
    expect(calls.map((c) => c.accountIds)).toEqual([[a1.id, a2.id], [b1.id]]);
    expect(calls[0].coverage.group).toEqual({ key: String(ownerA.id), label: 'Asha Meridian' });
    expect(out.consolidate_by).toBe('owner');
    expect(out.groups.map((g) => [g.label, g.sections.length])).toEqual([['Asha Meridian', 1], ['Bharat Meridian', 1]]);
    expect(out.sections.map((s) => [s.group, s.rows.length, s.totals.n])).toEqual([['Asha Meridian', 2, 2], ['Bharat Meridian', 1, 1]]);
    expect(out.notes).toEqual(['A note']);
    expect(out.row_count).toBe(3);

    const byAccount = await runReport(db, 'test-echo', { scope_kind: 'family_group', scope_id: group.id, consolidate_by: 'account' }, admin);
    expect(byAccount.sections.map((s) => s.group)).toEqual([a1, a2, b1].map((a) => `${a.code} - ${a.name}`).sort());
    const byStrategy = await consolidationGroups(db, [a1.id, a2.id, b1.id], 'strategy');
    expect(byStrategy.map((g) => [g.label, g.accountIds])).toEqual([['Core Equity', [a1.id, b1.id]], ['No strategy', [a2.id]]]);
    const byFamily = await consolidationGroups(db, [a1.id, a2.id, b1.id], 'family_group');
    expect(byFamily).toEqual([{ key: String(group.id), label: 'Meridian Family', accountIds: [a1.id, a2.id, b1.id] }]);
  });

  it('ignores consolidate_by for the firm level and for reports that are not splittable', async () => {
    calls = [];
    const firm = await runReport(db, 'test-echo', { scope_kind: 'family_group', scope_id: group.id, consolidate_by: 'firm' }, admin);
    expect(firm.groups).toBeUndefined();
    expect(firm.sections).toHaveLength(1);
    const plain = await runReport(db, 'test-plain', { scope_kind: 'family_group', scope_id: group.id, consolidate_by: 'owner' }, admin);
    expect(plain.groups).toBeUndefined();
    expect(plain.consolidate_by).toBeNull();
    expect(calls).toHaveLength(2);
    await expect(runReport(db, 'test-echo', { consolidate_by: 'planet' }, admin)).rejects.toMatchObject({ status: 400 });
  });
});
