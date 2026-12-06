// Funds: unitized pooled vehicles. Routes under /api/funds; arithmetic in calc.js, everything else in service.js.

import { requireRole } from '../../auth.js';
import { asyncHandler, badRequest, notFound } from '../../http.js';
import { assertAccountVisible, filterVisible } from '../../lib/access.js';
import { isDate } from '../../lib/dates.js';
import { submitAction } from '../../lib/secondApproval.js';
import { withTx } from '../../db.js';
import { DISTRIBUTION_PAY, NAV_SUPERSEDE, registerFundActions } from './actions.js';
import { cancelExpensePayment, getExpense, listExpenses, payExpense, saveExpense } from './expenses.js';
import './reports.js';
import {
  assertFundVisible, allotPending, cancelDistribution, cancelUnitTxn, checkFund, commitmentStatus, computeNav, declareDistribution, fundInvestors, fundSummary, fundVisible, getDistribution, getFund,
  investorHoldings, investorStatement, listClasses, listDistributions, listFunds, listNavs, listUnitTxns, navSeries, netAssetStatement, publishNav, redeem,
  subscribe, subscribeFromDrawdownPayment, transferUnits, unitRegister,
} from './service.js';

export * from './service.js';
export { expensesPayable } from './expenses.js';
export * as calc from './calc.js';
export { FUND_REPORT_CODES, statementSections } from './reports.js';

const WRITE = ['admin', 'operations'];
const NAV_WRITE = ['admin', 'operations', 'fund_manager'];
const NAV_PUBLISH = ['admin', 'checker', 'fund_manager'];

const today = () => new Date().toISOString().slice(0, 10);
async function processingDate(db) {
  const { rows } = await db.query('select processing_date from firm order by id limit 1');
  return rows[0]?.processing_date ?? today();
}
function dateParam(value, name, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  if (!isDate(value)) throw badRequest(`${name} must be a date (YYYY-MM-DD)`, [{ path: name, message: 'Not a date' }]);
  return value;
}

/** Only these keys of a request body reach a service: ids, statuses, units and anything else the server works out cannot be supplied. */
const pick = (body, keys) => Object.fromEntries(keys.filter((k) => body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, k)).map((k) => [k, body[k]]));
const text = (v) => (typeof v === 'string' && v ? v.slice(0, 100) : null);
/** The fund in the URL, for routes about the fund as a whole: 404 unless the user may see all of it (see assertFundVisible). */
const fundVisibleTo = async (req, fundId) => fundVisible(req.db, req.user, await getFund(req.db, fundId));
async function wholeFund(req) {
  const fund = await getFund(req.db, req.params.id);
  await assertFundVisible(req.db, req.user, fund);
  return fund;
}

// Per-client isolation of the CRUD resources: a fund is visible to a user limited to some clients only when the
// fund account and every investor account of the fund are inside their coverage (the rule of assertFundVisible).
const fundScope = (f) => (vis, add) => {
  const p = add(vis.accountIds);
  return `(${f}.fund_account_id = any(${p}::bigint[]) and not exists (
    select 1 from account ia where ((ia.service_type = 'fund_investor' and ia.strategy_id = ${f}.strategy_id)
      or ia.id in (select u.investor_account_id from fund_unit_txn u where u.fund_id = ${f}.id and u.status <> 'cancelled'))
      and not (ia.id = any(${p}::bigint[]))))`;
};

