// Security master module: CRUD resources plus price, search and detail routes.
import { requireRole } from '../../auth.js';
import { many, one, withTx } from '../../db.js';
import { asyncHandler, badRequest, notFound } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { isDate, today } from '../../lib/dates.js';
import { findStalePrices, getPrice, latestPriceSql, normalizePrice, priceChanges, setPrice, STALE_AFTER_DAYS } from './prices.js';
import { resources } from './resources.js';

export { resources };
export * from './prices.js';

const WRITE = ['admin', 'operations'];
const MAX_BULK = 10000;
const MAX_SEARCH_LENGTH = 200;
const MAX_FAMILIES = 20;
const like = (q) => `%${String(q).replace(/[\\%_]/g, '\\$&')}%`;
/** A code, ISIN or id as it arrives in a JSON row: text or a number, never an object. */
const scalar = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, 100) : '');

/** The search text of a request: one value of bounded length. */
function searchText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw badRequest('Send one search text', [{ path: 'q', message: 'Sent more than once' }]);
  if (value.length > MAX_SEARCH_LENGTH) throw badRequest('The search text is too long', [{ path: 'q', message: `At most ${MAX_SEARCH_LENGTH} characters` }]);
  return value;
}

function dateParam(value, fallback, path) {
  if (value === undefined || value === '') return fallback;
  if (!isDate(value)) throw badRequest('Give the date as YYYY-MM-DD', [{ path, message: 'Must be a date (YYYY-MM-DD)' }]);
  return value;
}

/**
 * Upsert many prices. Each row names its security by `security_id`, `security_code` or `isin`; a code or ISIN the
 * security used to have (security_identifier_history) is accepted when no security carries it today.
 * Bad rows are reported and skipped; good rows are saved. A price that differs from the one before it by more than
 * the parameter `price_change_alert_pct` is listed under `warnings`; with `holdOutliers` such rows are not saved
 * (they count as `held`) so that somebody can confirm them and send them again.
 * The price before is read once, before anything is saved: rows of the same upload are not compared with each other.
 *
 * @returns { received, inserted, updated, failed, held, errors: [{ index, message, details? }],
 *            warnings: [{ index, security_id, security_code, date, close, previous_date, previous_close, change_pct, held }] }
 */
