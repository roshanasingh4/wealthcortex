// From parsed rows to what a run will load: each row is matched against the masters and becomes either a
// line of the import file or an item that says why it is not one. Nothing is written here.
import { many, one } from '../../db.js';
import { D } from '../../lib/money.js';
import { contractIndex, loadAccountIndex, loadInstrumentIndex, loadTypeMap, resolveInstrument } from './match.js';

const MAX_ERROR_ITEMS = 5000;

/** Collects items, adding up repeats of the same thing (an unknown folio on forty lines is one item). */
function itemList() {
  const byKey = new Map();
  const list = [];
  return {
    list,
    add(item) {
      const k = item.key ? `${item.kind}|${item.status}|${item.key}` : null;
      const had = k && byKey.get(k);
      if (had) {
        had.occurrences += item.occurrences || 1;
        return had;
      }
      const stored = { line_no: null, key: '', label: null, field: null, message: null, occurrences: 1, data: {}, ...item };
      list.push(stored);
      if (k) byKey.set(k, stored);
      return stored;
    },
  };
}

const aliasOf = (key) => {
  const i = key.indexOf(':');
  return { scheme: key.slice(0, i), value: key.slice(i + 1) };
};

function addParseProblems(items, parsed) {
  let errors = 0;
  for (const e of parsed.errors) {
    errors++;
    if (errors <= MAX_ERROR_ITEMS) items.add({ kind: 'row', status: 'error', line_no: e.line, field: e.field || null, message: e.message });
  }
  for (const s of parsed.skipped || []) items.add({ kind: 'row', status: 'skipped', line_no: s.line, label: s.label, message: s.message });
  return { errorLines: new Set(parsed.errors.map((e) => e.line)).size, skipped: (parsed.skipped || []).length };
}

const dateRange = (dates) => {
  const sorted = dates.filter(Boolean).sort();
  return { date_from: sorted[0] || null, date_to: sorted[sorted.length - 1] || null };
};

// ---------------------------------------------------------------- prices

async function evaluatePrices(db, connector, parsed, items) {
  const index = await loadInstrumentIndex(db);
  const chosen = new Map(); // security|date -> { row, security }
  let unmatched = 0;
  let ignored = 0;
  let skipped = 0;
  for (const row of parsed.rows) {
    const res = resolveInstrument(index, row);
    if (res.ignored) {
      ignored++;
      items.add({ kind: 'instrument', status: 'ignored', line_no: row.line, key: row.key, label: row.label, message: 'Set aside earlier: prices for it are not loaded.' });
      continue;
    }
    if (!res.securities.length) {
      unmatched++;
      const draft = row.draft?.refused ? null : row.draft;
      items.add({
        kind: 'instrument', status: 'unmatched', line_no: row.line, key: row.key, label: row.label,
        message: res.reason || 'Not in the security master.',
        data: { alias: aliasOf(row.key), isins: row.isins, date: row.date, close: row.close, ...(draft ? { draft } : { cannot_add: row.draft?.refused || 'The file does not say enough to add it.' }) },
      });
      continue;
    }
    for (const security of res.securities) {
      const k = `${security.id}|${row.date}`;
      const had = chosen.get(k);
      if (!had) chosen.set(k, { row, security });
      else {
        // Two lines for one security on one day (the same ISIN under two series): the main series is kept.
        const keep = had.row.rank <= row.rank ? had : { row, security };
        const drop = keep === had ? row : had.row;
        chosen.set(k, keep);
        skipped++;
        items.add({ kind: 'row', status: 'skipped', line_no: drop.line, label: drop.label, message: `Line ${keep.row.line} gives the price of ${security.code} for ${row.date}; this line is another series of the same security.` });
      }
    }
  }
  const lines = [...chosen.values()].sort((a, b) => a.row.line - b.row.line).map(({ row, security }) => [security.code, row.date, row.close, connector.priceSource, row.line]);
  return {
    headings: ['Security code', 'Date', 'Close', 'Source', 'Line'], lines,
    counts: { matched: lines.length, new: 0, unmatched, ignored, skipped }, ...dateRange(parsed.rows.map((r) => r.date)),
  };
}

