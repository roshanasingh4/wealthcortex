// Security behaviour of the reports module: roles, per-client isolation of runs and stored files, schedules that
// run as their owner, packs, and exports that are safe to open in a spreadsheet.
import ExcelJS from 'exceljs';
import { parse } from 'csv-parse/sync';
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs } from '../../../test/helpers.js';
import { registerReport } from '../../lib/reports.js';
import { renderCsv, renderXlsx } from './export/index.js';
import { formatMoney, formatNumber } from './format.js';
import './index.js';
import { runDueSchedules } from './schedule.js';
import { seedBook } from './testing.js';

const db = { query };
let s; let admin; let viewer; let ops; let A; let B; let FAMILY;
const scopeTo = (client, kind, id) => insert(db, 'user_scope', { user_id: client.user.id, scope_kind: kind, scope_id: id });
const auditOf = async (entity, id) => (await query('select action, user_id from audit_log where entity = $1 and entity_id = $2 order by id', [entity, id])).rows;
const makeDue = (id) => query("update report_schedule set next_run_at = now() - interval '1 hour' where id = $1", [id]);
const binary = (res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); };

const table = (rows) => ({ title: 'T', columns: [{ key: 'name', label: 'Name', type: 'text' }, { key: 'amount', label: 'Amount', type: 'money' }, { key: 'on', label: 'On', type: 'date' }], rows });
registerReport({ code: 'sec-firm-wide', name: 'Firm-wide test', category: 'Operations', coverage: false, async run() { return table([{ name: 'every client', amount: '1' }]); } });
registerReport({ code: 'sec-reference', name: 'Reference test', category: 'Operations', coverage: false, referenceData: true, async run() { return table([{ name: 'no client data', amount: '1' }]); } });
registerReport({ code: 'sec-compliance-only', name: 'Compliance test', category: 'Compliance', roles: ['compliance'], async run() { return table([]); } });

beforeAll(async () => {
  s = await seedBook();
  A = { scope_kind: 'account', scope_id: s.a.id };
  B = { scope_kind: 'account', scope_id: s.b.id };
  FAMILY = { scope_kind: 'family_group', scope_id: s.group.id };
  admin = await api();
  viewer = await loginAs('viewer');
  ops = await loginAs('operations');
});