export async function bulkSetPrices(db, rows, user, { holdOutliers = false } = {}) {
  const errors = [];
  const fail = (index, message, details) => errors.push({ index, message, details });
  const codes = [...new Set(rows.map((r) => scalar(r?.security_code)).filter(Boolean))];
  const isins = [...new Set(rows.map((r) => scalar(r?.isin).toUpperCase()).filter(Boolean))];
  const ids = [...new Set(rows.map((r) => Number(r?.security_id)).filter((n) => Number.isInteger(n) && n > 0))];
  const known = await many(
    db,
    'select id, code, upper(isin) as isin from security where id = any($1::bigint[]) or code = any($2::text[]) or upper(isin) = any($3::text[])',
    [ids, codes, isins],
  );
  const byId = new Map(known.map((s) => [s.id, s]));
  const byCode = new Map(known.map((s) => [s.code, s]));
  const byIsin = new Map();
  for (const s of known) if (s.isin) byIsin.set(s.isin, [...(byIsin.get(s.isin) || []), s]);
  // Identifiers that securities used to have, for the codes and ISINs nothing carries today.
  const former = await many(db, `
    select h.kind, upper(h.value) as value, s.id, s.code, upper(s.isin) as isin
    from security_identifier_history h join security s on s.id = h.security_id
    where (h.kind = 'code' and upper(h.value) = any($1::text[])) or (h.kind = 'isin' and upper(h.value) = any($2::text[]))`,
  [codes.filter((c) => !byCode.has(c)).map((c) => c.toUpperCase()), isins.filter((i) => !byIsin.has(i))]);
  const formerOf = (kind, value) => {
    const found = new Map(former.filter((f) => f.kind === kind && f.value === value.toUpperCase()).map((f) => [f.id, f]));
    return [...found.values()];
  };

  // First pass: which security and which price each row means.
  const ready = [];
  for (let index = 0; index < rows.length; index++) {
    const r = rows[index];
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      fail(index, 'Each row must be an object');
      continue;
    }
    let security;
    if (r.security_id !== undefined && r.security_id !== null && r.security_id !== '') security = byId.get(Number(r.security_id));
    else if (scalar(r.security_code)) {
      security = byCode.get(scalar(r.security_code));
      if (!security) {
        const old = formerOf('code', scalar(r.security_code));
        if (old.length > 1) {
          fail(index, `Code ${scalar(r.security_code)} was used by more than one security; use the current code`);
          continue;
        }
        security = old[0];
      }
    } else if (scalar(r.isin)) {
      let matches = byIsin.get(scalar(r.isin).toUpperCase()) || [];
      if (!matches.length) matches = formerOf('isin', scalar(r.isin));
      if (matches.length > 1) {
        fail(index, `ISIN ${scalar(r.isin)} matches more than one security; use the security code`);
        continue;
      }
      security = matches[0];
    } else {
      fail(index, 'Give security_id, security_code or isin', [{ path: 'security_id', message: 'Required' }]);
      continue;
    }
    if (!security) {
      fail(index, 'Unknown security', [{ path: 'security_id', message: 'Not found' }]);
      continue;
    }
    try {
      // Only the fields of a price are read from the row; ids, users and timestamps are never taken from it.
      ready.push({ index, security, price: normalizePrice({ security_id: security.id, date: r.date, close: r.close, settle: r.settle, source: r.source }) });
    } catch (err) {
      fail(index, err.message, err.details);
    }
  }

  const changes = await priceChanges(db, ready.map((x) => x.price));
  const warnings = [];
  let inserted = 0;
  let updated = 0;
  let held = 0;
  for (let i = 0; i < ready.length; i++) {
    const { index, security, price } = ready[i];
    const change = changes[i];
    if (change?.flagged) {
      warnings.push({
        index, security_id: security.id, security_code: security.code, date: price.date, close: price.close,
        previous_date: change.previous_date, previous_close: change.previous_close, change_pct: change.change_pct, held: holdOutliers,
      });
      if (holdOutliers) {
        held++;
        continue;
      }
    }
    // A savepoint per row keeps one database error from undoing the rows before it.
    await db.query('savepoint bulk_price');
    try {
      const saved = await setPrice(db, price, user);
      await db.query('release savepoint bulk_price');
      if (saved.inserted) inserted++;
      else updated++;
    } catch (err) {
      await db.query('rollback to savepoint bulk_price');
      fail(index, err.status ? err.message : 'Could not save this price');
    }
  }
  errors.sort((a, b) => a.index - b.index);
  return { received: rows.length, inserted, updated, failed: errors.length, held, errors, warnings };
}