async function evaluateDerivativePrices(db, connector, parsed, items) {
  const index = await loadInstrumentIndex(db);
  const contracts = contractIndex(index);
  const lines = [];
  let unmatched = 0;
  let ignored = 0;
  for (const row of parsed.rows) {
    const groupKey = `nse_fo_group:${row.group}`;
    if (index.alias.get(`nse_fo_group:${row.group.toUpperCase()}`)?.action === 'ignore') {
      ignored++;
      items.add({ kind: 'instrument', status: 'ignored', line_no: row.line, key: groupKey, label: row.groupLabel, message: 'Set aside earlier: prices for these contracts are not loaded.' });
      continue;
    }
    const found = contracts.find(row);
    if (found.ignored) {
      ignored++;
      items.add({ kind: 'instrument', status: 'ignored', line_no: row.line, key: `nse_contract:${row.name || row.label}`, label: row.label, message: 'Set aside earlier.' });
    } else if (found.security) {
      lines.push([found.security.code, row.date, row.close, row.settle || '', connector.priceSource, row.line]);
    } else {
      unmatched++;
      // One item per underlying and kind of contract: a day's file has tens of thousands of strikes.
      items.add({
        kind: 'instrument', status: 'unmatched', line_no: row.line, key: groupKey, label: row.groupLabel,
        message: 'Contracts that are not in the security master. Add the contract you hold in Securities (with its underlying, expiry and strike) and check the file again.',
        data: { alias: aliasOf(groupKey), cannot_add: 'Derivative contracts are added in Securities.', group: true },
      });
    }
  }
  return {
    headings: ['Security code', 'Date', 'Close', 'Settlement price', 'Source', 'Line'], lines,
    counts: { matched: lines.length, new: 0, unmatched, ignored, skipped: 0 }, ...dateRange(parsed.rows.map((r) => r.date)),
  };
}

// ---------------------------------------------------------------- security master

export const SECURITY_HEADINGS = ['Code', 'Name', 'ISIN', 'Detailed type', 'Exchange code', 'Face value', 'Lot size', 'Fund plan', 'Fund option', 'Sector', 'Line'];

/** A line of the securities import file from a draft. `exchanges` are the exchange codes that exist here. */
export function securityLine(draft, line, exchanges) {
  const exchange = draft.exchange && exchanges.has(String(draft.exchange).toUpperCase()) ? draft.exchange : '';
  return [draft.code, draft.name, draft.isin || '', draft.security_subtype || '', exchange, draft.face_value || '', draft.lot_size || '', draft.fund_plan || '', draft.fund_option || '', draft.sector || '', line];
}

export async function exchangeCodes(db) {
  return new Set((await many(db, 'select upper(code) as code from exchange')).map((e) => e.code));
}