describe('roles', () => {
  it('a viewer reads and runs reports but changes nothing', async () => {
    const pack = await admin.post('/api/report-packs', { name: 'Roles pack', items: [{ report_code: 'holdings' }] });
    const schedule = await admin.post('/api/report-schedules', { name: 'Roles schedule', report_code: 'holdings', frequency: 'daily' });
    const run = await admin.get('/api/reports/holdings/run', { format: 'csv', ...A });
    const runId = Number(run.headers['x-report-run-id']);
    expect((await viewer.post('/api/reports/holdings/run', A)).status).toBe(200);
    const refused = [
      await viewer.post('/api/report-packs', { name: 'V', items: [{ report_code: 'holdings' }] }),
      await viewer.put(`/api/report-packs/${pack.body.id}`, { name: 'V', items: [{ report_code: 'holdings' }] }),
      await viewer.delete(`/api/report-packs/${pack.body.id}`),
      await viewer.post(`/api/report-packs/${pack.body.id}/run`, A),
      await viewer.post('/api/report-schedules', { name: 'V', report_code: 'holdings', frequency: 'daily' }),
      await viewer.put(`/api/report-schedules/${schedule.body.id}`, { name: 'V', report_code: 'holdings', frequency: 'daily' }),
      await viewer.post(`/api/report-schedules/${schedule.body.id}/pause`),
      await viewer.post(`/api/report-schedules/${schedule.body.id}/resume`),
      await viewer.delete(`/api/report-schedules/${schedule.body.id}`),
      await viewer.post('/api/report-schedules/run-due'),
      await viewer.delete(`/api/reports/runs/${runId}`),
    ];
    expect(refused.map((r) => r.status)).toEqual(refused.map(() => 403));
    // Schedules name clients and say who they run as: not for every role.
    expect((await viewer.get('/api/report-schedules')).status).toBe(403);
    expect((await viewer.get(`/api/report-schedules/${schedule.body.id}`)).status).toBe(403);
    await admin.delete(`/api/report-schedules/${schedule.body.id}`);
    await admin.delete(`/api/report-packs/${pack.body.id}`);
  });

  it('report roles hold on run, export, pack and schedule alike', async () => {
    expect((await ops.post('/api/reports/sec-compliance-only/run', {})).status).toBe(403);
    expect((await ops.get('/api/reports/sec-compliance-only/run', { format: 'csv' })).status).toBe(403);
    expect((await ops.get('/api/reports/sec-compliance-only')).status).toBe(404);
    expect((await ops.post('/api/report-packs', { name: 'Not mine', items: [{ report_code: 'sec-compliance-only' }] })).status).toBe(400);
    expect((await ops.post('/api/report-schedules', { name: 'Not mine', report_code: 'sec-compliance-only', frequency: 'daily' })).status).toBe(400);
    expect((await query("select count(*)::int as n from report_run where code = 'sec-compliance-only'")).rows[0].n).toBe(0);
  });

  it('only a known format is accepted', async () => {
    for (const format of ['constructor', '__proto__', 'toString', 'exe']) {
      const res = await admin.get('/api/reports/holdings/run', { format, ...A });
      expect(res.status, format).toBe(400);
      expect(res.body.error.details[0].path).toBe('format');
    }
    expect((await admin.get('/api/reports/holdings/run?format=csv&format=pdf')).status).toBe(400);
    expect((await query("select count(*)::int as n from report_run where format not in ('csv', 'xlsx', 'pdf')")).rows[0].n).toBe(0);
  });
});

describe('per-client isolation of a run', () => {
  let rm;
  beforeAll(async () => {
    rm = await loginAs('relationship_manager');
    await scopeTo(rm, 'account', s.a.id);
  });

  it('a coverage outside the user\'s clients is a 404, not an empty report carrying the client\'s name', async () => {
    const mine = await rm.post('/api/reports/holdings/run', A);
    expect(mine.status).toBe(200);
    expect(mine.body.coverage_label).toBe(`${s.a.code} - Account A`);
    for (const scope of [B, { scope_kind: 'owner', scope_id: s.ownerB.id }, { scope_kind: 'account', scope_id: 987654 }]) {
      const res = await rm.post('/api/reports/holdings/run', scope);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('Account B');
      expect(JSON.stringify(res.body)).not.toContain('Bharat');
      expect((await rm.get('/api/reports/holdings/run', { ...scope, format: 'csv' })).status).toBe(404);
    }
    // A wider selection is cut down to what they cover.
    const family = await rm.post('/api/reports/client-master/run', FAMILY);
    expect(family.body.sections[0].rows.map((r) => r.account_code)).toEqual([s.a.code]);
    const firm = await rm.post('/api/reports/client-master/run', {});
    expect(firm.body.sections[0].rows.map((r) => r.account_code)).toEqual([s.a.code]);
  });

  it('firm-wide reports are refused to a user limited to some clients, and left out of their catalogue', async () => {
    expect((await rm.post('/api/reports/sec-firm-wide/run', {})).status).toBe(403);
    expect((await rm.get('/api/reports/sec-firm-wide/run', { format: 'csv' })).status).toBe(403);
    expect((await rm.post('/api/reports/sec-reference/run', {})).status).toBe(200);
    const codes = (await rm.get('/api/reports')).body.categories.flatMap((c) => c.reports.map((r) => r.code));
    expect(codes).toContain('sec-reference');
    expect(codes).toContain('holdings');
    expect(codes).not.toContain('sec-firm-wide');
    expect((await rm.get('/api/reports/sec-firm-wide')).status).toBe(404);
    expect((await viewer.post('/api/reports/sec-firm-wide/run', {})).status).toBe(200);
  });
});

