// Reconciliation routes and reports. Matching lives in match.js, the runs in service.js.
import { requireRole } from '../../auth.js';
import { many, one, withTx } from '../../db.js';
import { asyncHandler, notFound } from '../../http.js';
import { registerReport } from '../../lib/reports.js';
import { BREAK_STATUSES, KINDS, breakLabel, breaksCsv, getRun, holdingsStatement, listBreaks, listRuns, rerunRecon, runRecon, setBreakStatus } from './service.js';
import './templates.js';

export * from './service.js';
export { compareBalances, matchTransactions } from './match.js';
export { TEMPLATE_FOR_KIND } from './templates.js';

const WRITE = ['admin', 'operations'];

function registerReports() {
  registerReport({
    code: 'recon-open-breaks',
    name: 'Open reconciliation breaks',
    category: 'Operations',
    description: 'Differences against custodian and bank statements that nobody has explained or resolved yet.',
    coverage: false,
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
    code: 'recon-holdings-statement',
    name: 'Holdings reconciliation statement',
    category: 'Operations',
    description: 'Every holding on a custodian statement beside the books: quantity held, quantity reported and the difference.',
    coverage: false,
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

  register(router) {
    registerReports();

    router.get('/recon/meta', (req, res) => res.json({ kinds: KINDS, break_statuses: BREAK_STATUSES }));

    router.post('/recon/runs', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const run = await withTx((tx) => runRecon(tx, req.body || {}, req.user));
      res.status(201).json(await getRun(req.db, run.id));
    }));
    router.get('/recon/runs', asyncHandler(async (req, res) => res.json(await listRuns(req.db, req.query))));
    router.get('/recon/runs/:id', asyncHandler(async (req, res) => res.json(await getRun(req.db, req.params.id))));
    router.post('/recon/runs/:id/rerun', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const run = await withTx((tx) => rerunRecon(tx, req.params.id, req.user));
      res.json(await getRun(req.db, run.id));
    }));
    router.get('/recon/runs/:id/breaks.csv', asyncHandler(async (req, res) => {
      const text = await breaksCsv(req.db, req.params.id);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="reconciliation-${Number(req.params.id) || 0}-breaks.csv"`);
      res.send(text);
    }));

    router.get('/recon/breaks', asyncHandler(async (req, res) => res.json(await listBreaks(req.db, req.query))));
    // Several breaks at once: { ids: [..], status, note }.
    router.post('/recon/breaks/bulk', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const rows = await withTx((tx) => setBreakStatus(tx, req.body?.ids, req.body || {}, req.user));
      res.json({ updated: rows.length, rows });
    }));
    router.put('/recon/breaks/:id', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const [row] = await withTx((tx) => setBreakStatus(tx, [Number(req.params.id) || 0], req.body || {}, req.user));
      res.json(row);
    }));
  },
};
