// Corporate actions: definition (maker-checker CRUD), entitlement preview, application and reversal.

import { requireRole } from '../../auth.js';
import { insert, many, withTx } from '../../db.js';
import { asyncHandler, badRequest, rule } from '../../http.js';
import { accountFilter, assertUnrestricted, visibility } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { getResource, parseBody } from '../../lib/crud.js';
import { isDate } from '../../lib/dates.js';
import { D } from '../../lib/money.js';
import { registerReport } from '../../lib/reports.js';
import { KIND_LABELS, KINDS } from './plan.js';
import {
  applyCorporateAction, entitlements, getCorporateActionFull, listApplications, reverseCorporateAction, searchCorporateActions, validateCorporateAction,
} from './service.js';

export * from './service.js';
export * from './plan.js';
export { lotsAsOf } from './lots.js';

const WRITE = ['admin', 'operations'];
const MAX_BULK = 2000;
const MAX_APPLY_ACCOUNTS = 5000;
// A corporate action is about a security and reaches every account that holds it. Users limited to some clients
// read it (with per-account figures cut down to their clients) but cannot define, load, apply or reverse one.
const FIRM_WIDE = 'A corporate action applies to every holder, and your access is limited to some clients';
const firmWideOnly = (db, user) => assertUnrestricted(db, user, FIRM_WIDE);
const firmWide = Object.assign((req, res, next) => firmWideOnly(req.db, req.user).then(() => next(), next), { unrestrictedOnly: true });
const visibleAccounts = async (req) => accountFilter(await visibility(req.db, req.user));
const KIND_OPTIONS = KINDS.map((value) => ({ value, label: KIND_LABELS[value] }));
const STATUS_OPTIONS = ['draft', 'approved', 'applied', 'reversed'].map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1) }));

const dec = (name, label, extra = {}) => ({ name, label, type: 'decimal', list: false, ...extra });
const date = (name, label, extra = {}) => ({ name, label, type: 'date', ...extra });

// The label in pickers and the approvals inbox: "Cash dividend, <security>, 2026-03-31". The kind is given by its
// name, never the stored code, and the date stays 'YYYY-MM-DD' for the web app to format.
const sqlText = (v) => `'${String(v).replaceAll("'", "''")}'`;
const LABEL_SQL = `(case t.kind ${KINDS.map((k) => `when ${sqlText(k)} then ${sqlText(KIND_LABELS[k])}`).join(' ')} else t.kind end)`
  + " || coalesce(', ' || (select sec.name from security sec where sec.id = t.security_id), '')"
  + " || coalesce(', ' || coalesce(t.ex_date, t.record_date, t.effective_date, t.payment_date)::text, '')";