describe('the library of stored files', () => {
  it('a stored file is only for its creator or operations, and only while every account in it is covered', async () => {
    const idOf = (res) => Number(res.headers['x-report-run-id']);
    const whole = idOf(await admin.get('/api/reports/holdings/run', { format: 'csv', ...FAMILY }));
    const onlyA = idOf(await admin.get('/api/reports/holdings/run', { format: 'csv', ...A }));
    const firmWide = idOf(await admin.get('/api/reports/sec-firm-wide/run', { format: 'csv' }));
    expect((await query('select account_ids from report_run where id = any($1) order by id', [[whole, onlyA, firmWide]])).rows.map((r) => r.account_ids?.map(Number) ?? null))
      .toEqual([[s.a.id, s.b.id], [s.a.id], null]);

    // Operations staff see every stored run, but one limited to account A only sees runs about account A.
    const scopedOps = await loginAs('operations');
    await scopeTo(scopedOps, 'account', s.a.id);
    const listed = (await scopedOps.get('/api/reports/runs', { pageSize: 200 })).body.rows.map((r) => r.id);
    expect(listed).toContain(onlyA);
    expect(listed).not.toContain(whole);
    expect(listed).not.toContain(firmWide);
    expect((await scopedOps.get(`/api/reports/runs/${onlyA}/download`)).status).toBe(200);
    for (const id of [whole, firmWide]) {
      expect((await scopedOps.get(`/api/reports/runs/${id}/download`)).status).toBe(404);
      expect((await scopedOps.delete(`/api/reports/runs/${id}`)).status).toBe(404);
    }

    // A relationship manager's own file stops being theirs to read when an account in it leaves their coverage.
    const rm = await loginAs('relationship_manager');
    const rule = await scopeTo(rm, 'family_group', s.group.id);
    const own = idOf(await rm.get('/api/reports/holdings/run', { format: 'csv' })); // "all clients" for them is the family
    const stored = (await query('select account_ids, scope_kind from report_run where id = $1', [own])).rows[0];
    expect({ ...stored, account_ids: stored.account_ids.map(Number) }).toEqual({ account_ids: [s.a.id, s.b.id], scope_kind: 'firm' });
    expect((await rm.get(`/api/reports/runs/${own}/download`)).text).toContain(s.b.code);
    expect((await rm.get(`/api/reports/runs/${onlyA}/download`)).status).toBe(404); // somebody else's
    await query('delete from user_scope where id = $1', [rule.id]);
    await scopeTo(rm, 'account', s.a.id);
    expect((await rm.get(`/api/reports/runs/${own}/download`)).status).toBe(404);
    expect((await rm.get('/api/reports/runs')).body.rows).toEqual([]);
    expect((await rm.delete(`/api/reports/runs/${own}`)).status).toBe(404);
    expect((await query('select count(*)::int as n from report_run where id = $1', [own])).rows[0].n).toBe(1);

    // Nobody but the creator, operations or an administrator: another unrestricted user gets a 404 too.
    const other = await loginAs('relationship_manager');
    expect((await other.get(`/api/reports/runs/${onlyA}/download`)).status).toBe(404);
    expect((await other.delete(`/api/reports/runs/${onlyA}`)).status).toBe(404);
  });

  it('downloads are attachments with a safe name, and deleting one is audited', async () => {
    await query("update family_group set name = $2 where id = $1", [s.group.id, 'Meridian "Family"\r\nX-Injected: 1 <b>']);
    try {
      const res = await admin.get('/api/reports/holdings/run', { format: 'csv', ...FAMILY });
      const id = Number(res.headers['x-report-run-id']);
      const file = await admin.get(`/api/reports/runs/${id}/download`);
      for (const r of [res, file]) {
        expect(r.headers['content-disposition']).toMatch(/^attachment; filename="[\w.\- ()]+\.csv"$/);
        expect(r.headers['x-content-type-options']).toBe('nosniff');
        expect(r.headers['x-injected']).toBeUndefined();
      }
      expect((await admin.delete(`/api/reports/runs/${id}`)).status).toBe(204);
      expect(await auditOf('report_run', id)).toEqual([{ action: 'delete', user_id: admin.user.id }]);
    } finally {
      await query("update family_group set name = 'Meridian Family' where id = $1", [s.group.id]);
    }
  });
});

