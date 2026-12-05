// Parallel run: load a book and its reported results from another system, recompute here in an isolated
// workspace, compare figure by figure and sign off. See README.md.

import multer from 'multer';
import { requireRole } from '../../auth.js';
import { asyncHandler, badRequest, HttpError } from '../../http.js';
import { requireUnrestricted } from '../../lib/access.js';
import { downloadHeaders } from '../../lib/safeCell.js';
import {
  addFile, createRun, deleteProfile, deleteRun, drillDown, exportResults, getRun, inspectFile, listProfiles, listResults, listRuns, meta, removeFile, runComparison,
  saveProfile, signOff, updateRun,
} from './service.js';

export * from './service.js';
export { compareBook, summarise, METRICS, CAUSES } from './compare.js';
export { withWorkspace, createWorkspace, dropWorkspace, schemaName } from './workspace.js';

// A whole book is the most sensitive thing this system can hold, and a workspace is outside every client's
// coverage rules: only firm-wide users in these roles get in.
const READ = ['admin', 'operations', 'checker', 'compliance'];
const WRITE = ['admin', 'operations'];
const SIGN = ['admin', 'checker'];

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 8, parts: 10, fieldSize: 64 * 1024, fieldNameSize: 100, headerPairs: 100 } }).single('file');

const receive = (req, res) => new Promise((resolve, reject) => {
  upload(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') return reject(new HttpError(413, 'too_large', 'This file is larger than 10 MB. Split it into smaller files and upload them one by one.', [{ path: 'file', message: 'Too large' }]));
      return reject(badRequest('Send one file in the "file" field', [{ path: 'file', message: 'Not accepted' }]));
    }
    if (err) return reject(err);
    if (!req.file) return reject(badRequest('Choose a file to upload', [{ path: 'file', message: 'Required' }]));
    const json = (name) => {
      const v = req.body?.[name];
      if (v === undefined || v === '') return undefined;
      if (typeof v !== 'string') throw badRequest(`Send ${name} once`, [{ path: name, message: 'Sent more than once' }]);
      try { return JSON.parse(v); } catch { throw badRequest(`${name} is not valid JSON`, [{ path: name, message: 'Not valid' }]); }
    };
    try {
      resolve({ file: req.file, dataset: req.body?.dataset, params: { mapping: json('mapping'), options: json('options'), profile_id: req.body?.profile_id || undefined, replace: req.body?.replace !== 'false' } });
    } catch (e) { reject(e); }
  });
});

export default {
  name: 'parallel-run',
  register(router) {
    const read = [requireRole(...READ), requireUnrestricted];
    const write = [requireRole(...WRITE), requireUnrestricted];
    const h = asyncHandler;

    router.get('/parallel-runs/meta', ...read, h(async (req, res) => res.json(meta())));
    router.get('/parallel-runs/profiles', ...read, h(async (req, res) => res.json(await listProfiles(req.db, typeof req.query.dataset === 'string' ? req.query.dataset : null))));
    router.post('/parallel-runs/profiles', ...write, h(async (req, res) => res.status(201).json(await saveProfile(req.db, req.body ?? {}, req.user))));
    router.delete('/parallel-runs/profiles/:id', ...write, h(async (req, res) => { await deleteProfile(req.db, req.params.id); res.status(204).end(); }));
    router.post('/parallel-runs/inspect', ...write, h(async (req, res) => {
      const { file, dataset, params } = await receive(req, res);
      res.json(await inspectFile(req.db, file.buffer, dataset, params));
    }));

    router.get('/parallel-runs', ...read, h(async (req, res) => res.json({ rows: await listRuns(req.db) })));
    router.post('/parallel-runs', ...write, h(async (req, res) => res.status(201).json(await createRun(req.db, req.body ?? {}, req.user))));
    router.get('/parallel-runs/:id', ...read, h(async (req, res) => res.json(await getRun(req.db, req.params.id))));
    router.put('/parallel-runs/:id', ...write, h(async (req, res) => res.json(await updateRun(req.db, req.params.id, req.body ?? {}, req.user))));
    router.delete('/parallel-runs/:id', ...write, h(async (req, res) => { await deleteRun(req.db, req.params.id, req.user); res.status(204).end(); }));

    router.post('/parallel-runs/:id/files', ...write, h(async (req, res) => {
      const { file, dataset, params } = await receive(req, res);
      res.status(201).json(await addFile(req.db, req.params.id, file, dataset, params, req.user));
    }));
    router.delete('/parallel-runs/:id/files/:fileId', ...write, h(async (req, res) => { await removeFile(req.db, req.params.id, req.params.fileId, req.user); res.status(204).end(); }));

    router.post('/parallel-runs/:id/run', ...write, h(async (req, res) => res.json(await runComparison(req.db, req.params.id, req.user))));
    router.get('/parallel-runs/:id/results', ...read, h(async (req, res) => res.json(await listResults(req.db, req.params.id, req.query))));
    router.get('/parallel-runs/:id/results/:resultId', ...read, h(async (req, res) => res.json(await drillDown(req.db, req.params.id, req.params.resultId))));
    router.get('/parallel-runs/:id/export', ...read, h(async (req, res) => {
      const out = await exportResults(req.db, req.params.id, req.query.format === 'xlsx' ? 'xlsx' : 'csv');
      res.set(downloadHeaders(out.fileName, out.contentType));
      res.send(out.buffer);
    }));
    router.post('/parallel-runs/:id/sign-off', requireRole(...SIGN), requireUnrestricted, h(async (req, res) => res.status(201).json(await signOff(req.db, req.params.id, req.body ?? {}, req.user))));
  },
};
