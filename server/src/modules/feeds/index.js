// Feeds: files in the layouts the exchanges, AMFI and the mutual fund registrars publish, read natively
// (no column mapping), plus layout profiles for files that follow no public standard. See README.md.
import multer from 'multer';
import { requireRole } from '../../auth.js';
import { config } from '../../config.js';
import { withTx } from '../../db.js';
import { asyncHandler, badRequest, HttpError } from '../../http.js';
import { requireUnrestricted } from '../../lib/access.js';
import { downloadHeaders } from '../../lib/safeCell.js';
import { allTemplates } from '../imports/templates/registry.js';
import { downloadNow, downloadSettings, startScheduler, validateSource } from './download.js';
import { validateProfile } from './profiles.js';
import { allConnectors, publicConnector } from './registry.js';
import { addSecurities, commitRun, createRun, deleteAlias, discardRun, getRun, itemsCsv, listAliases, listItems, listRuns, refreshRun, resolveItems } from './runs.js';
import { LIMITS } from './text.js';

export * from './runs.js';
export { applyProfile, validateProfile } from './profiles.js';
export { allConnectors, getConnector, publicConnector } from './registry.js';
export { runDownloads, downloadNow, downloadSettings, expandUrl, urlProblem, transport } from './download.js';
export { evaluate } from './evaluate.js';
export { readText, unzipSingle, FeedFormatError } from './text.js';
export { readPurpose } from './connectors/corporateActions.js';

const WRITE = ['admin', 'operations'];

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: LIMITS.fileBytes, files: 1, fields: 6, parts: 8, fieldSize: 8 * 1024, fieldNameSize: 100, headerPairs: 100 } }).single('file');

/** Run multer and turn its errors into 4xx answers. Resolves to the uploaded file. */
const receiveFile = (req, res) => new Promise((resolve, reject) => {
  upload(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') return reject(new HttpError(413, 'too_large', 'This file is larger than 25 MB.', [{ path: 'file', message: 'Too large' }]));
      return reject(badRequest('Send one file in the "file" field', [{ path: 'file', message: 'Not accepted' }]));
    }
    if (err) return reject(err);
    if (!req.file) return reject(badRequest('Choose a file to upload', [{ path: 'file', message: 'Required' }]));
    for (const field of ['feed_code', 'profile_id', 'options']) {
      if (req.body?.[field] !== undefined && typeof req.body[field] !== 'string') return reject(badRequest(`Send ${field} once`, [{ path: field, message: 'Sent more than once' }]));
    }
    if (!req.body?.feed_code && !req.body?.profile_id) return reject(badRequest('Choose a feed or a layout profile', [{ path: 'feed_code', message: 'Required' }]));
    resolve(req.file);
  });
});

const flat = (query) => Object.fromEntries(Object.entries(query).filter(([, v]) => typeof v === 'string'));

const jsonField = (name, label, help) => ({ name, label, type: 'json', default: {}, list: false, help });

