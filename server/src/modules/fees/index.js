// Fees and billing: routes. Calculators are in calc.js, database work in service.js and templates.js.

import { requireRole } from '../../auth.js';
import { one, withTx } from '../../db.js';
import { asyncHandler, badRequest, forbidden, notFound } from '../../http.js';
import { accountFilter, assertAccountVisible, visibility } from '../../lib/access.js';
import { accountsFromRequest, coverageSchema, resolveAccounts, scopeLabel } from '../../lib/coverage.js';
import { isDate, today } from '../../lib/dates.js';
import { sum } from '../../lib/money.js';
import { downloadHeaders } from '../../lib/safeCell.js';
import { secondApprovalRequired, submitAction } from '../../lib/secondApproval.js';
import { CREDIT_NOTE, registerFeeActions, RUN_CANCEL } from './actions.js';
import { workedExample } from './example.js';
import { addExclusion, addHoliday, listExclusions, listHolidays, removeExclusion, removeHoliday } from './exceptions.js';
import { invoicePdf } from './pdf.js';
import { registerFeeReports } from './reports.js';
import {
  accountFeeSummary, accrueFees, accruedFees, approveFeeRun, calculateFees, cancelFeeRun, createFeeRun, distributorShares, feesDue, getFeeRun, getInvoice,
  listAccruals, listCreditNotes, listFeeRuns, listInvoices, postFeeRun,
} from './service.js';
import {
  assignTemplate, cloneTemplate, decideTemplate, FREQUENCIES, getTemplate, listAssignments, listTemplates, removeAssignment, saveTemplate, syncAccountTemplate, VALUATION_BASES,
} from './templates.js';

export * from './calc.js';
export * from './service.js';
export * from './templates.js';
export * from './exceptions.js';
export { invoicePdf } from './pdf.js';
export { workedExample } from './example.js';

const WRITE = ['admin', 'operations'];
const CHECK = ['checker'];
// Working out fees reads (and refreshes) a year of daily values per account: not for every role.
const CALCULATE = ['operations', 'checker', 'fund_manager', 'relationship_manager', 'compliance'];
const opt = (values) => values.map((value) => ({ value, label: (value[0].toUpperCase() + value.slice(1)).replaceAll('_', ' ') }));
const idOf = (req, name = 'id') => Number(req.params[name]) || 0;

async function asOfDate(db, value) {
  if (value) {
    if (!isDate(value)) throw badRequest('as_of must be a date (YYYY-MM-DD)', [{ path: 'as_of', message: 'Not a date' }]);
    return value;
  }
  const firm = await one(db, 'select processing_date from firm where processing_date is not null order by id limit 1');
  return firm?.processing_date ?? today();
}

/** 404 unless the account is inside what the user may see. */
const assertVisible = (req, accountId, what = 'Record') => assertAccountVisible(req.db, req.user, accountId, what);
const text = (v) => (typeof v === 'string' && v ? v.slice(0, 200) : null);

async function coverageOf(req, source) {
  const accountIds = await accountsFromRequest(req.db, req, source);
  const parsed = coverageSchema.parse({ scope_kind: source.scope_kind ?? undefined, scope_id: source.scope_id ?? undefined });
  return { accountIds, scope_kind: parsed.scope_kind, scope_id: parsed.scope_id ?? null, scope_label: await scopeLabel(req.db, parsed.scope_kind, parsed.scope_id ?? null) };
}