const resources = [
  {
    name: 'funds', table: 'fund', label: 'Fund', labelPlural: 'Funds', group: 'Portfolio', hidden: true, searchFields: ['name'], defaultSort: 'name',
    writeRoles: WRITE, beforeSave: checkFund, noDelete: true,
    scope: { where: (vis, add, alias) => fundScope(alias)(vis, add) },
    fields: [
      { name: 'name', label: 'Name', type: 'text', required: true },
      { name: 'strategy_id', label: 'Strategy', type: 'ref', resource: 'strategies', required: true, unique: true, help: 'A strategy of kind AIF' },
      { name: 'fund_account_id', label: 'Fund account', type: 'ref', resource: 'accounts', required: true, help: 'The account with service type "fund account" that holds the assets' },
      { name: 'unit_face_value', label: 'Unit face value', type: 'decimal', default: '10', help: 'The NAV before any units exist' },
      { name: 'unit_precision', label: 'Unit decimals', type: 'integer', default: 4 },
      { name: 'unit_rounding', label: 'Unit rounding', type: 'select', default: 'half_up', options: [{ value: 'half_up', label: 'Round half up' }, { value: 'down', label: 'Round down' }] },
      { name: 'nav_frequency', label: 'NAV frequency', type: 'select', default: 'daily', options: [{ value: 'daily', label: 'Daily' }, { value: 'weekly', label: 'Weekly' }, { value: 'monthly', label: 'Monthly' }] },
      { name: 'launch_date', label: 'Launch date', type: 'date' },
      { name: 'dealing_cutoff_time', label: 'Dealing cut-off time', type: 'text', list: false, help: 'For example 15:00. An instruction received later is dealt at the next day\'s NAV. Leave empty for no cut-off' },
      { name: 'min_holding', label: 'Minimum holding', type: 'decimal', list: false, help: 'The least an investor may be left holding after a partial redemption. Leave empty for none' },
      { name: 'classes_enabled', label: 'Unit classes', type: 'boolean', default: false },
      { name: 'status', label: 'Status', type: 'select', default: 'active', options: [{ value: 'active', label: 'Active' }, { value: 'closed', label: 'Closed' }] },
    ],
  },
  {
    name: 'fund-classes', table: 'fund_class', label: 'Unit class', labelPlural: 'Unit classes', group: 'Portfolio', hidden: true, labelField: 'code', searchFields: ['code', 'name'],
    writeRoles: WRITE,
    scope: { where: (vis, add, alias) => `exists (select 1 from fund sf where sf.id = ${alias}.fund_id and ${fundScope('sf')(vis, add)})` },
    async beforeDelete(db, row) {
      const used = await db.query('select 1 from fund_unit_txn where fund_class_id = $1 limit 1', [row.id]);
      if (used.rows.length) throw badRequest('This class has unit transactions; mark it inactive instead');
    },
    fields: [
      { name: 'fund_id', label: 'Fund', type: 'ref', resource: 'funds', required: true },
      { name: 'code', label: 'Code', type: 'text', required: true },
      { name: 'name', label: 'Name', type: 'text', required: true },
      { name: 'management_fee_pct', label: 'Management fee % a year', type: 'decimal', default: '0' },
      { name: 'expense_treatment', label: 'Expense treatment', type: 'select', default: 'class_fee', options: [{ value: 'class_fee', label: 'Bears its own fee rate' }, { value: 'shared', label: 'Shares expenses in proportion to assets' }] },
      { name: 'active', label: 'Active', type: 'boolean', default: true },
    ],
  },
];