const resource = {
  name: 'corporate-actions', table: 'corporate_action', label: 'Corporate action', labelPlural: 'Corporate actions', group: 'Operations',
  // The module has its own screens at /corporate-actions.
  hidden: true,
  labelSql: LABEL_SQL, labelField: 'kind',
  defaultSort: 'id', approval: true, writeRoles: WRITE,
  scope: false, // the definition holds no client; per-account results are served by the routes below
  async beforeSave(db, data, { user, existing }) {
    await firmWideOnly(db, user);
    return validateCorporateAction(db, data, { existing });
  },
  async afterApprove(db, row) {
    await db.query("update corporate_action set status = 'approved' where id = $1 and status = 'draft'", [row.id]);
    row.status = 'approved';
  },
  async beforeDelete(db, row, { user }) {
    await firmWideOnly(db, user);
    if (row.status !== 'draft' && row.status !== 'approved') throw rule(`A corporate action that has been ${row.status} cannot be deleted`);
    const used = await many(db, 'select 1 from corporate_action_application where corporate_action_id = $1 limit 1', [row.id]);
    if (used.length) throw rule('This corporate action has application records and cannot be deleted');
  },
  fields: [
    { name: 'security_id', label: 'Security', type: 'ref', resource: 'securities', required: true },
    { name: 'kind', label: 'Kind', type: 'select', options: KIND_OPTIONS, required: true },
    date('ex_date', 'Ex-date'), date('record_date', 'Record date'), date('effective_date', 'Effective date'), date('payment_date', 'Payment date'),
    dec('ratio_old', 'Ratio: held'), dec('ratio_new', 'Ratio: received'),
    dec('rate', 'Rate'), { name: 'rate_is_percent', label: 'Rate is a percent of face value', type: 'boolean', default: false, list: false },
    { name: 'new_security_id', label: 'New security', type: 'ref', resource: 'securities', list: false },
    dec('cost_split_pct', 'Cost moved to the new security, percent'),
    { name: 'taxable', label: 'Taxable', type: 'boolean', default: true, list: false },
    dec('tds_rate', 'Tax deducted at source, percent'),
    dec('tds_rate_non_resident', 'Tax deducted for non-resident accounts, percent', { list: false, help: 'Leave empty to use the same rate for everyone' }),
    dec('tds_threshold', 'No tax deducted up to (amount per account)', { list: false, help: 'Resident accounts whose amount on this action is at or below this are paid in full' }),
    { name: 'fraction_handling', label: 'Fractions', type: 'select', default: 'drop', list: false, options: [{ value: 'drop', label: 'Dropped' }, { value: 'cash', label: 'Paid in cash' }] },
    dec('fraction_rate', 'Fraction price'),
    { name: 'payout_option', label: 'Fund dividend option', type: 'select', list: false, options: [{ value: 'payout', label: 'Paid out' }, { value: 'reinvest', label: 'Reinvested' }] },
    dec('reinvest_price', 'Reinvestment NAV'),
    dec('redemption_pct', 'Percent redeemed'),
    { name: 'include_accrued', label: 'Pay accrued interest with the redemption', type: 'boolean', default: false, list: false },
    { name: 'payload', label: 'New name, code or ISIN', type: 'json', default: {}, list: false },
    { name: 'notes', label: 'Notes', type: 'textarea', list: false },
    { name: 'status', label: 'Status', type: 'select', options: STATUS_OPTIONS, readOnly: true },
    { name: 'system_generated', label: 'Created by daily processing', type: 'boolean', readOnly: true, list: false },
  ],
};

const blank = (v) => v === undefined || v === null || v === '';

/**
 * Create many draft corporate actions (a vendor file turned into JSON rows). Each row is a corporate action body that
 * may name its securities by `security_code` / `isin` and `new_security_code` instead of ids. Good rows are saved as
 * drafts awaiting approval; bad rows are reported with their index.
 * @returns { received, created, failed, ids, errors: [{ index, message, details? }] }
 */
export async function bulkCreateCorporateActions(db, rows, user) {
  const def = getResource('corporate-actions') ?? resource;
  if (!Array.isArray(rows) || rows.length > MAX_BULK) throw badRequest(`Send at most ${MAX_BULK} corporate actions at a time`);
  const errors = [];
  const ids = [];
  const securities = await many(db, 'select id, code, upper(isin) as isin from security');
  const byCode = new Map(securities.map((s) => [s.code, s.id]));
  const byIsin = new Map();
  for (const s of securities) if (s.isin) byIsin.set(s.isin, [...(byIsin.get(s.isin) || []), s.id]);
  for (let index = 0; index < rows.length; index += 1) {
    const raw = rows[index];
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('Each row must be an object');
      const row = { ...raw };
      if (blank(row.security_id)) {
        if (!blank(row.security_code)) row.security_id = byCode.get(String(row.security_code));
        else if (!blank(row.isin)) {
          const hits = byIsin.get(String(row.isin).toUpperCase()) || [];
          if (hits.length > 1) throw badRequest(`ISIN ${row.isin} matches more than one security; use the security code`);
          [row.security_id] = hits;
        }
        if (blank(row.security_id)) throw badRequest('Security not found', [{ path: 'security_id', message: 'Give security_id, security_code or isin of an existing security' }]);
      }
      if (blank(row.new_security_id) && !blank(row.new_security_code)) {
        row.new_security_id = byCode.get(String(row.new_security_code));
        if (blank(row.new_security_id)) throw badRequest('New security not found', [{ path: 'new_security_code', message: 'Not found' }]);
      }
      const data = parseBody(def, row);
      const created = await withTx(async (tx) => {
        await validateCorporateAction(tx, data, { existing: null });
        const saved = await insert(tx, 'corporate_action', { ...data, approval_status: 'pending', created_by: user?.id ?? null, updated_by: user?.id ?? null });
        await audit(tx, user, 'corporate_action', saved.id, 'create', null, saved);
        return saved;
      });
      ids.push(created.id);
    } catch (err) {
      if (!err.status) console.error(err);
      errors.push({ index, message: err.status ? err.message : 'Could not save this row', details: err.details });
    }
  }
  return { received: rows.length, created: ids.length, failed: errors.length, ids, errors };
}

