// Client masters module: CRUD resources plus account lifecycle, detail, search, drawdown and document routes.
import multer from 'multer';
import { z } from 'zod';
import { hasRole, requireRole } from '../../auth.js';
import { many, one, withTx } from '../../db.js';
import { asyncHandler, badRequest, notFound, validate } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { assertAccountVisible, assertUnrestricted, visibleAccountIds as visibleIds } from '../../lib/access.js';
import { accountsFromRequest } from '../../lib/coverage.js';
import { downloadHeaders, looksLikeText, safeContentType, safeFileName, sniffType } from '../../lib/safeCell.js';
import { mask } from '../../lib/sensitive.js';
import { isDate, today } from '../../lib/dates.js';
import { changeAccountStatus, expireLapsedKyc, getAccount, getAccountFull, KYC_REVIEW_MAX_DAYS, kycReview, LIFECYCLE_ACTIONS } from './accounts.js';
import { drawdownAgeing, generateDrawdownPayments, receiveDrawdownPayment } from './drawdowns.js';
import { resources } from './resources.js';

export { resources };
export * from './accounts.js';
export * from './drawdowns.js';

const WRITE = ['admin', 'operations'];
const MAX_TREE_ACCOUNTS = 200;
const MAX_SEARCH = 30;
export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

const dateString = z.string().refine(isDate, 'Must be a date (YYYY-MM-DD)');
const lifecycleSchema = z.object({ effective_date: dateString, reason: z.string().trim().max(500).nullish() });
const receiveSchema = z.object({
  amount: z.union([z.string(), z.number()]).transform(String).refine((s) => /^\d+(\.\d+)?$/.test(s.trim()), 'Must be a positive number'),
  paid_date: dateString,
});

const like = (q) => `%${String(q).replace(/[\\%_]/g, '\\$&')}%`;
const idParam = (req) => Number(req.params.id) || 0;

/** Account ids a scoped user may see, or null when the user is not restricted. */
const visibleAccountIds = (db, user) => visibleIds(db, user);

/** The account in the URL, or a 404 when it does not exist or is outside the user's coverage. */
async function accountInScope(req) {
  const account = await getAccount(req.db, idParam(req));
  await assertAccountVisible(req.db, req.user, account.id);
  return account;
}

// What a stored document may be, by its first bytes (never by its name or the type the browser claimed).
const DOCUMENT_TYPES = {
  pdf: 'application/pdf', png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif', tiff: 'image/tiff', zip: 'application/zip',
};
const OFFICE_BY_EXT = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', doc: 'application/msword',
};
const TEXT_EXT = { txt: 'text/plain', csv: 'text/csv' };

/** The content type to store for an uploaded document, or a 400 when the file is not an allowed kind. */
export function documentType(file) {
  const ext = (/\.([a-z0-9]{1,5})$/i.exec(file.originalname || '')?.[1] || '').toLowerCase();
  const kind = sniffType(file.buffer);
  if (kind === 'zip' || kind === 'ole') {
    // Office files: the container must match the extension (xlsx/docx are zip, xls/doc are OLE).
    if (OFFICE_BY_EXT[ext] && (kind === 'zip') === ext.endsWith('x')) return OFFICE_BY_EXT[ext];
    if (kind === 'zip' && ext === 'zip') return DOCUMENT_TYPES.zip;
  } else if (kind) {
    return DOCUMENT_TYPES[kind];
  } else if (TEXT_EXT[ext] && looksLikeText(file.buffer)) {
    return TEXT_EXT[ext];
  }
  throw badRequest('This kind of file is not accepted. Use PDF, an image (PNG, JPEG, GIF, TIFF), Word, Excel, CSV or plain text', [{ path: 'file', message: 'Not an accepted file type' }]);
}

/** Family groups -> owners -> accounts matching `q`, capped at 200 accounts. */
export async function clientTree(db, q = '', accountIds = null) {
  const term = String(q ?? '').trim();
  const rows = await many(
    db,
    `select g.id as g_id, g.code as g_code, g.name as g_name,
            o.id as o_id, o.code as o_code, o.name as o_name,
            a.id as a_id, a.code as a_code, a.name as a_name, a.status as a_status
     from family_group g
     left join owner o on o.family_group_id = g.id
     left join account a on a.owner_id = o.id
     where ($1::text = '' or g.code ilike $2 or g.name ilike $2 or o.code ilike $2 or o.name ilike $2 or a.code ilike $2 or a.name ilike $2)
       and ($3::bigint[] is null or a.id = any($3::bigint[]))
     order by g.name, g.id, o.name, o.id, a.code, a.id
     limit ${MAX_TREE_ACCOUNTS + 1}`,
    [term, like(term), accountIds],
  );
  const truncated = rows.length > MAX_TREE_ACCOUNTS;
  const groups = [];
  let accountCount = 0;
  for (const r of rows.slice(0, MAX_TREE_ACCOUNTS)) {
    let group = groups[groups.length - 1];
    if (!group || group.id !== r.g_id) groups.push(group = { id: r.g_id, code: r.g_code, name: r.g_name, owners: [] });
    if (!r.o_id) continue;
    let owner = group.owners[group.owners.length - 1];
    if (!owner || owner.id !== r.o_id) group.owners.push(owner = { id: r.o_id, code: r.o_code, name: r.o_name, accounts: [] });
    if (!r.a_id) continue;
    owner.accounts.push({ id: r.a_id, code: r.a_code, name: r.a_name, status: r.a_status });
    accountCount++;
  }
  return { groups, account_count: accountCount, truncated };
}