async function evaluateMaster(db, connector, parsed, items, { selection }) {
  const index = await loadInstrumentIndex(db);
  const exchanges = await exchangeCodes(db);
  const lines = [];
  let matched = 0;
  let fresh = 0;
  let errors = 0;
  let changed = 0;
  const all = selection?.include_new === 'all';
  const picked = new Set(selection?.keys || []);
  const seen = new Map();
  for (const row of parsed.rows) {
    if (seen.has(row.key)) {
      errors++;
      items.add({ kind: 'row', status: 'error', line_no: row.line, label: row.label, message: `expected each security once, but this one is already on line ${seen.get(row.key)}` });
      continue;
    }
    seen.set(row.key, row.line);
    const res = resolveInstrument(index, { isins: row.isins, refs: row.refs, code: row.draft.code });
    if (res.ignored) continue;
    if (res.securities.length > 1 || res.reason) {
      errors++;
      items.add({ kind: 'instrument', status: 'error', line_no: row.line, key: row.key, label: row.label, message: res.reason || 'The ISINs on this line belong to more than one security here.' });
      continue;
    }
    const existing = res.securities[0];
    if (existing) {
      matched++;
      const differs = existing.name !== row.draft.name || (row.draft.face_value && !D(existing.face_value || 0).eq(row.draft.face_value)) || (!existing.isin && row.draft.isin);
      if (differs) changed++;
      // An update is written under the code the security already has; blank cells leave fields alone.
      if (differs && selection?.update_existing) lines.push(securityLine({ code: existing.code, name: row.draft.name, isin: existing.isin ? '' : row.draft.isin, face_value: row.draft.face_value }, row.line, exchanges));
      continue;
    }
    fresh++;
    const take = all || picked.has(row.key);
    items.add({ kind: 'instrument', status: take ? 'loaded' : 'new', line_no: row.line, key: row.key, label: row.label, message: row.draft.note || null, data: { draft: row.draft } });
    if (take) lines.push(securityLine(row.draft, row.line, exchanges));
  }
  const notes = [];
  if (connector.exchange && !exchanges.has(connector.exchange)) notes.push(`There is no exchange with the code ${connector.exchange} under Reference, so new securities are added without an exchange.`);
  if (changed) notes.push(`${changed} ${changed === 1 ? 'security that is' : 'securities that are'} already in the master ${changed === 1 ? 'has' : 'have'} a different name or face value in this file. ${selection?.update_existing ? 'They are updated.' : 'They are left as they are unless you choose to update them.'}`);
  return { headings: SECURITY_HEADINGS, lines, counts: { matched, new: fresh, unmatched: 0, ignored: 0, skipped: 0, error: errors }, notes, date_from: null, date_to: null, changed };
}

// ---------------------------------------------------------------- corporate actions

async function evaluateCorporateActions(db, connector, parsed, items) {
  const index = await loadInstrumentIndex(db);
  const table = await one(db, "select to_regclass('public.corporate_action') as t");
  const lines = [];
  const wanted = [];
  let unmatched = 0;
  let ignored = 0;
  let skipped = 0;
  for (const row of parsed.rows) {
    const res = resolveInstrument(index, row);
    if (res.ignored) {
      ignored++;
      items.add({ kind: 'instrument', status: 'ignored', line_no: row.line, key: row.key, label: row.label, message: 'Set aside earlier.' });
    } else if (!res.securities.length) {
      unmatched++;
      items.add({ kind: 'instrument', status: 'unmatched', line_no: row.line, key: row.key, label: row.label, message: res.reason || 'Not in the security master.', data: { alias: aliasOf(row.key), cannot_add: 'Add it from a price file or in Securities.' } });
    } else wanted.push({ row, security: res.securities[0] });
  }
  // An announcement that is already a corporate action here (from an earlier file, or entered by hand) is not made twice.
  const existing = table?.t && wanted.length
    ? await many(db, "select id, security_id, kind, ex_date, rate, ratio_new, ratio_old from corporate_action where security_id = any($1::bigint[]) and status <> 'reversed'", [[...new Set(wanted.map((w) => w.security.id))]])
    : [];
  const same = (a, b) => (a === null || a === '' || a === undefined ? b === null || b === '' || b === undefined : b !== null && b !== '' && b !== undefined && D(a).eq(b));
  const inFile = new Map();
  for (const { row, security } of wanted) {
    const a = row.action;
    const dup = existing.find((e) => Number(e.security_id) === Number(security.id) && e.kind === a.kind && e.ex_date === a.ex_date && same(a.amount, e.rate) && same(a.ratio_num, e.ratio_new) && same(a.ratio_den, e.ratio_old));
    const k = `${security.id}|${a.kind}|${a.ex_date}|${a.amount}|${a.ratio_num}|${a.ratio_den}`;
    if (dup || inFile.has(k)) {
      skipped++;
      items.add({ kind: 'row', status: 'skipped', line_no: row.line, label: row.label, message: dup ? `Already in Corporate actions (number ${dup.id}).` : `The same announcement is on line ${inFile.get(k)}.` });
      continue;
    }
    inFile.set(k, row.line);
    lines.push([security.code, a.kind, a.ex_date, a.record_date, a.ratio_num, a.ratio_den, a.amount, a.narration, row.line]);
  }
  return {
    headings: ['Security code', 'Kind', 'Ex date', 'Record date', 'Ratio: new', 'Ratio: held', 'Amount per unit', 'Narration', 'Line'], lines,
    counts: { matched: lines.length, new: 0, unmatched, ignored, skipped }, ...dateRange(parsed.rows.map((r) => r.action.ex_date)),
  };
}