const moneyCol = (key, label) => ({ key, label, type: 'money' });
const qtyCol = (key, label) => ({ key, label, type: 'quantity' });

function registerReports() {
  registerReport({
    code: 'corporate-action-entitlements',
    name: 'Corporate action entitlements',
    category: 'Operations',
    description: 'What one corporate action gives each account that held the security on the entitlement date',
    coverage: true,
    params: [{ name: 'corporate_action_id', label: 'Corporate action', type: 'ref', resource: 'corporate-actions', required: true }],
    async run(db, { accountIds, params }) {
      const ca = await getCorporateActionFull(db, params.corporate_action_id);
      const result = await entitlements(db, ca.id, { accountIds });
      return {
        title: 'Corporate action entitlements',
        subtitle: `${ca.kind_label}: ${ca.security_code} ${ca.security_name}, holders on ${result.holding_date ?? 'n/a'}`,
        columns: [
          { key: 'account_code', label: 'Account' }, { key: 'account_name', label: 'Name' }, qtyCol('holding', 'Holding'),
          qtyCol('entitled_quantity', 'Entitlement'), moneyCol('cash', 'Cash'), moneyCol('tds', 'Tax deducted'), moneyCol('net_cash', 'Net cash'),
          qtyCol('fraction', 'Fraction'), moneyCol('fraction_cash', 'Fraction cash'), { key: 'application_status', label: 'Applied' },
        ],
        rows: result.rows.map((r) => ({ ...r, application_status: r.application_status ?? 'not applied' })),
        totals: {
          holding: result.totals.holding, entitled_quantity: result.totals.entitled_quantity, cash: result.totals.cash, tds: result.totals.tds,
          net_cash: result.totals.net_cash, fraction_cash: result.totals.fraction_cash,
        },
        notes: [`Status: ${ca.status}. Transactions are dated ${result.posting_date ?? 'n/a'}.`],
      };
    },
  });

  registerReport({
    code: 'corporate-actions-applied',
    name: 'Corporate actions applied',
    category: 'Accounting',
    description: 'Corporate actions applied to the accounts in a period, with the units and cash each account received',
    coverage: true,
    params: [
      { name: 'from', label: 'From', type: 'date', required: true, default: 'month_start' },
      { name: 'to', label: 'To', type: 'date', required: true, default: 'processing_date' },
    ],
    async run(db, { accountIds, params }) {
      const rows = await many(db, `
        select coalesce(ca.payment_date, ca.effective_date, ca.ex_date, ca.record_date) as date, ca.kind, ca.ex_date, s.code as security_code, s.name as security_name,
               a.code as account_code, a.name as account_name, p.status, p.entitled_quantity,
               p.result->>'holding' as holding, p.result->>'cash' as cash, p.result->>'tds' as tds, p.result->>'net_cash' as net_cash,
               coalesce(array_length(p.txn_ids, 1), 0) as transactions
        from corporate_action_application p
        join corporate_action ca on ca.id = p.corporate_action_id
        join security s on s.id = ca.security_id
        join account a on a.id = p.account_id
        where p.account_id = any($1) and p.status in ('applied', 'reversed')
          and coalesce(ca.payment_date, ca.effective_date, ca.ex_date, ca.record_date) between $2 and $3
        order by 1, ca.id, a.code`, [accountIds, params.from, params.to]);
      const applied = rows.filter((r) => r.status === 'applied');
      const sum = (key) => applied.reduce((s, r) => s.plus(D(r[key])), D(0)).toFixed(4);
      return {
        title: 'Corporate actions applied',
        subtitle: `${params.from} to ${params.to}`,
        columns: [
          { key: 'date', label: 'Date', type: 'date' }, { key: 'kind_label', label: 'Kind' }, { key: 'security_code', label: 'Security' },
          { key: 'security_name', label: 'Security name' }, { key: 'account_code', label: 'Account' }, { key: 'account_name', label: 'Name' },
          qtyCol('holding', 'Holding'), qtyCol('entitled_quantity', 'Units'), moneyCol('cash', 'Cash'), moneyCol('tds', 'Tax deducted'),
          moneyCol('net_cash', 'Net cash'), { key: 'transactions', label: 'Transactions', type: 'integer' }, { key: 'status', label: 'Status' },
        ],
        rows: rows.map((r) => ({ ...r, kind_label: KIND_LABELS[r.kind] })),
        totals: { cash: sum('cash'), tds: sum('tds'), net_cash: sum('net_cash') },
        notes: ['Totals leave out reversed applications.'],
      };
    },
  });
}