export default {
  name: 'feeds',

  resources: [
    {
      scope: false, // reference data: how a registrar's codes read here, the same for every client
      name: 'feed-txn-type-maps', table: 'feed_txn_type_map', label: 'Registrar transaction type', labelPlural: 'Registrar transaction types', group: 'Reference',
      labelField: 'code', searchFields: ['code', 'description', 'txn_type_code'], defaultSort: 'registrar', writeRoles: WRITE,
      fields: [
        { name: 'registrar', label: 'Registrar', type: 'select', required: true, options: [{ value: 'cams', label: 'CAMS' }, { value: 'kfintech', label: 'KFintech' }] },
        { name: 'code', label: 'Code in the file', type: 'text', required: true, help: 'The transaction type as the registrar writes it, for example P, R, SI' },
        { name: 'description', label: 'What it means', type: 'text' },
        { name: 'match', label: 'Applies to', type: 'select', default: 'exact', options: [{ value: 'exact', label: 'This code only' }, { value: 'prefix', label: 'Every code that starts with it' }] },
        { name: 'action', label: 'What to do', type: 'select', required: true, default: 'post', options: [{ value: 'post', label: 'Load as a transaction' }, { value: 'ignore', label: 'Leave out' }, { value: 'review', label: 'Stop for a person to decide' }] },
        { name: 'txn_type_code', label: 'Transaction type', type: 'text', help: 'A transaction type code such as BUY, SELL, SWITCH_IN. Needed when the line is loaded.' },
        { name: 'active', label: 'Active', type: 'boolean', default: true },
      ],
      async beforeSave(db, data, { existing }) {
        const action = data.action ?? existing?.action;
        if (data.code !== undefined && data.code !== null) data.code = String(data.code).trim().toUpperCase();
        if (data.txn_type_code !== undefined && data.txn_type_code !== null) data.txn_type_code = String(data.txn_type_code).trim().toUpperCase() || null;
        const type = data.txn_type_code !== undefined ? data.txn_type_code : existing?.txn_type_code;
        if (action === 'post') {
          if (!type) throw badRequest('Choose the transaction type these lines are loaded as', [{ path: 'txn_type_code', message: 'Required when the line is loaded' }]);
          const { rows } = await db.query('select 1 from txn_type where code = $1', [type]);
          if (!rows.length) throw badRequest(`There is no transaction type called "${type}"`, [{ path: 'txn_type_code', message: 'Unknown transaction type' }]);
        }
      },
    },
    {
      scope: false, // a description of a file layout; it holds no client data
      name: 'feed-profiles', table: 'feed_profile', label: 'Layout profile', labelPlural: 'Layout profiles', group: 'Operations', hidden: true,
      labelField: 'name', searchFields: ['name', 'source_name', 'template_code'], writeRoles: WRITE,
      fields: [
        { name: 'name', label: 'Name', type: 'text', required: true, unique: true, help: 'For example "Sample Custody holdings statement"' },
        { name: 'source_name', label: 'Who sends the file', type: 'text' },
        { name: 'custodian_id', label: 'Custodian', type: 'ref', resource: 'custodians' },
        { name: 'template_code', label: 'Loads into', type: 'text', required: true, help: 'The code of an import template, for example custodian_holdings, custodian_transactions, bank_balances or transactions' },
        jsonField('settings', 'File settings', '{ "skip_lines": 3, "delimiter": ";", "sheet": "Holdings", "date_order": "MDY" } — all optional'),
        jsonField('mapping', 'Headings', '{ "Heading in the file": "template field" }'),
        jsonField('constants', 'Fixed values', '{ "template field": "the same value for every row" }'),
        jsonField('translations', 'Code translations', '{ "template field": { "value in the file": "value to load" } }'),
        { name: 'active', label: 'Active', type: 'boolean', default: true },
        { name: 'notes', label: 'Notes', type: 'textarea', list: false },
      ],
      beforeSave: (db, data, ctx) => validateProfile(data, ctx),
    },
    {
      scope: false, // where a public file is fetched from; no client data
      name: 'feed-sources', table: 'feed_source', label: 'Feed download source', labelPlural: 'Feed download sources', group: 'Administration', hidden: true,
      labelField: 'feed_code', searchFields: ['feed_code', 'url_template'], writeRoles: ['admin'],
      fields: [
        { name: 'feed_code', label: 'Feed', type: 'text', required: true, unique: true },
        { name: 'url_template', label: 'Address', type: 'text', required: true, help: 'https only. {YYYY} {MM} {DD} {YYYYMMDD} {DDMMYYYY} {DDMMYY} {MON} are replaced with the date.' },
        { name: 'enabled', label: 'Download this feed', type: 'boolean', default: false },
        { name: 'auto_commit', label: 'Load without waiting for a person', type: 'boolean', default: false, help: 'Only for feeds whose files need no approval (prices)' },
        { name: 'last_attempt_at', label: 'Last attempt', type: 'text', readOnly: true },
        { name: 'last_status', label: 'Last result', type: 'text', readOnly: true },
        { name: 'last_message', label: 'Last message', type: 'text', readOnly: true, list: false },
      ],
      beforeSave: validateSource,
    },
  ],

  register(router) {
    // A feed file holds every client's transactions next to firm-wide prices and masters, and its preview says
    // which folios, accounts and securities exist. None of that can be cut down to one client, so users whose
    // access is limited to some clients are refused here altogether, as they are on the import routes.
    const whole = requireUnrestricted;

    // What can be loaded: reference data, readable by every signed-in user.
    router.get('/feeds/connectors', asyncHandler(async (req, res) => {
      const templates = allTemplates().map((t) => ({ code: t.code, name: t.name || t.code, target: t.target, postable: t.postable !== false, columns: t.columns.map((c) => ({ key: c.key, label: c.label, required: !!c.required, type: c.type })) }));
      res.json({ connectors: allConnectors().map(publicConnector), templates, max_bytes: LIMITS.fileBytes });
    }));

    router.post('/feeds/runs', requireRole(...WRITE), whole, asyncHandler(async (req, res) => {
      const file = await receiveFile(req, res);
      const { run, already_loaded: already } = await withTx((tx) => createRun(tx, {
        feed_code: req.body.feed_code, profile_id: req.body.profile_id, options: req.body.options, file_name: file.originalname, buffer: file.buffer,
      }, req.user));
      res.status(already ? 200 : 201).json({ ...run, already_loaded: already });
    }));

    router.get('/feeds/runs', whole, asyncHandler(async (req, res) => res.json(await listRuns(req.db, flat(req.query)))));
    router.get('/feeds/runs/:id', whole, asyncHandler(async (req, res) => res.json(await getRun(req.db, req.params.id))));
    router.get('/feeds/runs/:id/items', whole, asyncHandler(async (req, res) => {
      await getRun(req.db, req.params.id);
      res.json(await listItems(req.db, req.params.id, flat(req.query)));
    }));
    // Always a download, never rendered: labels come from the uploaded file.
    router.get('/feeds/runs/:id/items.csv', whole, asyncHandler(async (req, res) => {
      const text = await itemsCsv(req.db, req.params.id);
      res.set(downloadHeaders(`feed-run-${Number(req.params.id) || 0}-not-loaded.csv`, 'text/csv; charset=utf-8'));
      res.send(text);
    }));

    router.post('/feeds/runs/:id/refresh', requireRole(...WRITE), whole, asyncHandler(async (req, res) => res.json(await withTx((tx) => refreshRun(tx, req.params.id, req.user)))));
    router.post('/feeds/runs/:id/resolve', requireRole(...WRITE), whole, asyncHandler(async (req, res) => res.json(await withTx((tx) => resolveItems(tx, req.params.id, req.body?.resolutions, req.user)))));
    router.post('/feeds/runs/:id/add-securities', requireRole(...WRITE), whole, asyncHandler(async (req, res) => res.json(await withTx((tx) => addSecurities(tx, req.params.id, req.body?.item_ids, req.user)))));
    router.post('/feeds/runs/:id/commit', requireRole(...WRITE), whole, asyncHandler(async (req, res) => {
      const b = req.body || {};
      res.json(await commitRun(req.params.id, { accept_errors: b.accept_errors === true, include_new: b.include_new, item_ids: b.item_ids, update_existing: b.update_existing === true }, req.user));
    }));
    router.post('/feeds/runs/:id/discard', requireRole(...WRITE), whole, asyncHandler(async (req, res) => res.json(await withTx((tx) => discardRun(tx, req.params.id, req.user)))));

    router.get('/feeds/aliases', whole, asyncHandler(async (req, res) => res.json(await listAliases(req.db, flat(req.query)))));
    router.delete('/feeds/aliases/:id', requireRole(...WRITE), whole, asyncHandler(async (req, res) => {
      await withTx((tx) => deleteAlias(tx, req.params.id, req.user));
      res.status(204).end();
    }));

    router.get('/feeds/download', whole, asyncHandler(async (req, res) => res.json(await downloadSettings(req.db))));
    router.post('/feeds/download/run', requireRole(...WRITE), whole, asyncHandler(async (req, res) => res.json(await downloadNow(req.user))));

    // The timer only looks at the clock and the firm's switch; with the switch off it does nothing at all.
    if (!config.isTest) startScheduler({ log: (message) => console.warn(message) });
  },
};
