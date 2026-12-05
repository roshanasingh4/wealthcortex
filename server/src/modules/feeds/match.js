// Matching what a feed calls an instrument, an investor's folio or a transaction type to the records here.
// One query per table per run; the lookups themselves are in memory.
import { many } from '../../db.js';
import { revealValue, searchKeys } from '../../lib/sensitive.js';

const up = (v) => String(v ?? '').trim().toUpperCase();

/**
 * Everything needed to resolve instruments: the security master and the saved aliases.
 * The master is read whole (a firm's master runs to thousands of rows, a bhavcopy to as many lines).
 */
export async function loadInstrumentIndex(db) {
  const securities = await many(
    db,
    `select s.id, s.code, s.name, upper(s.isin) as isin, s.ext_refs, s.face_value, s.lot_size, s.active, s.approval_status, st.family,
            s.underlying_id, s.expiry_date, s.strike, s.derivative_kind
     from security s join security_type st on st.id = s.security_type_id`,
  );
  const aliases = await many(db, "select scheme, upper(value) as value, action, security_id from feed_alias where kind = 'instrument'");
  const byId = new Map(securities.map((s) => [Number(s.id), s]));
  const byCode = new Map(securities.map((s) => [up(s.code), s]));
  const byIsin = new Map();
  const byRef = new Map();
  for (const s of securities) {
    if (s.isin) byIsin.set(s.isin, [...(byIsin.get(s.isin) || []), s]);
    for (const [scheme, value] of Object.entries(s.ext_refs || {})) {
      if (value === null || typeof value === 'object' || value === '') continue;
      const k = `${scheme}:${up(value)}`;
      byRef.set(k, [...(byRef.get(k) || []), s]);
    }
  }
  const alias = new Map(aliases.map((a) => [`${a.scheme}:${a.value}`, a]));
  return { securities, byId, byCode, byIsin, byRef, alias };
}

/**
 * The securities a feed row stands for.
 *   row: { isins: [..], refs: { scheme: value }, code? }   (code = the code the security would have here)
 * Order: a saved alias, the ISIN, an external reference kept on the security (ext_refs), then the code.
 * Returns { securities: [..], via } | { ignored: true } | { securities: [], reason }.
 */
export function resolveInstrument(index, row) {
  const keys = [...Object.entries(row.refs || {}).map(([scheme, value]) => `${scheme}:${up(value)}`), ...(row.isins || []).map((i) => `isin:${up(i)}`)];
  for (const k of keys) {
    const a = index.alias.get(k);
    if (!a) continue;
    if (a.action === 'ignore') return { ignored: true };
    const s = index.byId.get(Number(a.security_id));
    if (s) return { securities: [s], via: 'alias' };
  }
  const found = new Map();
  for (const i of row.isins || []) {
    const list = index.byIsin.get(up(i)) || [];
    if (list.length > 1) return { securities: [], reason: `ISIN ${up(i)} is on ${list.length} securities (${list.slice(0, 3).map((s) => s.code).join(', ')}). Choose the one this file means.` };
    if (list[0]) found.set(list[0].id, list[0]);
  }
  if (found.size) return { securities: [...found.values()], via: 'isin' };
  for (const [scheme, value] of Object.entries(row.refs || {})) {
    const list = index.byRef.get(`${scheme}:${up(value)}`) || [];
    if (list.length > 1) return { securities: [], reason: `${list.length} securities carry the reference ${scheme} = ${value}. Choose the one this file means.` };
    if (list[0]) return { securities: [list[0]], via: 'reference' };
  }
  if (row.code) {
    const s = index.byCode.get(up(row.code));
    if (s) {
      // The same code on a security with another ISIN is a different instrument that happens to share the name.
      const isins = (row.isins || []).map(up);
      if (s.isin && isins.length && !isins.includes(s.isin)) return { securities: [], reason: `A security with the code ${s.code} exists, but its ISIN is ${s.isin}, not ${isins.join(' or ')}.` };
      return { securities: [s], via: 'code' };
    }
  }
  return { securities: [] };
}

const strikeKey = (v) => (v === null || v === undefined || v === '' ? '' : String(Number(v)));