const resources = [
  {
    name: 'fee-templates', table: 'fee_template', label: 'Fee template', labelPlural: 'Fee templates', group: 'Operations', hidden: true, labelField: 'name',
    searchFields: ['name'], approval: true,
    scope: false, // reference data: a rate card belongs to the firm, not to a client
    fields: [
      { name: 'name', label: 'Name', type: 'text', required: true },
      { name: 'description', label: 'Description', type: 'textarea', list: false },
      { name: 'valid_from', label: 'Valid from', type: 'date', required: true, default: '1900-01-01' },
      { name: 'valuation_basis', label: 'Valuation basis', type: 'select', options: opt(VALUATION_BASES), default: 'average_daily' },
      { name: 'rate_level', label: 'Rate level', type: 'select', options: opt(['portfolio', 'asset_class']), default: 'portfolio' },
      { name: 'frequency', label: 'Billing frequency', type: 'select', options: opt(FREQUENCIES), default: 'quarterly' },
      { name: 'charge_at', label: 'Charged', type: 'select', options: [{ value: 'end', label: 'In arrears' }, { value: 'begin', label: 'In advance' }], default: 'end' },
      { name: 'slab_mode', label: 'Slab mode', type: 'select', options: opt(['stepped', 'flat']), default: 'stepped' },
      { name: 'min_annual', label: 'Minimum fee a year', type: 'decimal', default: '0', list: false },
      { name: 'fixed_annual', label: 'Fixed charge a year', type: 'decimal', default: '0', list: false },
      { name: 'tax_rate_pct', label: 'GST %', type: 'decimal', default: '18' },
      { name: 'day_basis', label: 'Day basis', type: 'select', options: [{ value: '365', label: '365 days' }, { value: 'actual', label: 'Actual days in the year' }], default: '365', list: false },
      { name: 'active', label: 'Active', type: 'boolean', default: true },
    ],
  },
  {
    name: 'fee-assignments', table: 'account_fee_assignment', label: 'Fee template assignment', labelPlural: 'Fee template assignments', group: 'Operations', hidden: true,
    labelField: 'valid_from', defaultSort: 'valid_from',
    fields: [
      { name: 'account_id', label: 'Account', type: 'ref', resource: 'accounts', required: true },
      { name: 'fee_template_id', label: 'Fee template', type: 'ref', resource: 'fee-templates', required: true },
      { name: 'valid_from', label: 'From', type: 'date', required: true },
    ],
    afterSave: async (db, row, { existing }) => syncAccountTemplate(db, [...new Set([row.account_id, existing?.account_id].filter(Boolean))]),
    beforeDelete: async (db, row) => syncAccountTemplate(db, [row.account_id], { excludeAssignmentId: row.id }),
  },
];