describe('packs', () => {
  it('only the owner or an administrator changes or deletes a pack; anybody allowed to may run it under their own coverage', async () => {
    const created = await ops.post('/api/report-packs', {
      name: 'Owned pack', id: 999, created_by: 1, items: [{ report_code: 'top-holdings', params: { top_n: '5', junk: { deep: true }, scope_id: 1, __proto__: { x: 1 } }, id: 5, report_pack_id: 9 }],
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ created_by: ops.user.id, items: [{ report_code: 'top-holdings', params: { top_n: 5 } }] });
    expect(created.body.items[0].params).toEqual({ top_n: 5 });
    const id = created.body.id;
    const other = await loginAs('operations');
    expect((await other.put(`/api/report-packs/${id}`, { name: 'Taken', items: [{ report_code: 'holdings' }] })).status).toBe(403);
    expect((await other.delete(`/api/report-packs/${id}`)).status).toBe(403);
    expect((await other.post(`/api/report-packs/${id}/run`, A)).status).toBe(201);
    expect((await admin.put(`/api/report-packs/${id}`, { name: 'Owned pack 2', items: [{ report_code: 'holdings' }] })).status).toBe(200);

    // A user limited to account A cannot aim the pack at account B, and "per account" stays inside their coverage.
    const scoped = await loginAs('relationship_manager');
    await scopeTo(scoped, 'account', s.a.id);
    expect((await scoped.post(`/api/report-packs/${id}/run`, B)).status).toBe(404);
    const each = await scoped.post(`/api/report-packs/${id}/run`, { ...FAMILY, output: 'per_account' });
    expect(each.body.runs.map((r) => r.account_id)).toEqual([s.a.id]);
    expect((await ops.post(`/api/report-packs/${id}/run`, { ...A, output: 'constructor' })).status).toBe(400);

    expect((await ops.delete(`/api/report-packs/${id}`)).status).toBe(204);
    expect((await auditOf('report_pack', id)).map((r) => [r.action, r.user_id])).toEqual([['create', ops.user.id], ['update', admin.user.id], ['delete', ops.user.id]]);
    expect((await ops.post('/api/report-packs', { name: 'Too many', items: Array.from({ length: 60 }, () => ({ report_code: 'holdings' })) })).status).toBe(400);
  });
});

