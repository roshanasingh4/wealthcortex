// Imports: routes over the import framework in service.js. Templates live in templates/.
import multer from 'multer';
import { requireRole } from '../../auth.js';
import { many, pool, withTx } from '../../db.js';
import { asyncHandler, badRequest, HttpError, rule } from '../../http.js';
import { requireUnrestricted } from '../../lib/access.js';
import { registerReport } from '../../lib/reports.js';
import { downloadHeaders } from '../../lib/safeCell.js';
import { registerActionKind, secondApprovalRequired, submitAction } from '../../lib/secondApproval.js';
import {
  approveBatch, createBatch, deleteBatch, deleteMapping, errorsCsv, getBatch, inspectFile, listBatches, listMappings, listMappingVersions, listRows, listTemplates,
  postBatch, rejectBatch, revalidateBatch, sampleCsv, saveMapping, submitBatch, syncTemplates, updateMapping, updateRow,
} from './service.js';
import './templates/index.js';

export * from './service.js';
export { registerTemplate, getTemplate, allTemplates, col, req } from './templates/registry.js';
export { parseDate, parseNumber, parseInteger, parseBoolean, parseChoice, normalizeHeader, matchHeaders, ParseError } from './parse.js';
export { readCsv, readXlsx, readFile, detectDelimiter } from './files.js';

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const WRITE = ['admin', 'operations'];

// Who may read what is inside a batch is decided per route below; these are the roles that load and decide.
const CHECK = ['checker'];

// One file held in memory, and only the few small text fields the screens send (template_code, mapping,
// mapping_id, options). Anything more is refused by multer before it is buffered.
export const UPLOAD_LIMITS = Object.freeze({ fileSize: MAX_IMPORT_BYTES, files: 1, fields: 8, parts: 10, fieldSize: 64 * 1024, fieldNameSize: 100, headerPairs: 100 });
const upload = multer({ storage: multer.memoryStorage(), limits: UPLOAD_LIMITS }).single('file');

/** Run multer and turn its errors into 4xx answers. Resolves to the uploaded file. */
const receiveFile = (req, res) => new Promise((resolve, reject) => {
  upload(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return reject(new HttpError(413, 'too_large', 'This file is larger than 10 MB. Split it into smaller files and upload them one by one.', [{ path: 'file', message: 'Too large' }]));
      }
      const message = { LIMIT_FIELD_VALUE: 'A field of the upload is too long', LIMIT_FIELD_COUNT: 'The upload has too many fields', LIMIT_PART_COUNT: 'The upload has too many parts',
        LIMIT_FIELD_KEY: 'A field name in the upload is too long' }[err.code] || 'Send one file in the "file" field';
      return reject(badRequest(message, [{ path: err.code.startsWith('LIMIT_FIELD') ? String(err.field || 'field').slice(0, 100) : 'file', message: 'Not accepted' }]));
    }
    if (err) return reject(err);
    if (!req.file) return reject(badRequest('Choose a file to upload', [{ path: 'file', message: 'Required' }]));
    const code = req.body?.template_code;
    if (typeof code !== 'string' || !code || code.length > 100) return reject(badRequest('Choose a template', [{ path: 'template_code', message: 'Required' }]));
    for (const field of ['mapping', 'mapping_id', 'options']) {
      if (req.body[field] !== undefined && typeof req.body[field] !== 'string') return reject(badRequest(`Send ${field} once`, [{ path: field, message: 'Sent more than once' }]));
    }
    resolve(req.file);
  });
});

// Always a download, never rendered: the cells of an errors file were typed by whoever made the upload.
const csv = (res, name, text) => {
  res.set(downloadHeaders(name, 'text/csv; charset=utf-8'));
  res.send(text);
};

export const BATCH_DELETE = 'import_batch_delete';

/** Deleting a posted batch needs a second approver (lib/secondApproval.js): asked for with a reason, done on approval. */
function registerActions() {
  registerActionKind({
    kind: BATCH_DELETE,
    label: 'Delete a posted import batch',
    targetTable: 'import_batch',
    async target(db, id) {
      const batch = await getBatch(db, id);
      // A file holds many clients' rows: like every import route, not for users limited to some clients.
      return { label: `${batch.template_name}: ${batch.file_name || `batch ${batch.id}`} (batch ${batch.id})`, accountIds: null, what: 'Import batch', path: `/imports/batches/${batch.id}` };
    },
    async check(db, { targetId }) {
      const batch = await getBatch(db, targetId);
      if (batch.status !== 'posted') throw rule(`This batch is ${batch.status.replace('_', ' ')}; only a posted batch needs a second approver to delete`);
      return { payload: {}, summary: `Undo the ${batch.posted_rows} ${batch.posted_rows === 1 ? 'row' : 'rows'} this batch posted` };
    },
    execute: (tx, request, user) => deleteBatch(tx, request.target_id, user),
  });
}

