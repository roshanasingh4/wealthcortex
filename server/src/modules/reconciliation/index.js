// Reconciliation routes and reports. Matching lives in match.js, the runs in service.js.
import { requireRole } from '../../auth.js';
import { many, one, withTx } from '../../db.js';
import { asyncHandler, badRequest, notFound } from '../../http.js';
import { requireUnrestricted } from '../../lib/access.js';
import { registerReport } from '../../lib/reports.js';
import { downloadHeaders } from '../../lib/safeCell.js';
import { ageBuckets } from './match.js';
import {
  BREAK_STATUSES, KINDS, REASON_CODES, addComment, ageingSummary, assignBreaks, breakLabel, breaksCsv, getBreak, getRun, holdingsStatement, listBreaks, listComments, listRuns,
  reopenRun, rerunRecon, runRecon, setBreakStatus, signOffRun,
} from './service.js';
import './templates.js';

export * from './service.js';
export { ageBucket, ageBuckets, compareBalances, matchTransactions, toleranceOf, withinTolerance } from './match.js';
export { TEMPLATE_FOR_KIND } from './templates.js';

const WRITE = ['admin', 'operations'];
// The reports below list every client's breaks: for the roles that work on reconciliation, and (being reports
// without a coverage) refused by the report runner to users whose access is limited to some clients.
const REPORT_ROLES = ['operations', 'checker', 'compliance'];
// Signing a run off is the second pair of eyes: operations or a checker, and never the person who ran it.
const SIGN_OFF = ['admin', 'operations', 'checker'];

const KIND_OPTIONS = [{ value: 'holdings', label: 'Holdings' }, { value: 'cash', label: 'Cash' }, { value: 'transactions', label: 'Transactions' }];

/**
 * Tolerance rules are a declared master with maker-checker: a wider tolerance hides differences, so a new or
 * edited rule counts only once somebody else has approved it.
 */
const toleranceResource = {
  scope: false, // firm-level settings, not client data
  name: 'recon-tolerances', table: 'recon_tolerance', label: 'Reconciliation tolerance', labelPlural: 'Reconciliation tolerances', group: 'Reference',
  labelField: 'kind', searchFields: ['kind'], approval: true, writeRoles: ['admin', 'operations'],
  fields: [
    { name: 'kind', label: 'Reconciliation', type: 'select', options: KIND_OPTIONS, required: true },
    { name: 'security_type_id', label: 'Security type', type: 'ref', resource: 'security-types', help: 'Leave empty for the rule that applies to everything else of this kind. Not used for cash' },
    { name: 'abs_tolerance', label: 'Absolute tolerance', type: 'decimal', default: '0', help: 'Units for holdings, money for cash and for the amount of a transaction' },
    { name: 'pct_tolerance', label: 'Percentage tolerance', type: 'decimal', default: '0', help: 'Percent of the figure on the statement. A difference within either tolerance is a match' },
    { name: 'date_window_days', label: 'Days apart', type: 'integer', default: 0, help: 'Transactions, on the rule without a security type: how many days the two dates may differ (0 to 10)' },
    { name: 'group_matching', label: 'Match several lines with one', type: 'boolean', default: true, help: 'Transactions, on the rule without a security type: part fills on one side may add up to one line on the other' },
    { name: 'active', label: 'Active', type: 'boolean', default: true },
  ],
  async beforeSave(db, data) {
    const details = [];
    const figure = (name, max) => {
      if (data[name] === undefined || data[name] === null || data[name] === '') return;
      if (!/^\d{1,12}(\.\d{1,6})?$/.test(String(data[name])) || Number(data[name]) > max) details.push({ path: name, message: `Must be between 0 and ${max}` });
    };
    figure('abs_tolerance', 999999999999);
    figure('pct_tolerance', 100);
    if (data.date_window_days !== undefined && data.date_window_days !== null && !(Number(data.date_window_days) >= 0 && Number(data.date_window_days) <= 10)) {
      details.push({ path: 'date_window_days', message: 'Must be between 0 and 10' });
    }
    if (data.kind === 'cash' && data.security_type_id) details.push({ path: 'security_type_id', message: 'A cash reconciliation has no securities: leave this empty' });
    if (details.length) throw badRequest('Some fields are not valid', details);
  },
};