/** Flat search over family groups, owners and accounts: [{ kind, id, code, name }], at most 30. */
export function clientSearch(db, q = '', accountIds = null) {
  const term = String(q ?? '').trim();
  const match = (t) => `($1::text = '' or ${t}.code ilike $2 or ${t}.name ilike $2)`;
  return many(
    db,
    `select kind, id, code, name, status from (
       select 'family_group' as kind, 1 as ord, g.id, g.code, g.name, null::text as status from family_group g
       where ${match('g')} and ($3::bigint[] is null or exists (
         select 1 from owner o join account a on a.owner_id = o.id where o.family_group_id = g.id and a.id = any($3::bigint[])))
       union all
       select 'owner', 2, o.id, o.code, o.name, null from owner o
       where ${match('o')} and ($3::bigint[] is null or exists (select 1 from account a where a.owner_id = o.id and a.id = any($3::bigint[])))
       union all
       select 'account', 3, a.id, a.code, a.name, a.status from account a
       where ${match('a')} and ($3::bigint[] is null or a.id = any($3::bigint[]))
     ) x
     order by (lower(code) = lower($1)) desc, (lower(code) like lower($1) || '%' or lower(name) like lower($1) || '%') desc, ord, name, id
     limit ${MAX_SEARCH}`,
    [term, like(term), accountIds],
  );
}

const DOCUMENT_COLUMNS = 'id, account_id, kind, file_name, content_type, octet_length(content)::int as size, created_at, created_by';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 10, fieldSize: 10 * 1024, parts: 12, headerPairs: 50 },
}).single('file');
/** Run multer and turn its errors into 400s. */
const receiveFile = (req, res) => new Promise((resolve, reject) => {
  upload(req, res, (err) => {
    if (!err) return resolve();
    if (err.code === 'LIMIT_FILE_SIZE') return reject(badRequest('The file is larger than 5 MB', [{ path: 'file', message: 'Too large' }]));
    if (err instanceof multer.MulterError) return reject(badRequest('Send one file in the "file" field', [{ path: 'file', message: err.message }]));
    reject(err);
  });
});