/**
 * Derivative contracts of the master, findable by what an exchange file says about a contract:
 * underlying symbol, expiry, future / call / put and strike.
 */
export function contractIndex(index) {
  const byTerms = new Map();
  for (const s of index.securities) {
    if (!s.underlying_id || !s.derivative_kind || !s.expiry_date) continue;
    const u = index.byId.get(Number(s.underlying_id));
    if (!u) continue;
    const names = new Set([up(u.code)]);
    for (const scheme of ['nse_symbol', 'bse_symbol']) if (u.ext_refs?.[scheme]) names.add(up(u.ext_refs[scheme]));
    for (const [k, a] of index.alias) if (a.action === 'map' && Number(a.security_id) === Number(u.id) && k.startsWith('nse_symbol:')) names.add(k.slice('nse_symbol:'.length));
    for (const name of names) byTerms.set(`${name}|${s.expiry_date}|${s.derivative_kind}|${strikeKey(s.derivative_kind === 'future' ? '' : s.strike)}`, s);
  }
  return {
    find(row) {
      const direct = resolveInstrument(index, { refs: row.refs, code: row.name || null });
      if (direct.ignored) return { ignored: true };
      if (direct.securities?.length) return { security: direct.securities[0] };
      const c = row.contract;
      const s = byTerms.get(`${up(c.underlying)}|${c.expiry}|${c.kind}|${strikeKey(c.kind === 'future' ? '' : c.strike)}`);
      return s ? { security: s } : {};
    },
  };
}

/**
 * Folios to accounts: saved aliases first, then a custody client id that equals the folio number.
 * Custody client ids are stored encrypted, so they are found through their blind index for the folios of this
 * file only (rows written before encryption are still compared as text).
 */
export async function loadAccountIndex(db, scheme, folios = []) {
  const aliases = await many(
    db,
    `select upper(fa.value) as value, fa.action, a.id, a.code, a.name from feed_alias fa left join account a on a.id = fa.account_id
     where fa.kind = 'account' and fa.scheme = $1`,
    [scheme],
  );
  const wanted = [...new Set(folios.map(up))].filter(Boolean);
  const custody = wanted.length
    ? (await many(
      db,
      `select ac.client_id, a.id, a.code, a.name from account_custody ac join account a on a.id = ac.account_id
       where ac.client_id_bidx = any($2::text[]) or (ac.client_id_bidx is null and upper(ac.client_id) = any($1::text[]))`,
      [wanted, wanted.flatMap((v) => searchKeys('account_custody', 'client_id', v))],
    )).map((c) => ({ ...c, value: up(revealValue('account_custody', 'client_id', c.client_id)) }))
    : [];
  const byAlias = new Map(aliases.map((a) => [a.value, a]));
  const byCustody = new Map();
  for (const c of custody) byCustody.set(c.value, [...(byCustody.get(c.value) || []), { id: c.id, code: c.code, name: c.name }]);
  return {
    find(folio) {
      const a = byAlias.get(up(folio));
      if (a) return a.action === 'ignore' ? { ignored: true } : a.id ? { account: a } : {};
      const list = byCustody.get(up(folio)) || [];
      const distinct = new Map(list.map((c) => [c.id, c]));
      if (distinct.size > 1) return { reason: `${distinct.size} accounts have a custody client ID equal to this folio. Choose the account.` };
      return list[0] ? { account: list[0] } : {};
    },
  };
}

/** A registrar's transaction codes, from the editable map. */
export async function loadTypeMap(db, registrar) {
  const rows = await many(db, 'select upper(code) as code, match, action, txn_type_code from feed_txn_type_map where registrar = $1 and active', [registrar]);
  const exact = new Map(rows.map((r) => [r.code, r]));
  const prefixes = rows.filter((r) => r.match === 'prefix').sort((a, b) => b.code.length - a.code.length);
  return {
    /** The mapping for the first of these codes that has one: the code as it stands, else the longest mapped prefix. */
    find(codes) {
      for (const code of codes) {
        const c = up(code);
        if (exact.has(c)) return exact.get(c);
      }
      for (const code of codes) {
        const c = up(code);
        const p = prefixes.find((r) => c.startsWith(r.code));
        if (p) return p;
      }
      return null;
    },
  };
}