/** A security with the names around it, current classification, ratings and latest price. */
export async function getSecurityFull(db, id, asOf = today()) {
  const security = await one(
    db,
    `select s.*, st.code as security_type_code, st.name as security_type_name, st.family,
            ss.code as security_subtype_code, ss.name as security_subtype_name, ss.equity_oriented,
            ac.id as asset_class_id, ac.code as asset_class_code, ac.name as asset_class_name,
            i.name as issuer_name, rg.name as registrar_name, ex.name as exchange_name,
            u.code as underlying_code, u.name as underlying_name
     from security s
     join security_type st on st.id = s.security_type_id
     join asset_class ac on ac.id = st.asset_class_id
     left join security_subtype ss on ss.id = s.security_subtype_id
     left join issuer i on i.id = s.issuer_id
     left join registrar rg on rg.id = s.registrar_id
     left join exchange ex on ex.id = s.exchange_id
     left join security u on u.id = s.underlying_id
     where s.id = $1`,
    [id],
  );
  if (!security) throw notFound('Security');
  const dimensions = await many(
    db,
    `select distinct on (v.dimension_id) v.dimension_id, d.code as dimension_code, d.name as dimension_name,
            v.dimension_value_id, dv.code as value_code, dv.name as value_name, v.valid_from
     from security_dimension_value v
     join dimension d on d.id = v.dimension_id
     join dimension_value dv on dv.id = v.dimension_value_id
     where v.security_id = $1 and v.valid_from <= $2
     order by v.dimension_id, v.valid_from desc, v.id desc`,
    [id, asOf],
  );
  const ratings = await many(
    db,
    `select distinct on (g.rating_agency_id) r.id, g.rating_agency_id, ra.code as agency_code, ra.name as agency_name,
            r.rating_grade_id, g.grade, g.rank, r.valid_from
     from security_rating r
     join rating_grade g on g.id = r.rating_grade_id
     join rating_agency ra on ra.id = g.rating_agency_id
     where r.security_id = $1 and r.valid_from <= $2
     order by g.rating_agency_id, r.valid_from desc, r.id desc`,
    [id, asOf],
  );
  const latest_rating = [...ratings].sort((a, b) => (a.valid_from === b.valid_from ? b.id - a.id : a.valid_from < b.valid_from ? 1 : -1))[0] ?? null;
  const debt_schedule = await many(db, 'select id, date, kind, amount, rate from debt_schedule where security_id = $1 order by date, id', [id]);
  const p = await getPrice(db, id, asOf);
  const latest_price = p ? { date: p.date, close: p.close, settle: p.settle, source: p.source } : null;
  const former_identifiers = await many(db, 'select id, kind, value, valid_until, note from security_identifier_history where security_id = $1 order by valid_until desc, id desc', [id]);
  return { ...security, as_of: asOf, dimensions, ratings, latest_rating, latest_price, debt_schedule, former_identifiers };
}

/** 'debt,deposit' or ['debt', 'deposit'] -> ['debt', 'deposit']; null when no family was asked for. */
function familyList(family) {
  const list = (Array.isArray(family) ? family : String(family ?? '').split(',')).map((f) => String(f).trim()).filter(Boolean);
  if (list.length > MAX_FAMILIES) throw badRequest('Too many families', [{ path: 'family', message: `At most ${MAX_FAMILIES}` }]);
  return list.length ? list : null;
}

const SEARCH_WHERE = `
  ($1::text = '' or s.code ilike $2 or s.name ilike $2 or s.isin ilike $2
   or exists (select 1 from security_identifier_history h where h.security_id = s.id and h.kind in ('code', 'isin') and upper(h.value) = upper($1)))
  and (s.active or $3::boolean) and ($4::text[] is null or st.family = any($4))`;
// The prefix test compares text, not a pattern: % and _ in what was typed mean themselves here too.
const SEARCH_ORDER = '(lower(s.code) = lower($1)) desc, (left(lower(s.code), length($1)) = lower($1)) desc, s.name, s.id';

/**
 * Securities matching code, name or ISIN, each with its latest price. Active only unless `all`.
 * @param options { all, family: one family, a comma-separated list or an array, limit: 1 to 200 (default 25),
 *                  asOf: the price is the latest on or before this date (default: the latest of any date) }
 */
export function searchSecurities(db, q = '', { all = false, family = null, limit = 25, asOf = null } = {}) {
  const term = String(q ?? '').trim().slice(0, MAX_SEARCH_LENGTH);
  return many(
    db,
    `select s.id, s.code, s.name, s.isin, st.family, lp.close as price, lp.date as price_date
     from security s
     join security_type st on st.id = s.security_type_id
     left join lateral (${latestPriceSql('s.id', '($5::date is null or p.date <= $5)', 'p.close, p.date')}
     ) lp on true
     where ${SEARCH_WHERE}
     order by ${SEARCH_ORDER}
     limit ${Math.min(200, Math.max(1, Number(limit) || 25))}`,
    [term, like(term), !!all, familyList(family), asOf || null],
  );
}

/**
 * A page of securities for the price-entry screen: each with its last price on or before `date`
 * (`price`, `price_date`, `price_source`), so a price already entered for the date shows as such.
 * Same matching and ordering as searchSecurities, but paged over every match.
 * @returns { date, rows, total, page, pageSize }
 */