function registerReports() {
  registerReport({
    code: 'import-batch-register',
    name: 'Import batch register',
    category: 'Operations',
    description: 'Every file loaded in a period: template, who loaded and approved it, row counts and status.',
    coverage: false,
    roles: ['operations', 'checker', 'compliance'],
    params: [
      { name: 'from', label: 'Uploaded from', type: 'date', required: true, default: 'month_start' },
      { name: 'to', label: 'Uploaded to', type: 'date', required: true, default: 'processing_date' },
      { name: 'status', label: 'Status', type: 'select', options: ['validated', 'pending_approval', 'approved', 'posted', 'rejected', 'deleted', 'failed'].map((value) => ({ value, label: value.replace('_', ' ') })) },
    ],
    async run(db, { params }) {
      const rows = await many(
        db,
        `select b.id, t.name as template, b.file_name, b.status, b.uploaded_at::date as uploaded_on, uu.name as uploaded_by, au.name as approved_by,
                b.posted_at::date as posted_on, b.total_rows, b.posted_rows, b.skipped_rows, b.error_rows
         from import_batch b join import_template t on t.code = b.template_code
         left join app_user uu on uu.id = b.uploaded_by left join app_user au on au.id = b.approved_by
         where b.uploaded_at >= $1::date and b.uploaded_at < $2::date + 1 and ($3::text is null or b.status = $3)
         order by b.id`,
        [params.from, params.to, params.status || null],
      );
      const total = (key) => rows.reduce((n, r) => n + r[key], 0);
      return {
        title: 'Import batch register',
        subtitle: `Uploaded ${params.from} to ${params.to}`,
        columns: [
          { key: 'id', label: 'Batch', type: 'integer' }, { key: 'template', label: 'Template', type: 'text' }, { key: 'file_name', label: 'File', type: 'text' },
          { key: 'status', label: 'Status', type: 'text' }, { key: 'uploaded_on', label: 'Uploaded', type: 'date' }, { key: 'uploaded_by', label: 'Uploaded by', type: 'text' },
          { key: 'approved_by', label: 'Approved by', type: 'text' }, { key: 'posted_on', label: 'Posted', type: 'date' },
          { key: 'total_rows', label: 'Rows', type: 'integer' }, { key: 'posted_rows', label: 'Posted', type: 'integer' },
          { key: 'skipped_rows', label: 'Skipped', type: 'integer' }, { key: 'error_rows', label: 'Errors', type: 'integer' },
        ],
        rows,
        totals: { template: 'Total', total_rows: total('total_rows'), posted_rows: total('posted_rows'), skipped_rows: total('skipped_rows'), error_rows: total('error_rows') },
      };
    },
  });
}

