// Funds: unitized pooled vehicles. Routes under /api/funds; arithmetic in calc.js, everything else in service.js.

import { requireRole } from '../../auth.js';
import { asyncHandler, badRequest } from '../../http.js';
import { isDate } from '../../lib/dates.js';
import './reports.js';
import {
  allotPending, cancelDistribution, cancelUnitTxn, checkFund, commitmentStatus, computeNav, declareDistribution, fundInvestors, fundSummary, getDistribution, getFund,
  investorHoldings, investorStatement, listClasses, listDistributions, listFunds, listNavs, listUnitTxns, navSeries, netAssetStatement, payDistribution, publishNav, redeem,
  subscribe, subscribeFromDrawdownPayment, supersedeNav, transferUnits, unitRegister,
} from './service.js';

export * from './service.js';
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

const resources = [
  {
    name: 'funds', table: 'fund', label: 'Fund', labelPlural: 'Funds', group: 'Portfolio', hidden: true, searchFields: ['name'], defaultSort: 'name',
    writeRoles: WRITE, beforeSave: checkFund, noDelete: true,
    fields: [
      { name: 'name', label: 'Name', type: 'text', required: true },
      { name: 'strategy_id', label: 'Strategy', type: 'ref', resource: 'strategies', required: true, unique: true, help: 'A strategy of kind AIF' },
      { name: 'fund_account_id', label: 'Fund account', type: 'ref', resource: 'accounts', required: true, help: 'The account with service type "fund account" that holds the assets' },
      { name: 'unit_face_value', label: 'Unit face value', type: 'decimal', default: '10', help: 'The NAV before any units exist' },
      { name: 'unit_precision', label: 'Unit decimals', type: 'integer', default: 4 },
      { name: 'unit_rounding', label: 'Unit rounding', type: 'select', default: 'half_up', options: [{ value: 'half_up', label: 'Round half up' }, { value: 'down', label: 'Round down' }] },
      { name: 'nav_frequency', label: 'NAV frequency', type: 'select', default: 'daily', options: [{ value: 'daily', label: 'Daily' }, { value: 'weekly', label: 'Weekly' }, { value: 'monthly', label: 'Monthly' }] },
      { name: 'launch_date', label: 'Launch date', type: 'date' },
      { name: 'classes_enabled', label: 'Unit classes', type: 'boolean', default: false },
      { name: 'status', label: 'Status', type: 'select', default: 'active', options: [{ value: 'active', label: 'Active' }, { value: 'closed', label: 'Closed' }] },
    ],
  },
  {
    name: 'fund-classes', table: 'fund_class', label: 'Unit class', labelPlural: 'Unit classes', group: 'Portfolio', hidden: true, labelField: 'code', searchFields: ['code', 'name'],
    writeRoles: WRITE,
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
    // The list with headline figures (the CRUD list at /funds stays for pickers and plain rows).
    router.get('/funds/overview', asyncHandler(async (req, res) => res.json({ rows: await listFunds(req.db) })));

    router.get('/funds/:id/summary', asyncHandler(async (req, res) => res.json(await fundSummary(req.db, req.params.id))));
    router.get('/funds/:id/classes', asyncHandler(async (req, res) => res.json({ rows: await listClasses(req.db, (await getFund(req.db, req.params.id)).id) })));
    router.get('/funds/:id/investors', asyncHandler(async (req, res) => res.json({ rows: await fundInvestors(req.db, await getFund(req.db, req.params.id)) })));
    router.get('/funds/:id/commitments', asyncHandler(async (req, res) => res.json(await commitmentStatus(req.db, req.params.id, dateParam(req.query.as_of, 'as_of')))));
    router.get('/funds/:id/net-assets', asyncHandler(async (req, res) => res.json(await netAssetStatement(req.db, req.params.id, dateParam(req.query.as_of, 'as_of') ?? await processingDate(req.db)))));

    // NAV
    router.post('/funds/:id/nav/compute', requireRole(...NAV_WRITE), asyncHandler(async (req, res) => res.status(201).json(await computeNav(req.db, req.params.id, req.body?.date, req.user))));
    router.get('/funds/:id/nav', asyncHandler(async (req, res) => {
      const fund = await getFund(req.db, req.params.id);
      res.json({ rows: await listNavs(req.db, fund.id, { status: req.query.status, from: dateParam(req.query.from, 'from'), to: dateParam(req.query.to, 'to') }) });
    }));
    router.get('/funds/:id/nav-series', asyncHandler(async (req, res) => {
      const fund = await getFund(req.db, req.params.id);
      res.json({ rows: await navSeries(req.db, fund.id, { from: dateParam(req.query.from, 'from'), to: dateParam(req.query.to, 'to') }) });
    }));
    router.post('/funds/navs/:navId/publish', requireRole(...NAV_PUBLISH), asyncHandler(async (req, res) => res.json(await publishNav(req.db, req.params.navId, req.user))));
    router.post('/funds/navs/:navId/supersede', requireRole(...NAV_PUBLISH), asyncHandler(async (req, res) => res.status(201).json(await supersedeNav(req.db, req.params.navId, req.body ?? {}, req.user))));

    // Unit transactions
    router.get('/funds/:id/unit-transactions', asyncHandler(async (req, res) => {
      const fund = await getFund(req.db, req.params.id);
      res.json({ rows: await listUnitTxns(req.db, fund.id, { ...req.query, from: dateParam(req.query.from, 'from'), to: dateParam(req.query.to, 'to') }) });
    }));
    router.post('/funds/:id/subscribe', requireRole(...WRITE), asyncHandler(async (req, res) => res.status(201).json(await subscribe(req.db, { ...req.body, fund_id: req.params.id }, req.user))));
    router.post('/funds/:id/redeem', requireRole(...WRITE), asyncHandler(async (req, res) => res.status(201).json(await redeem(req.db, { ...req.body, fund_id: req.params.id }, req.user))));
    router.post('/funds/:id/transfer', requireRole(...WRITE), asyncHandler(async (req, res) => res.status(201).json(await transferUnits(req.db, { ...req.body, fund_id: req.params.id }, req.user))));
    router.post('/funds/:id/allot-pending', requireRole(...WRITE), asyncHandler(async (req, res) => res.json(await allotPending(req.db, req.params.id, req.body?.date, req.user))));
    router.post('/funds/unit-transactions/:txnId/cancel', requireRole(...WRITE), asyncHandler(async (req, res) => res.json(await cancelUnitTxn(req.db, req.params.txnId, req.body ?? {}, req.user))));
    router.post('/funds/drawdown-payments/:paymentId/subscribe', requireRole(...WRITE), asyncHandler(async (req, res) => {
      res.status(201).json(await subscribeFromDrawdownPayment(req.db, req.params.paymentId, req.user, { class: req.body?.class ?? null }));
    }));

    // Register and statements
    router.get('/funds/:id/register', asyncHandler(async (req, res) => res.json(await unitRegister(req.db, req.params.id, dateParam(req.query.as_of, 'as_of') ?? await processingDate(req.db)))));
    router.get('/funds/:id/investors/:accountId/statement', asyncHandler(async (req, res) => {
      const to = dateParam(req.query.to, 'to') ?? await processingDate(req.db);
      const fund = await getFund(req.db, req.params.id);
      const from = dateParam(req.query.from, 'from') ?? fund.launch_date ?? `${to.slice(0, 4)}-01-01`;
      res.json(await investorStatement(req.db, fund.id, req.params.accountId, from, to));
    }));
    router.get('/funds/investor-holdings/:accountId', asyncHandler(async (req, res) => res.json({ rows: await investorHoldings(req.db, req.params.accountId) })));

    // Distributions
    router.get('/funds/:id/distributions', asyncHandler(async (req, res) => res.json({ rows: await listDistributions(req.db, (await getFund(req.db, req.params.id)).id) })));
    router.post('/funds/:id/distributions', requireRole(...WRITE), asyncHandler(async (req, res) => res.status(201).json(await declareDistribution(req.db, { ...req.body, fund_id: req.params.id }, req.user))));
    router.get('/funds/distributions/:distId', asyncHandler(async (req, res) => res.json(await getDistribution(req.db, req.params.distId))));
    router.post('/funds/distributions/:distId/pay', requireRole(...WRITE), asyncHandler(async (req, res) => res.json(await payDistribution(req.db, req.params.distId, req.user))));
    router.post('/funds/distributions/:distId/cancel', requireRole(...WRITE), asyncHandler(async (req, res) => res.json(await cancelDistribution(req.db, req.params.distId, req.user))));
  },
};
