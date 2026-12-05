// Code lookups resolved in bulk: one query per referenced table per batch, never one per row.
import { many } from '../../db.js';
import { revealValue, searchKeys } from '../../lib/sensitive.js';

const AMBIGUOUS = Symbol('ambiguous');
const up = (v) => String(v).trim().toUpperCase();

/** A table looked up by its `code` column. `extra` adds columns to the record. */
const byCode = (table, label, extra = '') => ({
  label,
  async load(db, values) {
    const rows = await many(db, `select id, code${extra ? `, ${extra}` : ''} from ${table} where upper(code) = any($1::text[])`, [values]);
    return new Map(rows.map((r) => [up(r.code), r]));
  },
});

function put(map, key, record) {
  if (!key) return;
  const k = up(key);
  const had = map.get(k);
  if (had === undefined) map.set(k, record);
  else if (had !== AMBIGUOUS && had.id !== record.id) map.set(k, AMBIGUOUS);
}

const ACCOUNT_COLS = 'a.id, a.code, a.name, a.status, a.inception_date, a.approval_status';

// Custody client ids and bank account numbers are stored encrypted: they are found through their blind index
// (the whole value, ignoring case), and rows that are not encrypted yet are still compared as text.
const blindKeys = (table, column, values) => values.flatMap((v) => searchKeys(table, column, v));
const revealAlt = (table, column, rows) => rows.map((r) => (r.alt === null ? r : { ...r, alt: revealValue(table, column, r.alt) }));

export const LOOKUPS = {
  account: {
    label: 'account',
    account: true,
    async load(db, values) {
      const rows = await many(db, `select ${ACCOUNT_COLS} from account a where upper(a.code) = any($1::text[])`, [values]);
      return new Map(rows.map((r) => [up(r.code), r]));
    },
  },
  // An account code, or the client id of one of its custody accounts.
  account_or_custody: {
    label: 'account or custody client id',
    account: true,
    async load(db, values) {
      const rows = await many(
        db,
        `select ${ACCOUNT_COLS}, null::text as alt from account a where upper(a.code) = any($1::text[])
         union all
         select ${ACCOUNT_COLS}, ac.client_id as alt from account_custody ac join account a on a.id = ac.account_id
         where ac.client_id_bidx = any($2::text[]) or (ac.client_id_bidx is null and upper(ac.client_id) = any($1::text[]))`,
        [values, blindKeys('account_custody', 'client_id', values)],
      ).then((found) => revealAlt('account_custody', 'client_id', found));
      const map = new Map();
      // An account code wins over a custody id that happens to be spelled the same.
      for (const r of rows) if (r.alt === null) map.set(up(r.code), r);
      for (const r of rows) if (r.alt !== null && !rows.some((x) => x.alt === null && up(x.code) === up(r.alt))) put(map, r.alt, r);
      return map;
    },
  },
  // An account code, or the number of one of its bank accounts.
  account_or_bank: {
    label: 'account or bank account number',
    account: true,
    async load(db, values) {
      const rows = await many(
        db,
        `select ${ACCOUNT_COLS}, null::text as alt from account a where upper(a.code) = any($1::text[])
         union all
         select ${ACCOUNT_COLS}, ab.account_no as alt from account_bank ab join account a on a.id = ab.account_id
         where ab.account_no_bidx = any($2::text[]) or (ab.account_no_bidx is null and upper(ab.account_no) = any($1::text[]))`,
        [values, blindKeys('account_bank', 'account_no', values)],
      ).then((found) => revealAlt('account_bank', 'account_no', found));
      const map = new Map();
      for (const r of rows) if (r.alt === null) map.set(up(r.code), r);
      for (const r of rows) if (r.alt !== null && !rows.some((x) => x.alt === null && up(x.code) === up(r.alt))) put(map, r.alt, r);
      return map;
    },
  },
  // A security code, or an ISIN when no code matches.
  security: {
    label: 'security',
    async load(db, values) {
      const rows = await many(
        db,
        `select s.id, s.code, s.name, upper(s.isin) as isin, s.active, s.approval_status, st.family
         from security s join security_type st on st.id = s.security_type_id
         where upper(s.code) = any($1::text[]) or upper(s.isin) = any($1::text[])`,
        [values],
      );
      const map = new Map();
      for (const r of rows) map.set(up(r.code), r);
      const codes = new Set(rows.map((r) => up(r.code)));
      for (const r of rows) if (r.isin && !codes.has(r.isin)) put(map, r.isin, r);
      return map;
    },
  },
  txn_type: byCode('txn_type', 'transaction type', 'name, family, qty_effect, cash_effect, lot_action, income_kind'),
  benchmark: byCode('benchmark', 'benchmark', 'name, kind'),
  broker: byCode('broker', 'broker'),
  bank: byCode('bank', 'bank'),
  custodian: byCode('custodian', 'custodian'),
  exchange: byCode('exchange', 'exchange'),
  family_group: byCode('family_group', 'family group'),
  owner: byCode('owner', 'owner'),
  strategy: byCode('strategy', 'strategy'),
  pool: byCode('pool', 'pool'),
  staff: byCode('staff', 'staff member'),
  branch: byCode('branch', 'branch'),
  distributor: byCode('distributor', 'distributor'),
  issuer: byCode('issuer', 'issuer'),
  registrar: byCode('registrar', 'registrar'),
  security_type: byCode('security_type', 'security type', 'family'),
  security_subtype: byCode('security_subtype', 'detailed security type', 'security_type_id'),
};

/**
 * Load every lookup the columns need for these values.
 * `wanted` is Map(lookupName -> Set(text)); returns Map(lookupName -> Map(UPPER -> record)).
 */
export async function loadLookups(db, wanted) {
  const out = new Map();
  for (const [name, values] of wanted) {
    const def = LOOKUPS[name];
    if (!def) throw new Error(`Unknown lookup "${name}"`);
    const list = [...values].map(up).filter(Boolean);
    out.set(name, list.length ? await def.load(db, [...new Set(list)]) : new Map());
  }
  return out;
}

/** Resolve one value: { record } or { error }. */
export function resolveCode(lookups, name, value) {
  const record = lookups.get(name)?.get(up(value));
  const label = LOOKUPS[name]?.label || name;
  if (record === undefined) return { error: `Unknown ${label} "${String(value).trim()}"` };
  if (record === AMBIGUOUS) return { error: `"${String(value).trim()}" matches more than one ${label}; use its code` };
  return { record };
}