function registerReports() {
  registerReport({
    code: 'recon-open-breaks',
    name: 'Open reconciliation breaks',
    category: 'Operations',
    description: 'Differences against custodian and bank statements that nobody has explained or resolved yet.',
    coverage: false,
    roles: REPORT_ROLES,
    params: [
      { name: 'from', label: 'Runs made from', type: 'date', required: true, default: 'month_start' },
      { name: 'kind', label: 'Reconciliation', type: 'select', options: KINDS.map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1) })) },
    ],
    async run(db, { params }) {
      const rows = await many(
        db,
        `select r.id as run_id, r.kind, coalesce(r.as_of, r.period_to) as run_date, a.code as account_code, a.name as account_name, s.code as security_code, s.name as security_name,
                k.key, k.break_type, k.ours, k.theirs, k.difference, k.created_at::date as found_on
         from recon_break k join recon_run r on r.id = k.recon_run_id
         left join account a on a.id = k.account_id left join security s on s.id = k.security_id
         where k.status = 'open' and r.created_at >= $1::date and ($2::text is null or r.kind = $2)
         order by r.id, a.code, s.code, k.id`,
        [params.from, params.kind || null],
      );
      return {
        title: 'Open reconciliation breaks',
        subtitle: `Runs made since ${params.from}`,
        columns: [
          { key: 'run_id', label: 'Run', type: 'integer' }, { key: 'kind', label: 'Reconciliation', type: 'text' }, { key: 'run_date', label: 'Statement date', type: 'date' },
          { key: 'account_code', label: 'Account', type: 'text' }, { key: 'security_code', label: 'Security', type: 'text' }, { key: 'security_name', label: 'Security name', type: 'text' },
          { key: 'break', label: 'Break', type: 'text' }, { key: 'ours', label: 'Ours', type: 'quantity' }, { key: 'theirs', label: 'Theirs', type: 'quantity' },
          { key: 'difference', label: 'Difference', type: 'quantity' }, { key: 'found_on', label: 'Found on', type: 'date' },
        ],
        rows: rows.map((r) => ({ ...r, break: breakLabel(r.break_type) })),
        notes: ['Ours is the books, theirs is the statement. Difference = ours - theirs. Cash breaks are amounts, the others quantities.'],
      };
    },
  });

  registerReport({
    code: 'recon-break-ageing',
    name: 'Reconciliation break ageing',
    category: 'Operations',
    description: 'Open reconciliation breaks by how long they have been open, oldest first, with who is looking into each.',
    coverage: false,
    roles: REPORT_ROLES,
    params: [{ name: 'kind', label: 'Reconciliation', type: 'select', options: KIND_OPTIONS }],
    async run(db, { params }) {
      const kind = KINDS.includes(params.kind) ? params.kind : '';
      const summary = await ageingSummary(db, null, { kind: kind || null });
      const { rows } = await listBreaks(db, { status: 'open', current: '1', sort: 'age', kind, pageSize: 1000 });
      const counts = summary.buckets.map((b) => `${b.label}: ${summary.rows.reduce((n, r) => n + r[b.key], 0)}`).join('; ');
      return {
        title: 'Reconciliation break ageing',
        subtitle: `${summary.total} open ${summary.total === 1 ? 'break' : 'breaks'}`,
        columns: [
          { key: 'first_seen_on', label: 'First seen', type: 'date' }, { key: 'age_days', label: 'Days open', type: 'integer' }, { key: 'kind', label: 'Reconciliation', type: 'text' },
          { key: 'recon_run_id', label: 'Run', type: 'integer' }, { key: 'account_code', label: 'Account', type: 'text' }, { key: 'security_code', label: 'Security', type: 'text' },
          { key: 'break', label: 'Break', type: 'text' }, { key: 'difference', label: 'Difference', type: 'quantity' }, { key: 'assigned_to_name', label: 'Assigned to', type: 'text' },
        ],
        rows: rows.map((r) => ({ ...r, break: breakLabel(r.break_type) })),
        notes: [counts, 'Age is counted from the date a break was first seen, carried from run to run. A holdings or cash break replaced by a later run of the same account is left out.',
          ...(summary.total > rows.length ? [`Only the ${rows.length} oldest breaks are listed.`] : [])],
      };
    },
  });

  registerReport({
    code: 'recon-holdings-statement',
    name: 'Holdings reconciliation statement',
    category: 'Operations',
    description: 'Every holding on a custodian statement beside the books: quantity held, quantity reported and the difference.',
    coverage: false,
    roles: REPORT_ROLES,
    params: [{ name: 'recon_run_id', label: 'Reconciliation run', type: 'integer', help: 'Leave empty for the latest holdings reconciliation' }],
    async run(db, { params }) {
      let id = Number(params.recon_run_id) || null;
      if (!id) id = (await one(db, "select id from recon_run where kind = 'holdings' and status = 'done' order by id desc limit 1"))?.id;
      if (!id) throw notFound('Holdings reconciliation run');
      const { run, lines } = await holdingsStatement(db, id);
      const breaks = lines.filter((l) => l.status !== 'matched').length;
      return {
        title: 'Holdings reconciliation statement',
        subtitle: `Run ${run.id}${run.as_of ? `, as of ${run.as_of}` : ''}${run.file_name ? `, ${run.file_name}` : ''}`,
        columns: [
          { key: 'account_code', label: 'Account', type: 'text' }, { key: 'security_code', label: 'Security', type: 'text' }, { key: 'security_name', label: 'Security name', type: 'text' },
          { key: 'isin', label: 'ISIN', type: 'text' }, { key: 'date', label: 'As of', type: 'date' }, { key: 'ours', label: 'Books', type: 'quantity' },
          { key: 'theirs', label: 'Custodian', type: 'quantity' }, { key: 'difference', label: 'Difference', type: 'quantity' },
          { key: 'result', label: 'Result', type: 'text' }, { key: 'note', label: 'Note', type: 'text' },
        ],
        rows: lines.map((l) => ({ ...l, result: l.status === 'matched' ? 'Matched' : `${breakLabel(l.status)}${l.break_status && l.break_status !== 'open' ? ` (${l.break_status})` : ''}` })),
        notes: [`${lines.length} lines compared, ${lines.length - breaks} matched, ${breaks} with a difference. Tolerance ${Number(run.tolerance)} units.`,
          'The books are read as they stand now, so differences corrected since the run no longer show.'],
      };
    },
  });
}