describe('schedules', () => {
  it('belong to who made them: others cannot edit, pause, resume or delete, and nobody can set who one runs as', async () => {
    const mine = await ops.post('/api/report-schedules', {
      name: 'Owned', report_code: 'holdings', ...A, frequency: 'daily', run_as: admin.user.id, created_by: admin.user.id, next_run_at: '2000-01-01', last_status: 'done', id: 4242,
      params: { as_of: '2025-03-31', junk: 'x', scope_id: 7 },
    });
    expect(mine.status).toBe(201);
    expect(mine.body).toMatchObject({ run_as: ops.user.id, created_by: ops.user.id, last_status: null, params: { as_of: '2025-03-31' } });
    expect(mine.body.params).toEqual({ as_of: '2025-03-31' });
    expect(mine.body.id).not.toBe(4242);
    expect(new Date(mine.body.next_run_at).getTime()).toBeGreaterThan(Date.now());
    const id = mine.body.id;

    const other = await loginAs('operations');
    const body = { name: 'Hijacked', report_code: 'holdings', ...FAMILY, frequency: 'daily' };
    expect((await other.put(`/api/report-schedules/${id}`, body)).status).toBe(403);
    expect((await other.post(`/api/report-schedules/${id}/pause`)).status).toBe(403);
    expect((await other.post(`/api/report-schedules/${id}/resume`)).status).toBe(403);
    expect((await other.delete(`/api/report-schedules/${id}`)).status).toBe(403);
    expect((await ops.get(`/api/report-schedules/${id}`)).body).toMatchObject({ name: 'Owned', scope_id: s.a.id, active: true });

    // An administrator may change it; it still runs as its owner.
    const byAdmin = await admin.put(`/api/report-schedules/${id}`, { ...body, name: 'Owned (edited)', run_as: admin.user.id });
    expect(byAdmin.body).toMatchObject({ name: 'Owned (edited)', run_as: ops.user.id });
    expect((await ops.post(`/api/report-schedules/${id}/pause`)).body.active).toBe(false);
    expect((await ops.delete(`/api/report-schedules/${id}`)).status).toBe(204);
    expect((await auditOf('report_schedule', id)).map((r) => [r.action, r.user_id])).toEqual([
      ['create', ops.user.id], ['update', admin.user.id], ['pause', ops.user.id], ['delete', ops.user.id],
    ]);
  });

  it('a user limited to some clients sees and schedules only inside their coverage', async () => {
    const theirs = await admin.post('/api/report-schedules', { name: 'About B', report_code: 'holdings', ...B, frequency: 'daily' });
    const scoped = await loginAs('operations');
    await scopeTo(scoped, 'account', s.a.id);
    expect((await scoped.post('/api/report-schedules', { name: 'Reach', report_code: 'holdings', ...B, frequency: 'daily' })).status).toBe(404);
    const own = await scoped.post('/api/report-schedules', { name: 'Mine', report_code: 'holdings', ...A, frequency: 'daily' });
    expect(own.status).toBe(201);
    const list = (await scoped.get('/api/report-schedules')).body.rows;
    expect(list.map((r) => r.name)).toEqual(['Mine']);
    expect(JSON.stringify(list)).not.toContain('Account B');
    expect((await scoped.get(`/api/report-schedules/${theirs.body.id}`)).status).toBe(404);
    expect((await scoped.post('/api/report-schedules/run-due')).status).toBe(403);
    await admin.delete(`/api/report-schedules/${theirs.body.id}`);
    await admin.delete(`/api/report-schedules/${own.body.id}`);
  });

  it('runs with what its owner may see and do at that moment', async () => {
    const owner = await loginAs('operations');
    const created = await owner.post('/api/report-schedules', { name: 'Everything', report_code: 'client-master', frequency: 'daily', format: 'csv' });
    expect(created.status).toBe(201);
    const id = created.body.id;
    const fileOf = async (runId) => {
      const row = (await query('select convert_from(file, \'UTF8\') as text, account_ids, requested_by from report_run where id = $1', [runId])).rows[0];
      return { ...row, account_ids: row.account_ids.map(Number) };
    };
    const fire = async () => {
      await makeDue(id);
      const out = await admin.post('/api/report-schedules/run-due');
      return out.body.runs.find((r) => r.schedule_id === id);
    };

    const first = await fire();
    expect(first.status).toBe('done');
    const all = await fileOf(first.run_ids[0]);
    expect(all.text).toContain(s.a.code);
    expect(all.text).toContain(s.b.code);
    expect(all).toMatchObject({ account_ids: [s.a.id, s.b.id], requested_by: owner.user.id });

    // The owner's access is cut to account A: the next run holds account A only.
    const rule = await scopeTo(owner, 'account', s.a.id);
    const second = await fire();
    expect(second.status).toBe('done');
    const cut = await fileOf(second.run_ids[0]);
    expect(cut.text).toContain(s.a.code);
    expect(cut.text).not.toContain(s.b.code);
    expect(cut.account_ids).toEqual([s.a.id]);
    await query('delete from user_scope where id = $1', [rule.id]);

    // The owner loses the role the report needs: the run fails and stores nothing but the failure.
    await query('update app_user set roles = $2 where id = $1', [owner.user.id, ['viewer']]);
    const third = await fire();
    expect(third).toMatchObject({ status: 'failed', run_ids: [] });
    expect(third.error).toMatch(/role does not allow/);
    expect((await query("select status, file from report_run where report_schedule_id = $1 order by id desc limit 1", [id])).rows[0]).toEqual({ status: 'failed', file: null });

    // The owner is deactivated: nothing runs.
    await query('update app_user set roles = $2, active = false where id = $1', [owner.user.id, ['operations']]);
    const fourth = await fire();
    expect(fourth).toMatchObject({ status: 'failed', run_ids: [] });
    expect(fourth.error).toMatch(/no longer exists or is inactive/);
    expect((await admin.get(`/api/report-schedules/${id}`)).body).toMatchObject({ last_status: 'failed' });
    await admin.delete(`/api/report-schedules/${id}`);
  });

  it('a schedule fires once even when two runners find it due at the same moment', async () => {
    const created = await ops.post('/api/report-schedules', { name: 'Once', report_code: 'holdings', ...A, frequency: 'daily', format: 'csv' });
    await makeDue(created.body.id);
    const now = new Date();
    const results = await Promise.all([runDueSchedules(db, now), runDueSchedules(db, now), runDueSchedules(db, now)]);
    const fired = results.flatMap((r) => r.runs).filter((r) => r.schedule_id === created.body.id);
    expect(fired).toHaveLength(1);
    expect((await query('select count(*)::int as n from report_run where report_schedule_id = $1', [created.body.id])).rows[0].n).toBe(1);
    await ops.delete(`/api/report-schedules/${created.body.id}`);
  });

  it('keeps database error text out of what a failed run shows', async () => {
    registerReport({ code: 'sec-broken', name: 'Broken test', category: 'Operations', async run(dbc) { await dbc.query('select * from table_that_is_not_there_xyz'); return table([]); } });
    const created = await ops.post('/api/report-schedules', { name: 'Broken', report_code: 'sec-broken', frequency: 'daily', format: 'csv' });
    await makeDue(created.body.id);
    const out = await admin.post('/api/report-schedules/run-due');
    const entry = out.body.runs.find((r) => r.schedule_id === created.body.id);
    // an unexpected failure is tried again later (see retryPlan); what it shows is still our own message
    expect(entry.status).toBe('retrying');
    expect(JSON.stringify(entry)).not.toContain('table_that_is_not_there_xyz');
    const stored = (await query('select error from report_run where report_schedule_id = $1', [created.body.id])).rows[0];
    expect(stored.error).not.toContain('table_that_is_not_there_xyz');
    expect((await ops.get(`/api/report-schedules/${created.body.id}`)).body.last_error).not.toContain('table_that_is_not_there_xyz');
    await ops.delete(`/api/report-schedules/${created.body.id}`);
  });
});

