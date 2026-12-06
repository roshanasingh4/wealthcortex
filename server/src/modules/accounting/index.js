// Books and statements over a coverage. Queries live in books.js and are exported for the reports module.

import { one } from '../../db.js';
import { asyncHandler, badRequest } from '../../http.js';
import { accountsFromRequest } from '../../lib/coverage.js';
import { isDate, today } from '../../lib/dates.js';
import {
  balanceSheet, bankBook, capitalRegister, expenses, generalLedger, income, ledgerAccounts, openLots, profitLoss, realizedGains, securityLedger, trialBalance,
  trialBalanceMovement,
} from './books.js';

export * from './books.js';

function period(query) {
  const details = ['from', 'to'].filter((k) => !isDate(query[k])).map((k) => ({ path: k, message: 'Required date (YYYY-MM-DD)' }));
  if (details.length) throw badRequest('Give a from and a to date', details);
  if (query.from > query.to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
  return { from: query.from, to: query.to };
}

/** as_of from the query, else the firm's processing date, else today. */
async function asOfDate(db, value) {
  if (value) {
    if (!isDate(value)) throw badRequest('as_of must be a date (YYYY-MM-DD)', [{ path: 'as_of', message: 'Not a date' }]);
    return value;
  }
  const firm = await one(db, 'select processing_date from firm where processing_date is not null order by id limit 1');
  return firm?.processing_date ?? today();
}

export default {
  name: 'accounting',
  register(router) {
    const ranged = (path, fn) => router.get(`/accounting/${path}`, asyncHandler(async (req, res) => {
      const { from, to } = period(req.query);
      const accountIds = await accountsFromRequest(req.db, req);
      res.json({ from, to, ...(await fn(req, accountIds, from, to)) });
    }));
    const dated = (path, fn) => router.get(`/accounting/${path}`, asyncHandler(async (req, res) => {
      const asOf = await asOfDate(req.db, req.query.as_of);
      const accountIds = await accountsFromRequest(req.db, req);
      res.json({ as_of: asOf, ...(await fn(req, accountIds, asOf)) });
    }));

    /** Optional `security_id` filter: null when absent, 400 when it is not a record id. */
    const securityFilter = (req) => {
      const raw = req.query.security_id;
      const securityId = raw === undefined || raw === '' ? null : Number(raw);
      if (securityId !== null && (!Number.isInteger(securityId) || securityId <= 0)) throw badRequest('security_id is not valid', [{ path: 'security_id', message: 'Must be a record id' }]);
      return securityId;
    };

    ranged('bank-book', (req, ids, from, to) => bankBook(req.db, ids, from, to));
    ranged('security-ledger', (req, ids, from, to) => securityLedger(req.db, ids, securityFilter(req), from, to));
    ranged('capital-register', (req, ids, from, to) => capitalRegister(req.db, ids, from, to));
    ranged('realized-gains', (req, ids, from, to) => realizedGains(req.db, ids, from, to, { securityId: securityFilter(req) }));
    ranged('profit-loss', (req, ids, from, to) => profitLoss(req.db, ids, from, to));
    ranged('income', (req, ids, from, to) => {
      const kind = req.query.kind || null;
      if (kind && !['dividend', 'interest', 'other'].includes(kind)) throw badRequest('kind must be dividend, interest or other', [{ path: 'kind', message: 'Unknown kind' }]);
      return income(req.db, ids, from, to, kind);
    });
    ranged('expenses', (req, ids, from, to) => expenses(req.db, ids, from, to));
    ranged('trial-balance-movement', (req, ids, from, to) => trialBalanceMovement(req.db, ids, from, to));
    ranged('general-ledger', async (req, ids, from, to) => {
      const raw = req.query.ledger;
      const code = raw === undefined || raw === '' ? null : String(raw);
      const known = await ledgerAccounts(req.db);
      if (code !== null && !known.some((l) => l.code === code)) throw badRequest('ledger is not a ledger account code', [{ path: 'ledger', message: `One of: ${known.map((l) => l.code).join(', ')}` }]);
      return { ledger: code, ledgers: known, ...(await generalLedger(req.db, ids, code, from, to)) };
    });

    dated('open-lots', (req, ids, asOf) => openLots(req.db, ids, asOf, { securityId: securityFilter(req) }));
    dated('trial-balance', (req, ids, asOf) => trialBalance(req.db, ids, asOf));
    dated('balance-sheet', (req, ids, asOf) => balanceSheet(req.db, ids, asOf));
  },
};