export default {
  name: 'reconciliation',
  resources: [toleranceResource],

  register(router) {
    registerReports();

    router.get('/recon/meta', (req, res) => res.json({ kinds: KINDS, break_statuses: BREAK_STATUSES, reason_codes: REASON_CODES, age_buckets: ageBuckets() }));

    // A run compares one whole statement file (every client on it) with the books, and its counts and its export
    // cover all of them. It cannot be cut down to one client, so runs are for users who see every client: the
    // others get a 403 here and work from the list of breaks, which is cut down to their own accounts.
    const whole = requireUnrestricted;
    const runInput = (body) => ({ kind: body?.kind, batch_id: body?.batch_id ?? body?.batchId, as_of: body?.as_of ?? body?.asOf, from: body?.from, to: body?.to, tolerance: body?.tolerance });

    router.post('/recon/runs', requireRole(...WRITE), whole, asyncHandler(async (req, res) => {
      const run = await withTx((tx) => runRecon(tx, runInput(req.body), req.user));
      res.status(201).json(await getRun(req.db, run.id));
    }));
    router.get('/recon/runs', whole, asyncHandler(async (req, res) => res.json(await listRuns(req.db, req.query))));
    router.get('/recon/runs/:id', whole, asyncHandler(async (req, res) => res.json(await getRun(req.db, req.params.id))));
    router.post('/recon/runs/:id/rerun', requireRole(...WRITE), whole, asyncHandler(async (req, res) => {
      const run = await withTx((tx) => rerunRecon(tx, req.params.id, req.user));
      res.json(await getRun(req.db, run.id));
    }));
    // Sign-off: a second person confirms that every break of the run is explained or resolved. Reopening takes it back.
    router.post('/recon/runs/:id/sign-off', requireRole(...SIGN_OFF), whole, asyncHandler(async (req, res) => {
      const run = await withTx((tx) => signOffRun(tx, req.params.id, { note: req.body?.note }, req.user));
      res.json(await getRun(req.db, run.id));
    }));
    router.post('/recon/runs/:id/reopen', requireRole(...SIGN_OFF), whole, asyncHandler(async (req, res) => {
      const run = await withTx((tx) => reopenRun(tx, req.params.id, { reason: req.body?.reason }, req.user));
      res.json(await getRun(req.db, run.id));
    }));
    router.get('/recon/runs/:id/breaks.csv', whole, asyncHandler(async (req, res) => {
      const text = await breaksCsv(req.db, req.params.id);
      res.set(downloadHeaders(`reconciliation-${Number(req.params.id) || 0}-breaks.csv`, 'text/csv; charset=utf-8'));
      res.send(text);
    }));

    // Breaks belong to one account each: lists are cut down to the user's coverage and a break outside it is a 404.
    router.get('/recon/breaks', asyncHandler(async (req, res) => res.json(await listBreaks(req.db, req.query, req.user))));
    // Several breaks at once: { ids: [..], status, note }.
    // Open breaks by age, cut down to the user's coverage like the list.
    router.get('/recon/ageing', asyncHandler(async (req, res) => res.json(await ageingSummary(req.db, req.user, { kind: typeof req.query.kind === 'string' ? req.query.kind : null }))));
    router.post('/recon/breaks/bulk', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const rows = await withTx((tx) => setBreakStatus(tx, req.body?.ids, { status: req.body?.status, note: req.body?.note, reason_code: req.body?.reason_code }, req.user));
      res.json({ updated: rows.length, rows });
    }));
    // Give several breaks to one person: { ids: [..], assigned_to } (null takes them back).
    router.post('/recon/breaks/assign', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const rows = await withTx((tx) => assignBreaks(tx, req.body?.ids, req.body?.assigned_to, req.user));
      res.json({ updated: rows.length, rows });
    }));
    router.get('/recon/breaks/:id', asyncHandler(async (req, res) => res.json(await getBreak(req.db, req.params.id, req.user))));
    router.get('/recon/breaks/:id/comments', asyncHandler(async (req, res) => res.json(await listComments(req.db, req.params.id, req.user))));
    router.post('/recon/breaks/:id/comments', requireRole(...WRITE), asyncHandler(async (req, res) => {
      res.status(201).json(await withTx((tx) => addComment(tx, req.params.id, req.body?.body, req.user)));
    }));
    router.put('/recon/breaks/:id', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const [row] = await withTx((tx) => setBreakStatus(tx, [Number(req.params.id) || 0], { status: req.body?.status, note: req.body?.note, reason_code: req.body?.reason_code }, req.user));
      res.json(row);
    }));
  },
};