// ---------------------------------------------------------------- registrar transactions

async function evaluateTransactions(db, connector, parsed, items, { ignoredKeys }) {
  const reg = connector.registrar;
  const index = await loadInstrumentIndex(db);
  const accounts = await loadAccountIndex(db, `${reg}_folio`, parsed.rows.map((r) => r.folio));
  const types = await loadTypeMap(db, reg);
  const txnTypes = new Map((await many(db, 'select code, qty_effect, cash_effect from txn_type')).map((t) => [t.code, t]));
  const setAside = new Set(ignoredKeys || []);
  const lines = [];
  let unmatched = 0;
  let ignored = 0;
  const plus = (...values) => {
    const total = values.reduce((sum, v) => sum.plus(D(v)), D(0));
    return total.isZero() ? '' : total.toFixed();
  };
  for (const row of parsed.rows) {
    const label = `${row.external_ref}: ${row.typeCodes.join('/')} ${row.scheme || row.product}, ${row.date}`;
    if (setAside.has(row.external_ref)) {
      ignored++;
      items.add({ kind: 'row', status: 'ignored', line_no: row.line, key: row.external_ref, label, message: 'Set aside for this file by a person.' });
      continue;
    }
    let blocked = false;
    const stop = (item) => {
      blocked = true;
      items.add({ line_no: row.line, ...item });
    };

    const mapped = types.find(row.typeCodes);
    if (mapped?.action === 'ignore') {
      ignored++;
      items.add({ kind: 'txn_type', status: 'ignored', line_no: row.line, key: `${reg}_type:${row.typeCodes[0]}`, label: `Transaction type ${row.typeCodes[0]}`, message: 'This type is set to be left out in the registrar transaction types.' });
      continue;
    }
    if (row.reversal) {
      stop({ kind: 'row', status: 'unmatched', key: row.external_ref, label, message: 'This line reverses or rejects an earlier transaction (negative units or amount, or mode R). Reverse the original in Transactions if it was loaded, then set this line aside.', data: { can_ignore: true } });
    } else if (!mapped) {
      stop({ kind: 'txn_type', status: 'unmatched', key: `${reg}_type:${row.typeCodes[0]}`, label: `Transaction type ${row.typeCodes.join(' / ')}${row.nature ? ` (${row.nature})` : ''}`, message: 'This registrar code has no transaction type yet. Choose one, or set it to be left out.', data: { registrar: reg, code: row.typeCodes[0] } });
    } else if (mapped.action === 'review' || !txnTypes.has(mapped.txn_type_code)) {
      stop({ kind: 'row', status: 'unmatched', key: row.external_ref, label, message: mapped.action === 'review' ? 'Lines of this type are entered by hand (see the registrar transaction types). Enter it in Transactions, then set this line aside.' : `The transaction type ${mapped.txn_type_code} this code is mapped to does not exist.`, data: { can_ignore: true } });
    }

    const acc = accounts.find(row.folio);
    if (acc.ignored) {
      ignored++;
      items.add({ kind: 'account', status: 'ignored', line_no: row.line, key: `${reg}_folio:${row.folio}`, label: `Folio ${row.folio}`, message: 'Set aside earlier: transactions in this folio are not loaded.' });
      continue;
    }
    if (!acc.account) {
      stop({ kind: 'account', status: 'unmatched', key: `${reg}_folio:${row.folio}`, label: `Folio ${row.folio}${row.investor ? `, ${row.investor}` : ''}`, message: acc.reason || 'No account is linked to this folio yet.', data: { alias: { scheme: `${reg}_folio`, value: row.folio } } });
    }

    const sec = resolveInstrument(index, { refs: { [`${reg}_product`]: row.product, [`${reg}_code`]: row.product }, isins: [] });
    if (sec.ignored) {
      ignored++;
      items.add({ kind: 'instrument', status: 'ignored', line_no: row.line, key: `${reg}_product:${row.product}`, label: `${row.product} ${row.scheme}`.trim(), message: 'Set aside earlier: transactions in this scheme are not loaded.' });
      continue;
    }
    if (!sec.securities.length) {
      stop({ kind: 'instrument', status: 'unmatched', key: `${reg}_product:${row.product}`, label: `${row.product} ${row.scheme}`.trim(), message: sec.reason || 'This registrar scheme code is not linked to a security yet.', data: { alias: { scheme: `${reg}_product`, value: row.product }, cannot_add: 'Add the scheme from the AMFI scheme master, then link it here.' } });
    }
    if (blocked) {
      unmatched++;
      continue;
    }

    const type = txnTypes.get(mapped.txn_type_code);
    const movesCash = type.cash_effect !== 0;
    const movesUnits = type.qty_effect !== 0;
    const buySide = type.cash_effect < 0;
    lines.push([
      acc.account.code, type.code, sec.securities[0].code, row.date,
      movesUnits ? row.units : '', movesUnits ? row.price : '', row.amount,
      // Tax deducted and securities transaction tax come off what a sale or a dividend pays; stamp duty adds to what a purchase costs.
      movesCash && !buySide ? plus(row.stt, row.tds) : '',
      movesCash && buySide ? plus(row.stamp_duty) : '',
      row.external_ref, [row.scheme, row.nature].filter(Boolean).join(', ').slice(0, 200), row.line,
    ]);
  }
  return {
    headings: ['Account code', 'Transaction type', 'Security code', 'Trade date', 'Quantity', 'Price', 'Gross amount', 'Taxes', 'Other charges', 'External reference', 'Narration', 'Line'], lines,
    counts: { matched: lines.length, new: 0, unmatched, ignored, skipped: 0 }, ...dateRange(parsed.rows.map((r) => r.date)),
  };
}

