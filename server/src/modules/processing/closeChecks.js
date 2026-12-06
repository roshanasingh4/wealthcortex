// What is looked at before a business day is closed (before the firm's processing date moves on to it).
// Each check has a parameter that says whether a finding stops the close, is only a warning, or is not looked at.

import { many, one } from '../../db.js';
import { addDays, eachDay, isWeekend } from '../../lib/dates.js';
import { getParam } from '../../lib/params.js';

export const CLOSE_MODES = ['block', 'warn', 'off'];
const MAX_GAP_DAYS = 366;

const tableThere = async (db, table) => Boolean((await one(db, 'select to_regclass($1) as t', [`public.${table}`]))?.t);
const countOf = async (db, sql, params) => (await one(db, sql, params)).n;

/**
 * The checks, in the order they are shown. `table` is another module's table: the check is left out when it is not
 * there. `count(db, date)` answers how many things stand in the way; `labels` are for one and for several, `none`
 * is the sentence for a clean result.
 */
export const CLOSE_CHECKS = [
  {
    key: 'unprocessed_days', title: 'Earlier business days', param: 'close_check_unprocessed_days', fallback: 'warn', link: '/processing',
    labels: ['earlier business day has not been closed', 'earlier business days have not been closed'], none: 'Every earlier business day is closed',
    async count(db, date) {
      const firm = await one(db, 'select processing_date from firm order by id limit 1');
      if (!firm?.processing_date || firm.processing_date >= date) return 0;
      const from = addDays(firm.processing_date, 1);
      const to = addDays(date, -1);
      if (from > to) return 0;
      // A long gap is counted from its last year only: the answer is "many" either way.
      const start = addDays(to, -MAX_GAP_DAYS) > from ? addDays(to, -MAX_GAP_DAYS) : from;
      const holidays = new Set((await many(db, 'select date from holiday where exchange_id is null and date between $1 and $2', [start, to])).map((r) => r.date));
      return eachDay(start, to).filter((d) => !isWeekend(d) && !holidays.has(d)).length;
    },
  },
  {
    key: 'pending_imports', title: 'Import batches', param: 'close_check_pending_imports', fallback: 'warn', table: 'import_batch', link: '/imports/batches',
    labels: ['import batch is waiting to be approved or posted', 'import batches are waiting to be approved or posted'], none: 'No import batch is waiting to be approved or posted',
    // Statement files are compared in reconciliation and never posted, so they are not waiting for anything.
    count: (db) => countOf(db, `
      select count(*)::int as n from import_batch b
      where b.status in ('pending_approval', 'approved', 'posting', 'failed')
        and not exists (select 1 from import_template t where t.code = b.template_code and t.target = 'statement')`),
  },
  {
    key: 'unposted_deals', title: 'Deals', param: 'close_check_unposted_deals', fallback: 'warn', table: 'deal', link: '/orders',
    labels: ['deal dated on or before this day is not posted', 'deals dated on or before this day are not posted'], none: 'Every deal dated on or before this day is posted',
    count: (db, date) => countOf(db, "select count(*)::int as n from deal where status in ('entered', 'allocated') and trade_date <= $1", [date]),
  },
  {
    key: 'draft_transactions', title: 'Draft transactions', param: 'close_check_draft_transactions', fallback: 'warn', link: '/transactions',
    labels: ['draft transaction dated on or before this day is not posted', 'draft transactions dated on or before this day are not posted'], none: 'No draft transactions dated on or before this day',
    count: (db, date) => countOf(db, "select count(*)::int as n from txn where status = 'draft' and trade_date <= $1", [date]),
  },
  {
    key: 'open_recon_breaks', title: 'Reconciliation breaks', param: 'close_check_open_recon_breaks', fallback: 'off', table: 'recon_break', link: '/reconciliation',
    labels: ['reconciliation break is open', 'reconciliation breaks are open'], none: 'No reconciliation breaks are open',
    count: (db) => countOf(db, "select count(*)::int as n from recon_break where status = 'open'"),
  },
];

/** The mode a check runs in: the parameter's value when it is one of block, warn, off; the check's own default otherwise. */
export async function closeMode(db, check) {
  const value = await getParam(db, check.param, check.fallback);
  return CLOSE_MODES.includes(value) ? value : check.fallback;
}

/**
 * Run the checks for a date. Nothing is changed.
 * @returns [{ key, title, param, mode: 'block' | 'warn' | 'off', count: number | null, status: 'ok' | 'warning' | 'blocked' | 'off', text, link }]
 * `count` is null for a check that is switched off. A check whose table is absent is left out.
 */
export async function closeChecks(db, date, { tableExists = null } = {}) {
  const has = tableExists ?? ((table) => tableThere(db, table));
  const out = [];
  for (const check of CLOSE_CHECKS) {
    if (check.table && !(await has(check.table))) continue;
    const mode = await closeMode(db, check);
    if (mode === 'off') {
      out.push({ key: check.key, title: check.title, param: check.param, mode, count: null, status: 'off', text: 'Not checked', link: check.link });
      continue;
    }
    const count = await check.count(db, date);
    const status = count === 0 ? 'ok' : mode === 'block' ? 'blocked' : 'warning';
    const text = count === 0 ? check.none : `${count} ${check.labels[count === 1 ? 0 : 1]}`;
    out.push({ key: check.key, title: check.title, param: check.param, mode, count, status, text, link: check.link });
  }
  return out;
}

export const closeBlockers = (checks) => checks.filter((c) => c.status === 'blocked');
export const closeWarnings = (checks) => checks.filter((c) => c.status === 'warning');
