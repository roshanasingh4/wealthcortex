// Regulatory and compliance reporting: complaints, related parties, working reports and filing packs.

import { requireRole } from '../../auth.js';
import { insert, update } from '../../db.js';
import { HttpError, asyncHandler, badRequest } from '../../http.js';
import { accountFilter, requireUnrestricted, visibility } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { accountsFromRequest } from '../../lib/coverage.js';
import { isDate } from '../../lib/dates.js';
import { downloadHeaders } from '../../lib/safeCell.js';
import { generateRun } from '../reports/store.js';
import { COMPLIANCE_ROLES } from './reports.js';
import {
  FILING_KINDS, checkComplaint, checkRelatedParty, compareFilings, createFiling, deleteFiling, exportFiling, fileFiling, getFiling, listComplaints, listFilings,
  rebuildFiling, resolveComplaint, reviewFiling, updateFilingNotes,
} from './service.js';

export * from './service.js';
export * as builders from './builders.js';
export { REGULATORY_REPORT_CODES } from './reports.js';

const PREPARE = ['admin', 'compliance', 'operations'];
const REVIEW = ['admin', 'compliance'];
const READ = ['admin', ...COMPLIANCE_ROLES];
const COMPLAINT_CATEGORIES = [
  { value: 'service', label: 'Service' }, { value: 'reporting', label: 'Reporting and statements' }, { value: 'fees', label: 'Fees and charges' },
  { value: 'performance', label: 'Performance' }, { value: 'transactions', label: 'Transactions' }, { value: 'mis_selling', label: 'Suitability and selling' }, { value: 'other', label: 'Other' },
];

const resources = [
  {
    // The register screen at /regulatory/complaints replaces the generic list, so this one is hidden from the rail.
    name: 'complaints', table: 'complaint', label: 'Complaint', labelPlural: 'Complaints', group: 'Compliance', hidden: true, labelField: 'complainant_name',
    searchFields: ['complainant_name', 'description'], defaultSort: 'received_date', writeRoles: ['admin', 'compliance', 'operations'], beforeSave: checkComplaint,
    fields: [
      { name: 'received_date', label: 'Received on', type: 'date', required: true },
      { name: 'complainant_name', label: 'Complainant', type: 'text', required: true },
      { name: 'account_id', label: 'Account', type: 'ref', resource: 'accounts' },
      { name: 'category', label: 'Category', type: 'select', default: 'other', options: COMPLAINT_CATEGORIES },
      { name: 'description', label: 'Complaint', type: 'textarea', required: true },
      { name: 'status', label: 'Status', type: 'select', default: 'open', options: [{ value: 'open', label: 'Open' }, { value: 'resolved', label: 'Resolved' }] },
      { name: 'resolved_date', label: 'Resolved on', type: 'date' },
      { name: 'resolution', label: 'Resolution', type: 'textarea', list: false },
    ],
  },
  {
    name: 'related-parties', table: 'related_party', label: 'Related party', labelPlural: 'Related parties', group: 'Compliance', labelField: 'relationship',
    searchFields: ['relationship', 'note'], writeRoles: ['admin', 'compliance'], beforeSave: checkRelatedParty,
    scope: false, // reference data: a register of securities and issuers, not of clients
    fields: [
      { name: 'security_id', label: 'Security', type: 'ref', resource: 'securities', help: 'One security, or leave empty and choose an issuer' },
      { name: 'issuer_id', label: 'Issuer', type: 'ref', resource: 'issuers', help: 'Every security of this issuer' },
      { name: 'relationship', label: 'Relationship', type: 'text', required: true, help: 'For example: group company, associate, entity of a director' },
      { name: 'note', label: 'Note', type: 'textarea', list: false },
      { name: 'valid_from', label: 'Valid from', type: 'date', default: '1900-01-01' },
      { name: 'valid_to', label: 'Valid to', type: 'date' },
    ],
  },
];