const EVALUATORS = {
  price: evaluatePrices, derivative_price: evaluateDerivativePrices, master: evaluateMaster, corporate_action: evaluateCorporateActions, transaction: evaluateTransactions,
};

/**
 * Evaluate the parsed rows of a connector's file.
 * -> { headings, lines, items, counts: { total, matched, new, unmatched, ignored, skipped, error }, notes, sample, date_from, date_to }
 */
export async function evaluate(db, connector, parsed, context = {}) {
  const items = itemList();
  const problems = addParseProblems(items, parsed);
  const out = await EVALUATORS[connector.kind](db, connector, parsed, items, context);
  const counts = {
    total: parsed.total, matched: out.counts.matched, new: out.counts.new, unmatched: out.counts.unmatched, ignored: out.counts.ignored,
    skipped: out.counts.skipped + problems.skipped, error: problems.errorLines + (out.counts.error || 0),
  };
  const notes = [...(parsed.notes || []), ...(out.notes || [])];
  if (parsed.errors.length > MAX_ERROR_ITEMS) notes.push(`Only the first ${MAX_ERROR_ITEMS.toLocaleString('en-US')} of ${parsed.errors.length.toLocaleString('en-US')} problems are listed.`);
  return {
    headings: out.headings, lines: out.lines, items: items.list, counts, notes, changed: out.changed || 0,
    sample: out.lines.slice(0, 8).map((line) => Object.fromEntries(out.headings.map((h, i) => [h, String(line[i] ?? '')]))),
    date_from: out.date_from, date_to: out.date_to,
  };
}