export default {
  name: 'funds',
  resources,
  register(router) {
    registerFundActions();

    // The list with headline figures (the CRUD list at /funds stays for pickers and plain rows).
    router.get('/funds/overview', asyncHandler(async (req, res) => res.json({ rows: await listFunds(req.db, req.user) })));

    // About the fund as a whole: NAV, register, commitments, net assets. See wholeFund for who may read them.
    router.get('/funds/:id/summary', asyncHandler(async (req, res) => res.json(await fundSummary(req.db, (await wholeFund(req)).id))));
    router.get('/funds/:id/classes', asyncHandler(async (req, res) => res.json({ rows: await listClasses(req.db, (await wholeFund(req)).id) })));
    // The investors of a fund, cut down to the user's own clients.
    router.get('/funds/:id/investors', asyncHandler(async (req, res) => {
      res.json({ rows: await filterVisible(req.db, req.user, await fundInvestors(req.db, await getFund(req.db, req.params.id)), (r) => r.id) });
    }));
    router.get('/funds/:id/commitments', asyncHandler(async (req, res) => res.json(await commitmentStatus(req.db, (await wholeFund(req)).id, dateParam(req.query.as_of, 'as_of')))));
    router.get('/funds/:id/net-assets', asyncHandler(async (req, res) => res.json(await netAssetStatement(req.db, (await wholeFund(req)).id, dateParam(req.query.as_of, 'as_of') ?? await processingDate(req.db)))));

    // NAV
    router.post('/funds/:id/nav/compute', requireRole(...NAV_WRITE), asyncHandler(async (req, res) => res.status(201).json(await computeNav(req.db, req.params.id, req.body?.date, req.user))));
    router.get('/funds/:id/nav', asyncHandler(async (req, res) => {
      const fund = await wholeFund(req);
      res.json({ rows: await listNavs(req.db, fund.id, { status: text(req.query.status), from: dateParam(req.query.from, 'from'), to: dateParam(req.query.to, 'to') }) });
    }));
    router.get('/funds/:id/nav-series', asyncHandler(async (req, res) => {
      const fund = await wholeFund(req);
      res.json({ rows: await navSeries(req.db, fund.id, { from: dateParam(req.query.from, 'from'), to: dateParam(req.query.to, 'to') }) });
    }));
    router.post('/funds/navs/:navId/publish', requireRole(...NAV_PUBLISH), asyncHandler(async (req, res) => res.json(await publishNav(req.db, req.params.navId, req.user))));
    // Asked for by one person, done when another approves: 202 with the request (201 with the new row only when an
    // administrator has switched the second approver off).
    router.post('/funds/navs/:navId/supersede', requireRole(...NAV_PUBLISH), asyncHandler(async (req, res) => {
      const { reason, ...payload } = pick(req.body, ['reason', 'nav_per_unit']);
      const out = await submitAction(req.db, req.user, { kind: NAV_SUPERSEDE, targetId: req.params.navId, payload, reason });
      if (out.pending) return res.status(202).json({ pending_approval: true, action_request: out.request });
      res.status(201).json(out.result);
    }));

    // Unit transactions (the list is cut down to the user's own clients)
    router.get('/funds/:id/unit-transactions', asyncHandler(async (req, res) => {
      const fund = await getFund(req.db, req.params.id);
      const rows = await listUnitTxns(req.db, fund.id, {
        status: text(req.query.status), kind: text(req.query.kind), investor_account_id: Number(req.query.investor_account_id) || null,
        from: dateParam(req.query.from, 'from'), to: dateParam(req.query.to, 'to'),
      });
      res.json({ rows: await filterVisible(req.db, req.user, rows, (r) => r.investor_account_id) });
    }));
    router.post('/funds/:id/subscribe', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const input = pick(req.body, ['investor_account_id', 'date', 'amount', 'class', 'fund_class_id', 'entry_load', 'entry_load_pct', 'narration', 'received_time']);
      res.status(201).json(await subscribe(req.db, { ...input, fund_id: req.params.id }, req.user));
    }));
    router.post('/funds/:id/redeem', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const input = pick(req.body, ['investor_account_id', 'date', 'units', 'amount', 'class', 'fund_class_id', 'exit_load', 'exit_load_pct', 'narration', 'received_time']);
      res.status(201).json(await redeem(req.db, { ...input, fund_id: req.params.id }, req.user));
    }));
    router.post('/funds/:id/transfer', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const input = pick(req.body, ['from_account_id', 'to_account_id', 'date', 'units', 'class', 'fund_class_id', 'narration']);
      res.status(201).json(await transferUnits(req.db, { ...input, fund_id: req.params.id }, req.user));
    }));
    router.post('/funds/:id/allot-pending', requireRole(...WRITE), asyncHandler(async (req, res) => res.json(await allotPending(req.db, req.params.id, req.body?.date, req.user))));
    router.post('/funds/unit-transactions/:txnId/cancel', requireRole(...WRITE), asyncHandler(async (req, res) => res.json(await cancelUnitTxn(req.db, req.params.txnId, pick(req.body, ['reason']), req.user))));
    router.post('/funds/drawdown-payments/:paymentId/subscribe', requireRole(...WRITE), asyncHandler(async (req, res) => {
      res.status(201).json(await subscribeFromDrawdownPayment(req.db, req.params.paymentId, req.user, { class: req.body?.class ?? null }));
    }));

    // Register and statements
    router.get('/funds/:id/register', asyncHandler(async (req, res) => res.json(await unitRegister(req.db, (await wholeFund(req)).id, dateParam(req.query.as_of, 'as_of') ?? await processingDate(req.db)))));
    router.get('/funds/:id/investors/:accountId/statement', asyncHandler(async (req, res) => {
      const accountId = Number(req.params.accountId) || 0;
      await assertAccountVisible(req.db, req.user, accountId, 'Account');
      const to = dateParam(req.query.to, 'to') ?? await processingDate(req.db);
      const fund = await getFund(req.db, req.params.id);
      const from = dateParam(req.query.from, 'from') ?? fund.launch_date ?? `${to.slice(0, 4)}-01-01`;
      res.json(await investorStatement(req.db, fund.id, accountId, from, to));
    }));
    router.get('/funds/investor-holdings/:accountId', asyncHandler(async (req, res) => {
      const accountId = Number(req.params.accountId) || 0;
      await assertAccountVisible(req.db, req.user, accountId, 'Account');
      res.json({ rows: await investorHoldings(req.db, accountId) });
    }));

    // Fund expenses accrued into the NAV, and payments against them (expenses.js)
    const EXPENSE_FIELDS = ['name', 'basis', 'annual_amount', 'rate_pct', 'accrue_from', 'accrue_to', 'notes'];
    router.get('/funds/:id/expenses', asyncHandler(async (req, res) => {
      const fund = await wholeFund(req);
      res.json(await listExpenses(req.db, fund.id, dateParam(req.query.as_of, 'as_of') ?? await processingDate(req.db)));
    }));
    router.post('/funds/:id/expenses', requireRole(...NAV_WRITE), asyncHandler(async (req, res) => {
      const fund = await wholeFund(req);
      res.status(201).json(await withTx((tx) => saveExpense(tx, fund, pick(req.body, EXPENSE_FIELDS), req.user)));
    }));
    router.put('/funds/:id/expenses/:expenseId', requireRole(...NAV_WRITE), asyncHandler(async (req, res) => {
      const fund = await wholeFund(req);
      res.json(await withTx((tx) => saveExpense(tx, fund, pick(req.body, EXPENSE_FIELDS), req.user, req.params.expenseId)));
    }));
    router.post('/funds/:id/expenses/:expenseId/payments', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const fund = await wholeFund(req);
      res.status(201).json(await withTx(async (tx) => {
        const expense = await getExpense(tx, req.params.expenseId, true);
        if (expense.fund_id !== fund.id) throw notFound('Expense');
        return payExpense(tx, fund, expense, pick(req.body, ['date', 'amount', 'narration']), req.user);
      }));
    }));
    router.post('/funds/:id/expense-payments/:paymentId/cancel', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const fund = await wholeFund(req);
      res.json(await withTx(async (tx) => {
        const owner = await tx.query('select e.fund_id from fund_expense_payment p join fund_expense e on e.id = p.fund_expense_id where p.id = $1', [Number(req.params.paymentId) || 0]);
        if (owner.rows[0]?.fund_id !== fund.id) throw notFound('Payment');
        return cancelExpensePayment(tx, req.params.paymentId, req.body?.reason, req.user);
      }));
    }));

    // Distributions (each is about every holder of the fund)
    router.get('/funds/:id/distributions', asyncHandler(async (req, res) => res.json({ rows: await listDistributions(req.db, (await wholeFund(req)).id) })));
    router.post('/funds/:id/distributions', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const input = pick(req.body, ['record_date', 'payment_date', 'kind', 'amount_per_unit', 'tds_rate', 'class', 'fund_class_id', 'notes']);
      res.status(201).json(await declareDistribution(req.db, { ...input, fund_id: req.params.id }, req.user));
    }));
    router.get('/funds/distributions/:distId', asyncHandler(async (req, res) => {
      const dist = await getDistribution(req.db, req.params.distId);
      if (!(await fundVisibleTo(req, dist.fund_id))) throw notFound('Distribution');
      res.json(dist);
    }));
    // Paying takes cash out of the fund account, so it waits for a second approver: 202 with the request.
    router.post('/funds/distributions/:distId/pay', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const out = await submitAction(req.db, req.user, { kind: DISTRIBUTION_PAY, targetId: req.params.distId, reason: req.body?.reason });
      if (out.pending) return res.status(202).json({ pending_approval: true, action_request: out.request });
      res.json(out.result);
    }));
    router.post('/funds/distributions/:distId/cancel', requireRole(...WRITE), asyncHandler(async (req, res) => res.json(await cancelDistribution(req.db, req.params.distId, req.user))));
  },
};