describe('exports opened in a spreadsheet', () => {
  const result = {
    code: 'x', title: '=TITLE()', subtitle: '+subtitle', coverage_label: '@coverage', generated_at: '2025-03-31T10:00:00.000Z', params: { note: '=PARAM()', as_of: '2025-03-31' },
    notes: ['-note that is text', '=NOTE()'],
    sections: [{
      title: '=SECTION()', group: null,
      columns: [{ key: 'name', label: '=LABEL()', type: 'text' }, { key: 'amount', label: 'Amount', type: 'money' }, { key: 'on', label: 'On', type: 'date' }, { key: 'qty', label: 'Qty', type: 'quantity' }],
      rows: [
        { name: '=HYPERLINK("http://example.invalid","x")', amount: '-1250.50', on: '2025-03-31', qty: '-3' },
        { name: '+cmd', amount: '=1+1', on: '=TODAY()', qty: '@x' },
        { name: '-2+3', amount: '100', on: null, qty: '1e3' },
        { name: '\tpadded', amount: '-0.5', on: '2025-01-01', qty: { formula: '1+1', result: 2 } },
        { name: 'Plain name', amount: '5', on: '2025-01-02', qty: '2' },
      ],
      totals: { name: '=TOTAL()', amount: '-1146' },
    }],
  };

  it('CSV: text that would run as a formula is neutralised and negative numbers stay numbers', () => {
    const cells = parse(renderCsv(result).toString('utf8').replace(/^﻿/, ''), { relax_column_count: true });
    const flat = cells.flat();
    for (const cell of flat) expect(/^[=+@\t\r]/.test(cell), cell).toBe(false);
    for (const cell of flat) expect(cell.startsWith('-') && !/^-\d+(\.\d+)?$/.test(cell), cell).toBe(false);
    expect(flat).toContain("'=TITLE()");
    expect(flat).toContain("'@coverage");
    expect(flat).toContain("'=LABEL()");
    expect(flat).toContain("'=HYPERLINK(\"http://example.invalid\",\"x\")");
    expect(flat).toContain("'-2+3");
    expect(flat).toContain("'=1+1");
    expect(flat).toContain("'=TOTAL()");
    expect(flat).toContain('-1250.50');
    expect(flat).toContain('-3');
    expect(flat).toContain('-0.50');
    expect(flat).toContain('-1146.00');
  });

  it('XLSX: numbers are numbers, text is text, and no cell is a formula', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await renderXlsx(result));
    const seen = [];
    wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((cell) => {
      seen.push(cell.value);
      expect(cell.type).not.toBe(ExcelJS.ValueType.Formula);
      expect(cell.formula).toBeUndefined();
      if (typeof cell.value === 'string') expect(/^[=+\-@\t\r]/.test(cell.value), cell.value).toBe(false);
      else expect(cell.value === null || typeof cell.value === 'number' || cell.value instanceof Date, String(cell.value)).toBe(true);
    })));
    expect(seen).toContain(-1250.5);
    expect(seen).toContain(-3);
    expect(seen).toContain(-0.5);
    expect(seen).toContain(1000);
    expect(seen).toContain("'=HYPERLINK(\"http://example.invalid\",\"x\")");
    expect(seen).toContain("'+cmd");
    expect(seen).toContain("'=1+1");
    expect(seen).toContain("'=TODAY()");
    expect(seen).toContain("'=PARAM()");
    expect(seen).toContain("'=TITLE()");
    expect(wb.worksheets.every((ws) => !/^[=+\-@]/.test(ws.name))).toBe(true);
  });

  it('a client name that is a formula comes out of a real export as text', async () => {
    await query('update family_group set name = $2 where id = $1', [s.group.id, '=cmd|\'/c calc\'!A1']);
    await query('update account set name = $2 where id = $1', [s.a.id, '@SUM(A1:A9)']);
    try {
      const csv = await admin.get('/api/reports/client-master/run', { format: 'csv', ...FAMILY });
      const flat = parse(csv.text.replace(/^﻿/, ''), { relax_column_count: true }).flat();
      expect(flat).toContain("'=cmd|'/c calc'!A1");
      expect(flat).toContain("'@SUM(A1:A9)");
      for (const cell of flat) expect(/^[=+@\t\r]/.test(cell), cell).toBe(false);
      const xlsx = await admin.get('/api/reports/client-master/run', { format: 'xlsx', ...FAMILY }).buffer(true).parse(binary);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(xlsx.body);
      wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((cell) => {
        if (typeof cell.value === 'string') expect(/^[=+\-@\t\r]/.test(cell.value), cell.value).toBe(false);
      })));
    } finally {
      await query("update family_group set name = 'Meridian Family' where id = $1", [s.group.id]);
      await query("update account set name = 'Account A' where id = $1", [s.a.id]);
    }
  });

  it('a number too large to be real is not expanded into millions of digits', () => {
    const started = Date.now();
    expect(formatMoney('1e9000000')).toBe('');
    expect(formatNumber('9'.repeat(5000))).toBe('');
    expect(formatMoney('-1234567.5')).toBe('-12,34,567.50');
    expect(Date.now() - started).toBeLessThan(500);
  });
});
