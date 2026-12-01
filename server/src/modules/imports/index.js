// Imports: routes over the import framework in service.js. Templates live in templates/.
import multer from 'multer';
import { requireRole } from '../../auth.js';
import { many, pool, withTx } from '../../db.js';
import { asyncHandler, badRequest } from '../../http.js';
import { registerReport } from '../../lib/reports.js';
import {
  approveBatch, createBatch, deleteBatch, deleteMapping, errorsCsv, getBatch, inspectFile, listBatches, listMappings, listRows, listTemplates,
  postBatch, rejectBatch, revalidateBatch, sampleCsv, saveMapping, submitBatch, syncTemplates, updateMapping, updateRow,
} from './service.js';
import './templates/index.js';

export * from './service.js';
export { registerTemplate, getTemplate, allTemplates, col, req } from './templates/registry.js';
export { parseDate, parseNumber, parseInteger, parseBoolean, parseChoice, normalizeHeader, matchHeaders, ParseError } from './parse.js';
export { readCsv, readXlsx, readFile, detectDelimiter } from './files.js';

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const WRITE = ['admin', 'operations'];

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMPORT_BYTES, files: 1 } }).single('file');

/** Run multer and turn its errors into 400s. Resolves to the uploaded file. */
const receiveFile = (req, res) => new Promise((resolve, reject) => {
  upload(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'This file is larger than 10 MB. Split it into smaller files and upload them one by one.' : 'Send one file in the "file" field';
      return reject(badRequest(message, [{ path: 'file', message: err.message }]));
    }
    if (err) return reject(err);
    if (!req.file) return reject(badRequest('Choose a file to upload', [{ path: 'file', message: 'Required' }]));
    if (!req.body?.template_code) return reject(badRequest('Choose a template', [{ path: 'template_code', message: 'Required' }]));
    resolve(req.file);
  });
});

const csv = (res, name, text) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send(text);
};

function registerReports() {
  registerReport({
    code: 'import-batch-register',
    name: 'Import batch register',
    category: 'Operations',
    description: 'Every file loaded in a period: template, who loaded and approved it, row counts and status.',
    coverage: false,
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

    router.get('/imports/templates', asyncHandler(async (req, res) => res.json(await listTemplates(req.db))));

    router.get('/imports/templates/:code/sample.csv', asyncHandler(async (req, res) => {
      csv(res, `${req.params.code}-sample.csv`, sampleCsv(req.params.code));
    }));

    router.get('/imports/mappings', asyncHandler(async (req, res) => res.json(await listMappings(req.db, req.query.template_code))));
    router.post('/imports/mappings', requireRole(...WRITE), asyncHandler(async (req, res) => {
      res.status(201).json(await saveMapping(req.db, req.body || {}, req.user));
    }));
    router.put('/imports/mappings/:id', requireRole(...WRITE), asyncHandler(async (req, res) => {
      res.json(await updateMapping(req.db, req.params.id, req.body || {}, req.user));
    }));
    router.delete('/imports/mappings/:id', requireRole(...WRITE), asyncHandler(async (req, res) => {
      await deleteMapping(req.db, req.params.id);
      res.status(204).end();
    }));

    const fileInput = (req, file) => ({
      template_code: req.body.template_code, file_name: file.originalname, buffer: file.buffer,
      mapping: req.body.mapping, mapping_id: req.body.mapping_id, options: req.body.options,
    });

    // Look at a file before loading it: headings, how they map, the first rows. Stores nothing.
    router.post('/imports/inspect', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const file = await receiveFile(req, res);
      res.json(await inspectFile(req.db, fileInput(req, file)));
    }));

    router.post('/imports/batches', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const file = await receiveFile(req, res);
      const batch = await withTx((tx) => createBatch(tx, fileInput(req, file), req.user));
      res.status(201).json(await getBatch(req.db, batch.id));
    }));

    router.get('/imports/batches', asyncHandler(async (req, res) => res.json(await listBatches(req.db, req.query))));
    router.get('/imports/batches/:id', asyncHandler(async (req, res) => res.json(await getBatch(req.db, req.params.id))));
    router.get('/imports/batches/:id/rows', asyncHandler(async (req, res) => {
      await getBatch(req.db, req.params.id);
      res.json(await listRows(req.db, req.params.id, req.query));
    }));
    router.get('/imports/batches/:id/errors.csv', asyncHandler(async (req, res) => {
      csv(res, `import-${Number(req.params.id) || 0}-errors.csv`, await errorsCsv(req.db, req.params.id));
    }));

    router.put('/imports/rows/:id', requireRole(...WRITE), asyncHandler(async (req, res) => {
      res.json(await withTx((tx) => updateRow(tx, req.params.id, req.body?.values, req.user)));
    }));

    const action = (name, roles, fn) => router.post(`/imports/batches/:id/${name}`, requireRole(...roles), asyncHandler(async (req, res) => {
      const out = await fn(req);
      res.json({ ...(await getBatch(req.db, req.params.id)), ...(out?.undone !== undefined ? { undone: out.undone } : {}) });
    }));
    action('validate', WRITE, (req) => withTx((tx) => revalidateBatch(tx, req.params.id, req.user)));
    action('submit', WRITE, (req) => withTx((tx) => submitBatch(tx, req.params.id, req.user)));
    action('approve', ['checker'], (req) => withTx((tx) => approveBatch(tx, req.params.id, req.user)));
    action('reject', ['checker'], (req) => withTx((tx) => rejectBatch(tx, req.params.id, req.body?.reason, req.user)));
    action('post', WRITE, (req) => postBatch(req.params.id, req.user));
    action('delete', WRITE, (req) => withTx((tx) => deleteBatch(tx, req.params.id, req.user)));
  },
};