export async function priceGrid(db, date, { q = '', family = null, all = false, page = 1, pageSize = 50 } = {}) {
  const term = String(q ?? '').trim().slice(0, MAX_SEARCH_LENGTH);
  const size = Math.min(200, Math.max(1, Number(pageSize) || 50));
  const pageNo = Math.max(1, Number(page) || 1);
  const params = [term, like(term), !!all, familyList(family)];
  const from = 'from security s join security_type st on st.id = s.security_type_id';
  const { total } = await one(db, `select count(*)::int as total ${from} where ${SEARCH_WHERE}`, params);
  const rows = await many(db, `
    select s.id, s.code, s.name, s.isin, st.family, lp.close as price, lp.date as price_date, lp.source as price_source
    ${from}
    left join lateral (${latestPriceSql('s.id', 'p.date <= $5', 'p.close, p.date, p.source')}
    ) lp on true
    where ${SEARCH_WHERE}
    order by ${SEARCH_ORDER} limit ${size} offset ${(pageNo - 1) * size}`, [...params, date]);
  return { date, rows, total, page: pageNo, pageSize: size };
}

export default {
  name: 'securities',
  resources,
  register(router) {
    router.get('/securities/search', asyncHandler(async (req, res) => {
      const asOf = req.query.as_of ? dateParam(req.query.as_of, null, 'as_of') : null;
      const given = req.query.limit;
      if (given !== undefined && given !== '' && !/^\d{1,3}$/.test(String(given))) throw badRequest('limit must be a whole number from 1 to 200', [{ path: 'limit', message: 'From 1 to 200' }]);
      const limit = given === undefined || given === '' ? 25 : Number(given);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw badRequest('limit must be a whole number from 1 to 200', [{ path: 'limit', message: 'From 1 to 200' }]);
      res.json(await searchSecurities(req.db, searchText(req.query.q), { all: !!req.query.all, family: req.query.family, limit, asOf }));
    }));

    router.get('/securities/price-grid', asyncHandler(async (req, res) => {
      const date = dateParam(req.query.date, today(), 'date');
      res.json(await priceGrid(req.db, date, { q: searchText(req.query.q), family: req.query.family, all: !!req.query.all, page: req.query.page, pageSize: req.query.pageSize }));
    }));

    router.get('/securities/:id/full', asyncHandler(async (req, res) => {
      const asOf = dateParam(req.query.as_of, today(), 'as_of');
      res.json(await getSecurityFull(req.db, /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : 0, asOf));
    }));

    // Up to MAX_BULK prices in one transaction: for the roles that maintain prices only. Securities and prices are
    // reference data shared by every client, so a user's coverage does not come into it.
    router.post('/prices/bulk', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const rows = Array.isArray(req.body) ? req.body : req.body?.rows;
      if (!Array.isArray(rows)) throw badRequest('Send an array of prices, or { rows: [...] }');
      if (rows.length > MAX_BULK) throw badRequest(`Send at most ${MAX_BULK} prices at a time`);
      // { rows, hold_outliers: true } keeps back prices that moved more than the alert percentage, for confirmation.
      const holdOutliers = !Array.isArray(req.body) && req.body?.hold_outliers === true;
      const result = await withTx(async (tx) => {
        const out = await bulkSetPrices(tx, rows, req.user, { holdOutliers });
        const { errors, warnings, held, ...rest } = out;
        const counts = held ? { ...rest, held } : rest;
        if (counts.inserted + counts.updated > 0) await audit(tx, req.user, 'price', null, 'bulk_upsert', null, counts);
        return out;
      });
      res.json(result);
    }));

    router.get('/prices/missing', asyncHandler(async (req, res) => {
      const date = dateParam(req.query.date, today(), 'date');
      const rows = await findStalePrices(req.db, date);
      res.json({ date, stale_after_days: STALE_AFTER_DAYS, rows });
    }));
  },
};