export default {
  name: 'fees',
  resources,
  register(router) {
    registerFeeReports();
    registerFeeActions();

    // ---- templates ----
    router.get('/fees/templates', asyncHandler(async (req, res) => {
      const rows = await listTemplates(req.db, {
        q: text(req.query.q), approval_status: text(req.query.approval_status),
        active: req.query.active === undefined || req.query.active === '' ? null : ['true', '1'].includes(String(req.query.active)),
      });
      res.json({ rows, total: rows.length, page: 1, pageSize: rows.length });
    }));
    router.get('/fees/templates/:id', asyncHandler(async (req, res) => res.json(await getTemplate(req.db, idOf(req)))));
    router.post('/fees/templates', requireRole(...WRITE), asyncHandler(async (req, res) => {
      res.status(201).json(await withTx((tx) => saveTemplate(tx, null, req.body, req.user)));
    }));
    router.put('/fees/templates/:id', requireRole(...WRITE), asyncHandler(async (req, res) => {
      res.json(await withTx((tx) => saveTemplate(tx, idOf(req), req.body, req.user)));
    }));
    router.post('/fees/templates/:id/clone', requireRole(...WRITE), asyncHandler(async (req, res) => {
      res.status(201).json(await withTx((tx) => cloneTemplate(tx, idOf(req), req.body ?? {}, req.user)));
    }));
    for (const [path, decision] of [['approve', 'approved'], ['reject', 'rejected']]) {
      router.post(`/fees/templates/:id/${path}`, requireRole(...CHECK), asyncHandler(async (req, res) => {
        res.json(await withTx((tx) => decideTemplate(tx, idOf(req), decision, req.body?.reason, req.user)));
      }));
    }

    // The management fee a template (as typed, saved or not) charges on a level value for a number
    // of days; the template editor checks its own worked example against this.
    router.post('/fees/example', asyncHandler(async (req, res) => res.json(workedExample(req.body && typeof req.body === 'object' ? req.body : {}))));

    // ---- assignments ----
    router.get('/fees/assignments', asyncHandler(async (req, res) => {
      const accountIds = await accountsFromRequest(req.db, req);
      const rows = await listAssignments(req.db, {
        accountIds, account_id: Number(req.query.account_id) || null, fee_template_id: Number(req.query.fee_template_id) || null,
        strategy_id: Number(req.query.strategy_id) || null, as_of: isDate(req.query.as_of) ? req.query.as_of : null,
        current_only: ['true', '1'].includes(String(req.query.current_only)),
      });
      res.json({ rows, total: rows.length, page: 1, pageSize: rows.length });
    }));
    // Accounts in the coverage with the template each one is on (including those without any).
    router.get('/fees/assignments/accounts', asyncHandler(async (req, res) => {
      const accountIds = await accountsFromRequest(req.db, req);
      const { rows } = await req.db.query(`
        select a.id as account_id, a.code as account_code, a.name as account_name, a.status, a.strategy_id, s.name as strategy_name,
          a.fee_template_id, t.name as fee_template_name, t.approval_status as template_approval_status,
          (select max(x.valid_from) from account_fee_assignment x where x.account_id = a.id and x.fee_template_id = a.fee_template_id) as valid_from,
          (select count(*)::int from account_fee_assignment x where x.account_id = a.id) as assignment_count
        from account a left join strategy s on s.id = a.strategy_id left join fee_template t on t.id = a.fee_template_id
        where a.id = any($1) and a.status <> 'closed' and ($2::bigint is null or a.strategy_id = $2)
          and ($3::text is null or a.code ilike '%' || $3 || '%' or a.name ilike '%' || $3 || '%')
          and ($4::boolean is not true or a.fee_template_id is null)
        order by a.code limit 2000`, [accountIds, Number(req.query.strategy_id) || null, text(req.query.q), ['true', '1'].includes(String(req.query.unassigned))]);
      res.json({ rows, total: rows.length, page: 1, pageSize: rows.length });
    }));
    router.post('/fees/assignments', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const body = req.body ?? {};
      if (Array.isArray(body.account_ids) && body.account_ids.length > 5000) throw badRequest('Assign at most 5000 accounts at a time', [{ path: 'account_ids', message: 'Too many' }]);
      let accountIds = Array.isArray(body.account_ids) ? body.account_ids.map(Number) : [];
      if (body.strategy_id) accountIds = [...accountIds, ...(await resolveAccounts(req.db, req.user, 'strategy', Number(body.strategy_id)))];
      else if (body.scope_kind) accountIds = [...accountIds, ...(await accountsFromRequest(req.db, req, body))];
      const allowed = new Set(await resolveAccounts(req.db, req.user, 'firm'));
      if (accountIds.some((id) => !allowed.has(id))) throw forbidden('Some of these accounts are outside what you may change');
      if (body.strategy_id || body.scope_kind) {
        // A bulk assignment skips closed accounts.
        const { rows } = await req.db.query("select id from account where id = any($1) and status <> 'closed'", [accountIds]);
        accountIds = rows.map((r) => r.id);
      }
      const rows = await withTx((tx) => assignTemplate(tx, { account_ids: accountIds, fee_template_id: body.fee_template_id, valid_from: body.valid_from }, req.user));
      res.status(201).json({ assigned: rows.length, rows });
    }));
    router.delete('/fees/assignments/:id', requireRole(...WRITE), asyncHandler(async (req, res) => {
      await withTx((tx) => removeAssignment(tx, idOf(req), req.user));
      res.status(204).end();
    }));

    // ---- fee holidays and holdings left out of the fee basis (per account) ----
    router.get('/fees/holidays', asyncHandler(async (req, res) => {
      const rows = await listHolidays(req.db, await accountsFromRequest(req.db, req), { account_id: Number(req.query.account_id) || null });
      res.json({ rows, total: rows.length, page: 1, pageSize: rows.length });
    }));
    router.post('/fees/holidays', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const { account_id, date_from, date_to, reason } = req.body ?? {};
      res.status(201).json(await withTx((tx) => addHoliday(tx, { account_id, date_from, date_to, reason }, req.user)));
    }));
    router.delete('/fees/holidays/:id', requireRole(...WRITE), asyncHandler(async (req, res) => {
      await withTx((tx) => removeHoliday(tx, idOf(req), req.user));
      res.status(204).end();
    }));
    router.get('/fees/basis-exclusions', asyncHandler(async (req, res) => {
      const rows = await listExclusions(req.db, await accountsFromRequest(req.db, req), { account_id: Number(req.query.account_id) || null });
      res.json({ rows, total: rows.length, page: 1, pageSize: rows.length });
    }));
    router.post('/fees/basis-exclusions', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const { account_id, security_id, valid_from, valid_to, reason } = req.body ?? {};
      res.status(201).json(await withTx((tx) => addExclusion(tx, { account_id, security_id, valid_from, valid_to, reason }, req.user)));
    }));
    router.delete('/fees/basis-exclusions/:id', requireRole(...WRITE), asyncHandler(async (req, res) => {
      await withTx((tx) => removeExclusion(tx, idOf(req), req.user));
      res.status(204).end();
    }));

    // ---- calculation preview ----
    router.post('/fees/calculate', requireRole(...CALCULATE), asyncHandler(async (req, res) => {
      const body = req.body ?? {};
      const { accountIds } = await coverageOf(req, body);
      res.json(await calculateFees(req.db, { accountIds, from: body.from, to: body.to, components: body.components }));
    }));

    // ---- runs ----
    router.get('/fees/runs', asyncHandler(async (req, res) => {
      // A run covers several accounts: a user limited to some clients sees the runs that bill only their accounts.
      res.json(await listFeeRuns(req.db, {
        status: text(req.query.status), page: Math.min(100000, Math.max(1, Math.trunc(Number(req.query.page)) || 1)), pageSize: Math.min(200, Math.max(1, Math.trunc(Number(req.query.pageSize)) || 50)),
        accountIds: accountFilter(await visibility(req.db, req.user)),
      }));
    }));
    router.post('/fees/runs', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const body = req.body ?? {};
      const coverage = await coverageOf(req, body);
      res.status(201).json(await createFeeRun(req.db, { ...coverage, from: body.from, to: body.to, components: body.components }, req.user));
    }));
    router.get('/fees/runs/:id', asyncHandler(async (req, res) => res.json(await getFeeRun(req.db, idOf(req), req.user))));
    router.post('/fees/runs/:id/approve', requireRole(...CHECK), asyncHandler(async (req, res) => res.json(await approveFeeRun(req.db, idOf(req), req.user))));
    router.post('/fees/runs/:id/post', requireRole(...WRITE), asyncHandler(async (req, res) => res.json(await postFeeRun(req.db, idOf(req), req.user))));
    // A draft or approved run is cancelled at once. Cancelling a posted run reverses money that has moved, so it
    // waits for a second approver: 202 with the request, and the run is cancelled when someone else approves it.
    router.post('/fees/runs/:id/cancel', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const run = await getFeeRun(req.db, idOf(req), req.user);
      const second = await secondApprovalRequired(req.db);
      if (run.status !== 'posted' || !second) return res.json(await cancelFeeRun(req.db, run.id, req.body ?? {}, req.user, { unpostedOnly: second }));
      const out = await submitAction(req.db, req.user, { kind: RUN_CANCEL, targetId: run.id, reason: req.body?.reason });
      res.status(202).json({ pending_approval: true, action_request: out.request });
    }));

    // ---- invoices and credit notes ----
    router.get('/fees/invoices', asyncHandler(async (req, res) => {
      const accountIds = await accountsFromRequest(req.db, req);
      const q = req.query;
      for (const k of ['from', 'to']) if (q[k] && !isDate(q[k])) throw badRequest(`${k} must be a date (YYYY-MM-DD)`, [{ path: k, message: 'Not a date' }]);
      res.json(await listInvoices(req.db, accountIds, {
        status: text(q.status), q: text(q.q), from: q.from, to: q.to, account_id: Number(q.account_id) || null, fee_run_id: Number(q.fee_run_id) || null,
        page: Math.min(100000, Math.max(1, Math.trunc(Number(q.page)) || 1)), pageSize: Math.min(500, Math.max(1, Math.trunc(Number(q.pageSize)) || 50)),
      }));
    }));
    router.get('/fees/invoices/:id', asyncHandler(async (req, res) => {
      const invoice = await getInvoice(req.db, idOf(req));
      await assertVisible(req, invoice.account_id, 'Invoice');
      res.json(invoice);
    }));
    router.get('/fees/invoices/:id/pdf', asyncHandler(async (req, res) => {
      const invoice = await one(req.db, 'select account_id from invoice where id = $1', [idOf(req)]);
      if (!invoice) throw notFound('Invoice');
      await assertVisible(req, invoice.account_id, 'Invoice');
      const { buffer, filename } = await invoicePdf(req.db, idOf(req));
      res.set({ ...downloadHeaders(filename, 'application/pdf'), 'Content-Length': buffer.length });
      res.end(buffer);
    }));
    router.post('/fees/invoices/:id/credit-notes', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const invoice = await one(req.db, 'select account_id from invoice where id = $1', [idOf(req)]);
      if (!invoice) throw notFound('Invoice');
      await assertVisible(req, invoice.account_id, 'Invoice');
      const { amount, reason, date } = req.body ?? {};
      // Asked for by one person, issued when another approves (202 with the request). 201 with the note only when
      // an administrator has switched the second approver off.
      const out = await submitAction(req.db, req.user, { kind: CREDIT_NOTE, targetId: idOf(req), payload: { amount, date }, reason });
      if (out.pending) return res.status(202).json({ pending_approval: true, action_request: out.request });
      res.status(201).json(out.result);
    }));
    router.get('/fees/credit-notes', asyncHandler(async (req, res) => {
      const accountIds = await accountsFromRequest(req.db, req);
      const rows = await listCreditNotes(req.db, accountIds, { from: isDate(req.query.from) ? req.query.from : null, to: isDate(req.query.to) ? req.query.to : null, invoice_id: Number(req.query.invoice_id) || null });
      res.json({ rows, total: rows.length, page: 1, pageSize: rows.length });
    }));

    // ---- accruals ----
    router.post('/fees/accruals/run', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const body = req.body ?? {};
      const { accountIds } = await coverageOf(req, body);
      res.json({ from: body.from, to: body.to, ...(await accrueFees(req.db, accountIds, body.from, body.to, req.user)) });
    }));
    router.get('/fees/accruals', asyncHandler(async (req, res) => {
      const accountIds = await accountsFromRequest(req.db, req);
      const asOf = await asOfDate(req.db, req.query.as_of);
      if (isDate(req.query.from) && isDate(req.query.to)) {
        const rows = await listAccruals(req.db, accountIds, req.query.from, req.query.to);
        return res.json({ from: req.query.from, to: req.query.to, rows, total: rows.length, page: 1, pageSize: rows.length });
      }
      const rows = await accruedFees(req.db, accountIds, asOf);
      res.json({ as_of: asOf, rows, total: rows.length, page: 1, pageSize: rows.length, totals: { accrued: sum(rows.map((r) => r.accrued)).toFixed(4) } });
    }));

    // ---- due, distributor shares, account summary ----
    router.get('/fees/due', asyncHandler(async (req, res) => {
      const accountIds = await accountsFromRequest(req.db, req);
      res.json(await feesDue(req.db, await asOfDate(req.db, req.query.as_of), accountIds));
    }));
    router.get('/fees/distributor-shares', asyncHandler(async (req, res) => {
      const accountIds = await accountsFromRequest(req.db, req);
      res.json(await distributorShares(req.db, req.query.from, req.query.to, accountIds));
    }));
    router.get('/fees/accounts/:id/summary', asyncHandler(async (req, res) => {
      await assertVisible(req, idOf(req), 'Account');
      res.json(await accountFeeSummary(req.db, idOf(req), await asOfDate(req.db, req.query.as_of)));
    }));
  },
};