export default {
  name: 'clients',
  resources,
  register(router) {
    // ---- account lifecycle ----
    for (const action of LIFECYCLE_ACTIONS) {
      router.post(`/accounts/:id/${action}`, requireRole(...WRITE), asyncHandler(async (req, res) => {
        const body = validate(lifecycleSchema, req.body ?? {});
        await accountInScope(req);
        const account = await withTx((tx) => changeAccountStatus(tx, idParam(req), action, { effective_date: body.effective_date, reason: body.reason || null }, req.user));
        res.json(account);
      }));
    }

    router.get('/accounts/:id/full', asyncHandler(async (req, res) => {
      await accountInScope(req);
      const full = await getAccountFull(req.db, idParam(req));
      // Identifiers in full only for people who maintain accounts; everyone else sees the last four characters.
      if (!hasRole(req.user, ...WRITE)) {
        full.kyc_ref = mask(full.kyc_ref);
        for (const h of full.holders) { h.tax_id = mask(h.tax_id); h.date_of_birth = null; }
        for (const b of full.banks) b.account_no = mask(b.account_no);
        for (const c of full.custody) c.client_id = mask(c.client_id);
      }
      res.json(full);
    }));

    // ---- finding clients ----
    router.get('/clients/tree', asyncHandler(async (req, res) => {
      res.json(await clientTree(req.db, req.query.q, await visibleAccountIds(req.db, req.user)));
    }));

    router.get('/clients/search', asyncHandler(async (req, res) => {
      res.json(await clientSearch(req.db, req.query.q, await visibleAccountIds(req.db, req.user)));
    }));

    // ---- KYC validity ----
    router.get('/clients/kyc-review', asyncHandler(async (req, res) => {
      const asOf = req.query.as_of || today();
      if (!isDate(asOf)) throw badRequest('Give the date as YYYY-MM-DD', [{ path: 'as_of', message: 'Must be a date (YYYY-MM-DD)' }]);
      let withinDays = null;
      if (req.query.within_days !== undefined && req.query.within_days !== '') {
        if (!/^\d{1,3}$/.test(String(req.query.within_days)) || Number(req.query.within_days) > KYC_REVIEW_MAX_DAYS) {
          throw badRequest(`Give a number of days from 0 to ${KYC_REVIEW_MAX_DAYS}`, [{ path: 'within_days', message: `From 0 to ${KYC_REVIEW_MAX_DAYS}` }]);
        }
        withinDays = Number(req.query.within_days);
      }
      res.json(await kycReview(req.db, { asOf, withinDays, accountIds: await visibleAccountIds(req.db, req.user) }));
    }));

    // Marks lapsed KYC as expired, for the accounts the user may see. The date is always today: nobody can expire early.
    router.post('/clients/kyc-expire', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const accountIds = await visibleAccountIds(req.db, req.user);
      res.json(await withTx((tx) => expireLapsedKyc(tx, today(), req.user, accountIds)));
    }));

    // ---- drawdowns ----
    router.get('/drawdowns/ageing', asyncHandler(async (req, res) => {
      const asOf = req.query.as_of || today();
      if (!isDate(asOf)) throw badRequest('Give the date as YYYY-MM-DD', [{ path: 'as_of', message: 'Must be a date (YYYY-MM-DD)' }]);
      res.json(await drawdownAgeing(req.db, asOf, await accountsFromRequest(req.db, req)));
    }));

    router.post('/drawdowns/:id/generate', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const drawdown = await one(req.db, 'select scope_kind, scope_id from drawdown where id = $1', [idParam(req)]);
      if (!drawdown) throw notFound('Drawdown');
      if (drawdown.scope_kind === 'account') await assertAccountVisible(req.db, req.user, drawdown.scope_id, 'Drawdown');
      else await assertUnrestricted(req.db, req.user);
      res.json(await withTx((tx) => generateDrawdownPayments(tx, idParam(req), req.user)));
    }));

    router.post('/drawdown-payments/:id/receive', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const body = validate(receiveSchema, req.body ?? {});
      const payment = await one(req.db, 'select account_id from drawdown_payment where id = $1', [idParam(req)]);
      if (!payment) throw notFound('Drawdown payment');
      await assertAccountVisible(req.db, req.user, payment.account_id, 'Drawdown payment');
      res.json(await withTx((tx) => receiveDrawdownPayment(tx, idParam(req), body, req.user)));
    }));

    // ---- documents ----
    router.post('/accounts/:id/documents', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const account = await accountInScope(req);
      await receiveFile(req, res);
      if (!req.file) throw badRequest('Attach a file', [{ path: 'file', message: 'Required' }]);
      if (!req.file.buffer.length) throw badRequest('The file is empty', [{ path: 'file', message: 'Empty' }]);
      const kind = (String(req.body?.kind || 'other').trim() || 'other').slice(0, 60);
      const contentType = documentType(req.file);
      const storedName = safeFileName(req.file.originalname, 'document');
      const doc = await withTx(async (tx) => {
        const created = await one(
          tx,
          `insert into account_document (account_id, kind, file_name, content_type, content, created_by, updated_by)
           values ($1, $2, $3, $4, $5, $6, $6) returning ${DOCUMENT_COLUMNS}`,
          [account.id, kind, storedName, contentType, req.file.buffer, req.user.id],
        );
        await audit(tx, req.user, 'account_document', created.id, 'create', null, created);
        return created;
      });
      res.status(201).json(doc);
    }));

    router.get('/accounts/:id/documents', asyncHandler(async (req, res) => {
      const account = await accountInScope(req);
      res.json(await many(req.db, `select ${DOCUMENT_COLUMNS} from account_document where account_id = $1 order by created_at, id`, [account.id]));
    }));

    router.get('/account-documents/:id/download', asyncHandler(async (req, res) => {
      const doc = await one(req.db, 'select account_id, file_name, content_type, content from account_document where id = $1', [idParam(req)]);
      if (!doc) throw notFound('Document');
      await assertAccountVisible(req.db, req.user, doc.account_id, 'Document');
      // Always a download, never rendered in the browser, and only ever labelled with a type from the safe list.
      res.set(downloadHeaders(doc.file_name, safeContentType(doc.content_type)));
      await audit(req.db, req.user, 'account_document', idParam(req), 'download');
      res.send(doc.content ?? Buffer.alloc(0));
    }));

    router.delete('/account-documents/:id', requireRole(...WRITE), asyncHandler(async (req, res) => {
      await withTx(async (tx) => {
        const doc = await one(tx, `select ${DOCUMENT_COLUMNS} from account_document where id = $1 for update`, [idParam(req)]);
        if (!doc) throw notFound('Document');
        await assertAccountVisible(tx, req.user, doc.account_id, 'Document');
        await tx.query('delete from account_document where id = $1', [doc.id]);
        await audit(tx, req.user, 'account_document', doc.id, 'delete', doc, null);
      });
      res.status(204).end();
    }));
  },
};