export default {
  name: 'corporate-actions',
  resources: [resource],
  register(router) {
    registerReports();

    router.get('/corporate-actions/search', asyncHandler(async (req, res) => {
      const { from, to, kind } = req.query;
      for (const [k, v] of Object.entries({ from, to })) if (v && !isDate(v)) throw badRequest(`${k} must be a date (YYYY-MM-DD)`, [{ path: k, message: 'Not a date' }]);
      if (kind && !KINDS.includes(kind)) throw badRequest('Unknown kind', [{ path: 'kind', message: 'Unknown kind' }]);
      res.json(await searchCorporateActions(req.db, { ...req.query, from, to, kind }, await visibleAccounts(req)));
    }));

    router.post('/corporate-actions/bulk', requireRole(...WRITE), firmWide, asyncHandler(async (req, res) => {
      const rows = Array.isArray(req.body) ? req.body : req.body?.rows;
      if (!Array.isArray(rows)) throw badRequest('Send an array of corporate actions, or { rows: [...] }');
      if (rows.length > MAX_BULK) throw badRequest(`Send at most ${MAX_BULK} corporate actions at a time`);
      res.json(await bulkCreateCorporateActions(req.db, rows, req.user));
    }));

    // Per-account figures: a user limited to some clients gets the rows, totals and counts of those clients only.
    router.get('/corporate-actions/:id/full', asyncHandler(async (req, res) => res.json(await getCorporateActionFull(req.db, req.params.id, await visibleAccounts(req)))));
    router.get('/corporate-actions/:id/entitlements', asyncHandler(async (req, res) => {
      res.json(await entitlements(req.db, req.params.id, { accountIds: await visibleAccounts(req) }));
    }));
    router.get('/corporate-actions/:id/applications', asyncHandler(async (req, res) => {
      const accountIds = await visibleAccounts(req);
      const ca = await getCorporateActionFull(req.db, req.params.id, accountIds);
      res.json({ rows: await listApplications(req.db, ca.id, accountIds) });
    }));

    router.post('/corporate-actions/:id/apply', requireRole(...WRITE), firmWide, asyncHandler(async (req, res) => {
      const accountIds = req.body?.account_ids ?? req.body?.accountIds ?? null;
      const isId = (n) => (typeof n === 'number' || typeof n === 'string') && Number.isSafeInteger(Number(n)) && Number(n) > 0;
      if (accountIds !== null && (!Array.isArray(accountIds) || accountIds.length > MAX_APPLY_ACCOUNTS || !accountIds.every(isId))) {
        throw badRequest(`account_ids must be a list of at most ${MAX_APPLY_ACCOUNTS} account ids`, [{ path: 'account_ids', message: 'Not valid' }]);
      }
      res.json(await applyCorporateAction(req.db, req.params.id, req.user, { accountIds }));
    }));

    router.post('/corporate-actions/:id/reverse', requireRole(...WRITE), firmWide, asyncHandler(async (req, res) => {
      res.json(await reverseCorporateAction(req.db, req.params.id, req.user, req.body?.reason));
    }));
  },
};