export default {
  name: 'imports',

  async register(router) {
    // The table is missing only when migrations have not been applied yet; the next start will sync.
    await syncTemplates(pool).catch((err) => {
      if (err?.code !== '42P01') throw err;
    });
    registerReports();
    registerActions();

    // Templates and their sample files are reference data: every signed-in user may read them.
    router.get('/imports/templates', asyncHandler(async (req, res) => res.json(await listTemplates(req.db))));

    router.get('/imports/templates/:code/sample.csv', asyncHandler(async (req, res) => {
      const text = sampleCsv(String(req.params.code).slice(0, 100));
      csv(res, `${req.params.code}-sample.csv`, text);
    }));

    // Everything below works on whole files. One file holds many clients' rows next to firm-wide masters, prices
    // and statements, and its validation messages say which codes, bank and custody account numbers exist. None of
    // that can be cut down to one client, so users whose access is limited to some clients are refused here
    // altogether (403), for reading as well as for loading.
    const whole = requireUnrestricted;

    router.get('/imports/mappings', whole, asyncHandler(async (req, res) => res.json(await listMappings(req.db, typeof req.query.template_code === 'string' ? req.query.template_code : null))));
    // Every version a saved mapping has had, and how many batches were loaded with each.
    router.get('/imports/mappings/:id/versions', whole, asyncHandler(async (req, res) => res.json(await listMappingVersions(req.db, req.params.id))));
    const mappingBody = (body) => ({ template_code: body?.template_code, name: body?.name, mapping: body?.mapping });
    router.post('/imports/mappings', requireRole(...WRITE), whole, asyncHandler(async (req, res) => {
      res.status(201).json(await withTx((tx) => saveMapping(tx, mappingBody(req.body), req.user)));
    }));
    router.put('/imports/mappings/:id', requireRole(...WRITE), whole, asyncHandler(async (req, res) => {
      res.json(await withTx((tx) => updateMapping(tx, req.params.id, mappingBody(req.body), req.user)));
    }));
    router.delete('/imports/mappings/:id', requireRole(...WRITE), whole, asyncHandler(async (req, res) => {
      await withTx((tx) => deleteMapping(tx, req.params.id, req.user));
      res.status(204).end();
    }));

    const fileInput = (req, file) => ({
      template_code: req.body.template_code, file_name: file.originalname, buffer: file.buffer,
      mapping: req.body.mapping, mapping_id: req.body.mapping_id, options: req.body.options,
    });

    // Look at a file before loading it: headings, how they map, the first rows. Stores nothing.
    router.post('/imports/inspect', requireRole(...WRITE), whole, asyncHandler(async (req, res) => {
      const file = await receiveFile(req, res);
      res.json(await inspectFile(req.db, fileInput(req, file)));
    }));

    router.post('/imports/batches', requireRole(...WRITE), whole, asyncHandler(async (req, res) => {
      const file = await receiveFile(req, res);
      const batch = await withTx((tx) => createBatch(tx, fileInput(req, file), req.user));
      res.status(201).json(await getBatch(req.db, batch.id, req.user));
    }));

    const flat = (query) => Object.fromEntries(Object.entries(query).filter(([, v]) => typeof v === 'string'));
    router.get('/imports/batches', whole, asyncHandler(async (req, res) => res.json(await listBatches(req.db, flat(req.query)))));
    router.get('/imports/batches/:id', whole, asyncHandler(async (req, res) => res.json(await getBatch(req.db, req.params.id, req.user))));
    // Rows and the errors file show identifiers (tax ids, bank and custody account numbers) in full only to the
    // roles that load and approve batches; everyone else gets them masked (see hiddenColumns in service.js).
    router.get('/imports/batches/:id/rows', whole, asyncHandler(async (req, res) => {
      await getBatch(req.db, req.params.id);
      res.json(await listRows(req.db, req.params.id, flat(req.query), req.user));
    }));
    router.get('/imports/batches/:id/errors.csv', whole, asyncHandler(async (req, res) => {
      csv(res, `import-${Number(req.params.id) || 0}-errors.csv`, await errorsCsv(req.db, req.params.id, req.user));
    }));

    router.put('/imports/rows/:id', requireRole(...WRITE), whole, asyncHandler(async (req, res) => {
      res.json(await withTx((tx) => updateRow(tx, req.params.id, req.body?.values, req.user)));
    }));

    const action = (name, roles, fn) => router.post(`/imports/batches/:id/${name}`, requireRole(...roles), whole, asyncHandler(async (req, res) => {
      const out = await fn(req);
      res.json({ ...(await getBatch(req.db, req.params.id, req.user)), ...(out?.undone !== undefined ? { undone: out.undone } : {}) });
    }));
    action('validate', WRITE, (req) => withTx((tx) => revalidateBatch(tx, req.params.id, req.user)));
    action('submit', WRITE, (req) => withTx((tx) => submitBatch(tx, req.params.id, req.user)));
    // Deciding is for checkers, and never for someone whose own work is in the batch (assertChecker in service.js).
    action('approve', CHECK, (req) => withTx((tx) => approveBatch(tx, req.params.id, req.user)));
    action('reject', CHECK, (req) => withTx((tx) => rejectBatch(tx, req.params.id, req.body?.reason, req.user)));
    // Posting writes transactions, prices and masters for every row of the file and records a job_run.
    action('post', WRITE, (req) => postBatch(req.params.id, req.user));
    // Discarding a batch that was never posted changes nothing in the books and is done at once. Deleting a posted
    // batch undoes everything it posted, so it waits for a second approver: 202 with the batch as it stands and the
    // request; the data is deleted when someone else approves.
    router.post('/imports/batches/:id/delete', requireRole(...WRITE), whole, asyncHandler(async (req, res) => {
      const batch = await getBatch(req.db, req.params.id, req.user);
      const second = await secondApprovalRequired(req.db);
      if (batch.status !== 'posted' || !second) {
        const out = await withTx((tx) => deleteBatch(tx, batch.id, req.user, { unpostedOnly: second }));
        return res.json({ ...(await getBatch(req.db, batch.id, req.user)), undone: out.undone });
      }
      const out = await submitAction(req.db, req.user, { kind: BATCH_DELETE, targetId: batch.id, reason: req.body?.reason });
      res.status(202).json({ ...batch, pending_approval: true, action_request: out.request });
    }));
  },
};