export default {
  name: 'regulatory',
  resources,
  register(router) {
    // Filing packs are about the whole firm (every client's assets, holdings and complaints), so every route needs a
    // user whose access is not limited to some clients, on top of the role.
    const pick = (body, keys) => Object.fromEntries(keys.filter((k) => body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, k)).map((k) => [k, body[k]]));
    router.get('/regulatory/filings', requireRole(...READ), requireUnrestricted, asyncHandler(async (req, res) => {
      res.json({ rows: await listFilings(req.db, { status: req.query.status, kind: req.query.kind }), kinds: Object.entries(FILING_KINDS).map(([value, label]) => ({ value, label })) });
    }));
    router.post('/regulatory/filings', requireRole(...PREPARE), requireUnrestricted, asyncHandler(async (req, res) => {
      res.status(201).json(await createFiling(req.db, pick(req.body, ['kind', 'period_from', 'period_to', 'strategy_id', 'notes']), req.user));
    }));
    router.get('/regulatory/filings/:id', requireRole(...READ), requireUnrestricted, asyncHandler(async (req, res) => res.json(await getFiling(req.db, req.params.id))));
    router.put('/regulatory/filings/:id', requireRole(...PREPARE), requireUnrestricted, asyncHandler(async (req, res) => res.json(await updateFilingNotes(req.db, req.params.id, req.body?.notes, req.user))));
    router.delete('/regulatory/filings/:id', requireRole(...PREPARE), requireUnrestricted, asyncHandler(async (req, res) => {
      await deleteFiling(req.db, req.params.id, req.user);
      res.status(204).end();
    }));
    router.post('/regulatory/filings/:id/rebuild', requireRole(...PREPARE), requireUnrestricted, asyncHandler(async (req, res) => res.json(await rebuildFiling(req.db, req.params.id, req.user))));
    router.post('/regulatory/filings/:id/review', requireRole(...REVIEW), requireUnrestricted, asyncHandler(async (req, res) => res.json(await reviewFiling(req.db, req.params.id, req.user))));
    router.post('/regulatory/filings/:id/file', requireRole(...REVIEW), requireUnrestricted, asyncHandler(async (req, res) => res.json(await fileFiling(req.db, req.params.id, pick(req.body, ['filed_on']), req.user))));
    router.get('/regulatory/filings/:id/export', requireRole(...READ), requireUnrestricted, asyncHandler(async (req, res) => {
      const file = await exportFiling(req.db, req.params.id, req.query.format || 'pdf');
      res.set({ ...downloadHeaders(file.file_name, file.content_type), 'Content-Length': file.buffer.length });
      res.send(file.buffer);
    }));
    router.get('/regulatory/filings/:id/compare/:otherId', requireRole(...READ), requireUnrestricted, asyncHandler(async (req, res) => res.json(await compareFilings(req.db, req.params.id, req.params.otherId))));

    // The register, cut down to the user's own clients (complaints recorded against no account stay visible, as in the CRUD list).
    router.get('/regulatory/complaints', requireRole(...READ), asyncHandler(async (req, res) => {
      if (req.query.as_of && !isDate(req.query.as_of)) throw badRequest('as_of must be a date (YYYY-MM-DD)', [{ path: 'as_of', message: 'Not a date' }]);
      res.json(await listComplaints(req.db, { status: req.query.status, as_of: req.query.as_of, q: req.query.q, accountIds: accountFilter(await visibility(req.db, req.user)) }));
    }));
    router.post('/regulatory/complaints/:id/resolve', requireRole('admin', 'compliance', 'operations'), asyncHandler(async (req, res) => {
      res.json(await resolveComplaint(req.db, req.params.id, pick(req.body, ['resolved_date', 'resolution']), req.user));
    }));

    // One stored PDF of the investor disclosure statement per account of the coverage (they land in the report library).
    router.post('/regulatory/disclosure/generate-all', requireRole('admin', 'compliance', 'operations'), asyncHandler(async (req, res) => {
      const { from, to } = req.body ?? {};
      for (const [name, value] of [['from', from], ['to', to]]) if (!isDate(value)) throw badRequest(`${name} must be a date (YYYY-MM-DD)`, [{ path: name, message: 'Not a date' }]);
      if (from > to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
      const ids = await accountsFromRequest(req.db, req, req.body);
      const accounts = ids.length ? (await req.db.query("select id, code from account where id = any($1) and inception_date <= $2 and service_type not in ('fund_account', 'fund_investor') order by code", [ids, to])).rows : [];
      const job = await insert(req.db, 'job_run', { job: 'investor_disclosure_statements', business_date: to, params: JSON.stringify({ from, to, scope_kind: req.body.scope_kind ?? 'firm', scope_id: req.body.scope_id ?? null }), status: 'running', created_by: req.user.id });
      const runs = []; const failed = [];
      for (const a of accounts) {
        try {
          const run = await generateRun(req.db, 'investor-disclosure-statement', { scope_kind: 'account', scope_id: a.id, from, to }, 'pdf', req.user);
          runs.push({ id: run.id, account_id: a.id, account_code: a.code, file_name: run.file_name });
        } catch (err) {
          // Only messages written for users are passed on; anything else (a database error, say) stays in the server log.
          failed.push({ account_id: a.id, account_code: a.code, error: err instanceof HttpError ? err.message : 'The statement could not be generated' });
        }
      }
      await update(req.db, 'job_run', job.id, { status: failed.length && !runs.length && accounts.length ? 'failed' : 'done', finished_at: new Date(), summary: JSON.stringify({ accounts: accounts.length, generated: runs.length, failed }) });
      await audit(req.db, req.user, 'job_run', job.id, 'generate_disclosure_statements', null, { from, to, accounts: accounts.length, generated: runs.length, failed: failed.length });
      res.status(201).json({ job_run_id: job.id, accounts: accounts.length, generated: runs.length, failed, runs });
    }));
  },
};
