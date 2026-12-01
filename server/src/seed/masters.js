// Firm structure, users, security master, prices and benchmarks.

import { hashPassword } from '../auth.js';
import { insert } from '../db.js';
import { addDays, addMonths, addYears, daysBetween } from '../lib/dates.js';
import {
  BANKS, BENCHMARKS, BONDS, BRANCHES, BROKERS, COUNTERPARTIES, CUSTODIANS, DEPOSITS, DIMENSIONS, DISTRIBUTORS, EQUITIES, EXCHANGES, FIRM,
  FIRST_NAMES_F, FIRST_NAMES_M, FUND_HOUSES, FUNDS, HOLIDAYS, LAST_NAMES, PENDING_SECURITIES, RATING_AGENCY, RATING_GRADES, SECTOR_GROUPS,
  SPECIAL_EQUITIES, STAFF, STRATEGIES, TBILLS,
} from './names.js';
import { bulkInsert, insertAll, pad } from './util.js';

/** Which equity plays which part in the story. All are among the first eight, so the tiny profile has them too. */
export const ROLES = {
  bonus: 'TARANG', split: 'KAVERI', mergerFrom: 'DHRUVA', mergerInto: 'VINDHYA', demerger: 'TRIKUTA', optionUnderlying: 'MERIDIAN',
  dividends: ['MERIDIAN', 'AROGYAM', 'RATHIN', 'GIRNAR', 'TARANGA', 'NILGIRI', 'QUILLON'],
  staleFull: ['MALNAD', 'VAJRA'], staleTiny: ['AROGYAM', 'RATHIN'],
};

/**
 * The demo sign-ins: [login, roles]. `compliance2` exists because a regulatory filing is reviewed by a second
 * compliance user. The e-mail address of each is <login>@example.com.
 */
export const DEMO_USERS = [
  ['admin', ['admin']], ['ops', ['operations']], ['checker', ['checker']], ['fm', ['fund_manager', 'dealer']], ['rm', ['relationship_manager']],
  ['compliance', ['compliance']], ['compliance2', ['compliance']], ['viewer', ['viewer']],
];

/** Holiday dates between two dates from the month-day list, weekends left out. */
export function holidayDates(from, to, skip = new Set()) {
  const out = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y += 1) {
    for (const [md, description] of HOLIDAYS) {
      const date = `${y}-${md}`;
      const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
      if (date >= from && date <= to && dow !== 0 && dow !== 6 && !skip.has(date)) out.push({ date, description });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** Unique invented people: a first name and a last name combined at random. */
export function personFactory(rng) {
  const used = new Set();
  return (gender = rng.chance(0.5) ? 'm' : 'f', lastName = null) => {
    for (;;) {
      const first = rng.pick(gender === 'm' ? FIRST_NAMES_M : FIRST_NAMES_F);
      const last = lastName ?? rng.pick(LAST_NAMES);
      const name = `${first} ${last}`;
      if (used.has(name)) { if (lastName && used.size > 500) throw new Error('names exhausted'); continue; }
      used.add(name);
      return { name, first, last, gender, email: `${first}.${last}`.toLowerCase() + '@example.com' };
    }
  };
}

let phoneSeq = 0;
/** Phone numbers in a range that cannot be dialled (subscriber numbers never start with 0). */
export const fakePhone = () => `+91 00000 ${pad(50000 + (phoneSeq += 1), 5)}`;
export const resetPhones = () => { phoneSeq = 0; };
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
/** PAN-shaped tax id that cannot be real: the first three letters are always ZZZ. kind: P person, H HUF, C company, T trust, F firm. */
export const fakeTaxId = (rng, kind = 'P') => `ZZZ${kind}${rng.pick([...LETTERS])}${pad(rng.int(0, 9999), 4)}${rng.pick([...LETTERS])}`;

export async function seedOrg(S) {
  const { db, rng: root } = S;
  const rng = root.child('org');
  resetPhones();
  S.person = personFactory(root.child('people'));

  const firm = await insert(db, 'firm', { ...FIRM, base_currency: 'INR', processing_date: null });
  const branches = await insertAll(db, 'branch', BRANCHES.map((b) => ({ ...b, firm_id: firm.id, address: `${b.name}, ${b.city}` })));
  const staffRows = STAFF.map((s) => {
    const p = S.person();
    return { code: s.code, name: p.name, role: s.role, branch_id: branches[s.branch].id, email: p.email, phone: fakePhone(), start_date: addYears(S.histStart, -rng.int(1, 6)) };
  });
  const staff = await insertAll(db, 'staff', staffRows);
  const staffBy = (role) => staff.filter((s) => s.role === role);

  // Sign-ins. One password for all of them (SEED_PASSWORD); the summary prints it.
  const password_hash = await hashPassword(S.password);
  const staffUser = { ops: 'operations', fm: 'fund_manager', rm: 'relationship_manager', compliance: 'compliance' };
  const unnamed = { admin: 'Demo Administrator' };
  for (const [login] of DEMO_USERS) if (!staffUser[login] && !unnamed[login]) unnamed[login] = S.person().name;
  S.users = {};
  for (const [login, roles] of DEMO_USERS) {
    const member = staffUser[login] ? staffBy(staffUser[login])[0] : null;
    const name = member?.name ?? unnamed[login];
    const row = await insert(db, 'app_user', { login, name, roles, staff_id: member?.id ?? null, email: `${login}@example.com`, password_hash });
    S.users[login] = { id: row.id, login, name, email: row.email, roles, staff_id: member?.id ?? null };
  }
  const by = S.users.admin.id;

  const distributors = await insertAll(db, 'distributor', DISTRIBUTORS.map((d, i) => {
    const contact = S.person();
    return {
      ...d, registration_code: `ARN-Z${pad(i + 1, 5)}`, tax_id: fakeTaxId(rng, 'F'), contact_person: contact.name, email: `desk${i + 1}@example.com`, phone: fakePhone(),
      address: `${rng.int(1, 90)} Market Road`, created_by: S.users.ops.id, updated_by: S.users.ops.id,
      approved_by: d.approval_status === 'approved' ? S.users.checker.id : null,
    };
  }));

  const benchmarks = await insertAll(db, 'benchmark', BENCHMARKS.map(({ code, name, kind }) => ({ code, name, kind })));
  const benchmarkId = Object.fromEntries(benchmarks.map((b) => [b.code, b.id]));
  for (const b of BENCHMARKS.filter((x) => x.components)) {
    await insertAll(db, 'benchmark_component', b.components.map(([code, weight]) => ({ benchmark_id: benchmarkId[b.code], component_id: benchmarkId[code], weight, valid_from: '1900-01-01' })));
  }

  const fms = staffBy('fund_manager');
  const strategies = await insertAll(db, 'strategy', STRATEGIES.map((s) => ({
    code: s.code, name: s.name, kind: s.kind, approach: s.approach, fund_manager_id: fms[s.fm].id, benchmark_id: benchmarkId[s.benchmark],
    start_date: addMonths(S.histStart, -6), min_investment: s.min_investment, min_additional: '500000', min_redemption: '500000',
  })));
  strategies.forEach((s, i) => { s.flavour = STRATEGIES[i].flavour; });
  const aif = strategies.find((s) => s.kind === 'aif');
  const pool = await insert(db, 'pool', { code: 'NSSF1', name: 'Special Situations Fund I pool', strategy_id: aif.id });

  const exchanges = await insertAll(db, 'exchange', EXCHANGES);
  const brokers = await insertAll(db, 'broker', BROKERS.map((b, i) => ({ ...b, tax_id: fakeTaxId(rng, 'C'), registration_no: `INZ0000000${pad(i + 1, 2)}` })));
  await insertAll(db, 'broker_exchange', brokers.flatMap((b, i) => exchanges.filter((_, j) => j === 0 || i % 2 === 0).map((e) => ({
    broker_id: b.id, exchange_id: e.id, registration_no: `${e.code}-TM-Z${pad(i + 1, 4)}`, clearing_id: `CM-Z${pad(i + 1, 4)}`,
  }))));
  const custodians = await insertAll(db, 'custodian', CUSTODIANS.map((c, i) => ({ ...c, participant_id: `IN0000${pad(i + 1, 2)}`, contact_person: S.person().name, email: `custody${i + 1}@example.com`, phone: fakePhone() })));
  const banks = await insertAll(db, 'bank', BANKS);
  const counterparties = await insertAll(db, 'counterparty', COUNTERPARTIES);
  await insertAll(db, 'holiday', S.holidayRows.map((h) => ({ exchange_id: null, date: h.date, description: h.description })));

  S.org = { firm, branches, staff, staffBy, distributors, benchmarks, benchmarkId, strategies, pool, exchanges, brokers, custodians, banks, counterparties };
  S.log(`org… ${staff.length} staff, ${Object.keys(S.users).length} users, ${strategies.length} strategies, ${brokers.length} brokers, ${S.holidayRows.length} holidays`);
  return by;
}

// ---- the plan: when things happen, as positions in the list of business days ----

export function buildPlan(S) {
  const { n, profile } = S;
  const last = n - 1;
  const at = (f) => Math.max(1, Math.min(last - 1, Math.round(f * last)));
  const tiny = profile.name === 'tiny';
  S.plan = {
    at,
    bonusIdx: at(0.42), splitIdx: at(0.55), mergerIdx: at(0.66), demergerIdx: at(0.76), ipoListIdx: at(0.58), fundDividendIdx: at(0.5), maturedIdx: at(0.7),
    dividendIdx: (tiny ? [0.25, 0.62, 0.88] : [0.2, 0.33, 0.47, 0.6, 0.72, 0.84, 0.93]).map(at),
    futureOpenIdx: last - (tiny ? 12 : 30), futureCloseIdx: last - (tiny ? 4 : 8), futureFirstIdx: Math.max(0, last - (tiny ? 20 : 45)),
    optionIdx: last - (tiny ? 5 : 10),
    tbillMaturityIdx: last - Math.min(6, profile.processingDays - 2),
    negativeCashIdx: last - 2,
    staleCut: addDays(S.asOf, -8),
    processingFromIdx: n - profile.processingDays,
  };
}

// ---- securities ----

const isin = (prefix, i) => `${prefix}Z${pad(i % 100, 2)}Z${pad(Math.floor(i / 100) + 1, 2)}${pad(i, 3)}`;

export async function seedSecurities(S) {
  const { db, rng: root, profile, plan, n, days, asOf } = S;
  const rng = root.child('securities');
  const subtypes = Object.fromEntries((await db.query('select st.code, st.id, st.security_type_id from security_subtype st')).rows.map((r) => [r.code, r]));
  const { exchanges } = S.org;
  const maker = S.users.ops.id;
  const checker = S.users.checker.id;
  let seq = 0;
  const base = (code, name, subtype, extra = {}) => {
    seq += 1;
    const fund = subtype.startsWith('MF_');
    return {
      code, name, isin: isin(fund ? 'INF' : 'INE', seq), security_type_id: subtypes[subtype].security_type_id, security_subtype_id: subtypes[subtype].id,
      issuer_id: null, registrar_id: null, exchange_id: null, face_value: null, lot_size: '1', sector: null, market_cap_bucket: null, active: true,
      coupon_rate: null, coupon_frequency: null, day_count: null, issue_date: null, maturity_date: null, redemption_value: null,
      underlying_code: null, derivative_kind: null, expiry_date: null, strike: null, multiplier: null, fund_plan: null, fund_option: null,
      approval_status: 'approved', created_by: maker, updated_by: maker, approved_by: checker, ...extra,
    };
  };
  const defs = [];
  const add = (model, row) => { defs.push({ model: { code: row.code, name: row.name, mult: 1, startIdx: 0, endIdx: n - 1, ...model }, row }); };

  // issuers and registrars
  const issuerDefs = new Map();
  for (const h of FUND_HOUSES) issuerDefs.set(h.code, { code: h.code, name: h.name, kind: 'fund_house' });
  for (const b of BONDS.slice(0, profile.bonds)) issuerDefs.set(b[3], { code: b[3], name: b[4], kind: b[5] });
  for (const d of DEPOSITS.slice(0, profile.deposits)) if (!issuerDefs.has(d[3])) issuerDefs.set(d[3], { code: d[3], name: EQUITIES.find((e) => e[0] === d[3])[1], kind: d[2] === 'FD_BANK' ? 'bank' : 'company' });
  if (!issuerDefs.has('GOVT')) issuerDefs.set('GOVT', { code: 'GOVT', name: 'Central Government', kind: 'government' });
  const issuers = await insertAll(db, 'issuer', [...issuerDefs.values()]);
  const issuerId = Object.fromEntries(issuers.map((i) => [i.code, i.id]));
  const registrars = await insertAll(db, 'registrar', [{ code: 'RTA01', name: 'Cedarline Registry Services' }, { code: 'RTA02', name: 'Ivory Gate Share Transfer Agents' }]);

  // equities
  const equities = EQUITIES.slice(0, profile.equities);
  const eq = (def, kind, extra = {}) => {
    const [code, name, sector, cap] = def;
    add({ kind, sector, cap, ...extra.model }, base(code, name, extra.subtype ?? 'EQ_LISTED', {
      sector, market_cap_bucket: cap, face_value: '10', exchange_id: extra.unlisted ? null : exchanges[seq % 5 === 0 ? 1 : 0].id, registrar_id: registrars[seq % 2].id, ...extra.row,
    }));
  };
  equities.forEach((e) => eq(e, 'equity'));
  eq(SPECIAL_EQUITIES.ipo, 'equity', { model: { startIdx: plan.ipoListIdx, ipo: true } });
  eq(SPECIAL_EQUITIES.demerged, 'equity', { model: { startIdx: plan.demergerIdx, demerged: true } });
  eq(SPECIAL_EQUITIES.unlisted, 'unlisted', { subtype: 'EQ_UNLISTED', unlisted: true, model: { unpriced: true } });
  eq(SPECIAL_EQUITIES.etf, 'etf', { subtype: 'EQ_ETF' });
  add({ kind: 'gold' }, base(SPECIAL_EQUITIES.gold[0], SPECIAL_EQUITIES.gold[1], 'GOLD_ETF', { face_value: '1', exchange_id: exchanges[0].id }));
  for (const p of PENDING_SECURITIES.slice(0, profile.pendingSecurities)) {
    add({ kind: 'pending', pending: true }, base(p[0], p[1], 'EQ_LISTED', { sector: p[2], market_cap_bucket: p[3], face_value: '10', exchange_id: exchanges[0].id, approval_status: 'pending', approved_by: null }));
  }

  // funds
  for (const f of FUNDS.slice(0, profile.funds)) {
    const [code, name, subtype, option, house, drift, vol, beta, start] = f;
    add({ kind: 'fund', drift, vol, beta, start, option, equityFund: subtype === 'MF_EQ_OPEN', liquid: subtype === 'MF_LIQUID', debtFund: subtype === 'MF_DEBT_OPEN' },
      base(code, name, subtype, { issuer_id: issuerId[FUND_HOUSES[house].code], face_value: '10', fund_plan: 'Direct', fund_option: option, registrar_id: registrars[0].id }));
  }

  // bonds
  const maturedDate = days[plan.maturedIdx];
  for (const b of BONDS.slice(0, profile.bonds)) {
    const [code, name, subtype, issuerCode, , , coupon, role, rating] = b;
    const maturity = role === 'matured' ? maturedDate : role === 'maturing' ? addDays(asOf, 18) : addDays(addYears(asOf, role), rng.int(20, 300));
    add({ kind: 'bond', face: 1000, coupon, freq: 2, maturity, role, rating, tds: subtype === 'BOND_CORP' ? 0.1 : 0, endIdx: role === 'matured' ? plan.maturedIdx : n - 1 },
      base(code, name, subtype, {
        issuer_id: issuerId[issuerCode], face_value: '1000', coupon_rate: String(coupon), coupon_frequency: 2, day_count: 'ACT/365',
        issue_date: addYears(maturity, role === 'matured' || role === 'maturing' ? -5 : -10), maturity_date: maturity, redemption_value: '1000', exchange_id: exchanges[0].id,
      }));
  }
  // deposits (carried at cost, interest paid at maturity)
  DEPOSITS.slice(0, profile.deposits).forEach(([code, name, subtype, issuerCode, rate], i) => {
    const maturity = addDays(asOf, 120 + i * 150);
    add({ kind: 'deposit', coupon: rate, maturity, unpriced: true }, base(code, name, subtype, {
      issuer_id: issuerId[issuerCode], coupon_rate: String(rate), coupon_frequency: 0, day_count: 'ACT/365', issue_date: addYears(maturity, -3), maturity_date: maturity,
    }));
  });
  // treasury bills: one matures inside the daily-processing window, so the run redeems it
  const tb1 = days[plan.tbillMaturityIdx];
  const tbills = [[...TBILLS[0], tb1, addDays(tb1, -91)], [...TBILLS[1], addDays(asOf, 150), addDays(asOf, 150 - 364)]];
  for (const [code, name, maturity, issue] of tbills) {
    const startIdx = days.findIndex((d) => d >= issue);
    add({ kind: 'tbill', face: 100, maturity, startIdx: Math.max(0, startIdx), endIdx: maturity <= asOf ? S.dayIndex.get(maturity) : n - 1, matures: maturity <= asOf },
      base(code, `${name} (${maturity})`, 'MMD_TBILL', { issuer_id: issuerId.GOVT, face_value: '100', issue_date: issue, maturity_date: maturity, redemption_value: '100' }));
  }
  // derivatives
  const expiry = addDays(asOf, 24);
  const monthName = new Date(`${expiry}T00:00:00Z`).toLocaleString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  add({ kind: 'future', mult: 2500, startIdx: plan.futureFirstIdx }, base('NLC50FUT', `NLC50 Index Future ${monthName}`, 'FUT_INDEX', {
    underlying_code: SPECIAL_EQUITIES.etf[0], derivative_kind: 'future', expiry_date: expiry, multiplier: '2500', lot_size: '1', exchange_id: exchanges[0].id,
  }));
  add({ kind: 'option', mult: 500, startIdx: Math.max(0, plan.optionIdx - 3) }, base('MERIDIANCE', `Meridian Bank ${monthName} Call`, 'OPT_STOCK', {
    underlying_code: ROLES.optionUnderlying, derivative_kind: 'call', expiry_date: expiry, strike: '100', multiplier: '500', lot_size: '1', exchange_id: exchanges[0].id,
  }));

  // a second unlisted holding, valued by the manager (added last so the identifiers above do not move)
  eq(SPECIAL_EQUITIES.unlistedMarked, 'unlisted', { subtype: 'EQ_UNLISTED', unlisted: true, model: { marked: true } });

  generatePrices(S, defs.map((d) => d.model), rng);
  // the option's strike and name depend on the generated price of its underlying
  const option = defs.find((d) => d.model.kind === 'option');
  option.row.strike = String(option.model.strike);
  option.row.name = `Meridian Bank ${monthName} ${option.model.strike} Call`;
  option.model.name = option.row.name;

  // insert: underlyings first
  const columns = Object.keys(defs[0].row).filter((c) => c !== 'underlying_code').concat('underlying_id');
  const byCode = new Map();
  for (const pass of [defs.filter((d) => !d.row.underlying_code), defs.filter((d) => d.row.underlying_code)]) {
    const rows = pass.map((d) => ({ ...d.row, underlying_id: d.row.underlying_code ? byCode.get(d.row.underlying_code).id : null }));
    const inserted = await bulkInsert(db, 'security', columns, rows);
    pass.forEach((d, i) => { d.model.id = inserted[i].id; d.model.isin = d.row.isin; byCode.set(d.model.code, d.model); });
  }
  await db.query("update security set approved_at = now() where approval_status = 'approved'");
  const all = defs.map((d) => d.model);
  S.sec = { all, byCode, byId: new Map(all.map((s) => [s.id, s])), of: (kind) => all.filter((s) => s.kind === kind) };

  // dimensions, ratings, schedules
  for (const dim of DIMENSIONS) {
    const d = await insert(db, 'dimension', { code: dim.code, name: dim.name });
    const values = await insertAll(db, 'dimension_value', dim.values.map(([code, name]) => ({ dimension_id: d.id, code, name })));
    const valueId = Object.fromEntries(values.map((v) => [v.code, v.id]));
    const rows = [];
    for (const s of all) {
      let code = null;
      if (dim.code === 'MCAP' && s.cap) code = s.cap.toUpperCase();
      if (dim.code === 'SECGRP' && s.sector) code = SECTOR_GROUPS[s.sector];
      if (dim.code === 'LISTING' && ['equity', 'etf', 'gold', 'unlisted', 'pending', 'bond'].includes(s.kind)) code = s.kind === 'unlisted' ? 'UNLISTED' : 'LISTED';
      if (code) rows.push({ security_id: s.id, dimension_id: d.id, dimension_value_id: valueId[code], valid_from: '1900-01-01' });
    }
    await insertAll(db, 'security_dimension_value', rows);
  }
  const agency = await insert(db, 'rating_agency', RATING_AGENCY);
  const grades = await insertAll(db, 'rating_grade', RATING_GRADES.map((grade, i) => ({ rating_agency_id: agency.id, grade, rank: i + 1 })));
  const gradeId = Object.fromEntries(grades.map((g) => [g.grade, g.id]));
  const ratingRows = [];
  for (const s of S.sec.of('bond')) {
    // one bond was upgraded during the period, so it has a rating history
    if (s.rating === 'AA+' && s.role !== 'matured') ratingRows.push({ security_id: s.id, rating_grade_id: gradeId.AA, valid_from: addYears(S.histStart, -2) });
    ratingRows.push({ security_id: s.id, rating_grade_id: gradeId[s.rating], valid_from: s.rating === 'AA+' && s.role !== 'matured' ? days[plan.at(0.35)] : addYears(S.histStart, -1) });
  }
  await insertAll(db, 'security_rating', ratingRows);
  const schedule = [];
  for (const s of S.sec.of('bond')) {
    for (const c of couponDates(s, addMonths(S.histStart, -1), addYears(asOf, 2))) schedule.push({ security_id: s.id, date: c, kind: 'coupon', amount: (s.face * s.coupon / 100 / s.freq).toFixed(2), rate: String(s.coupon) });
    if (s.maturity <= addYears(asOf, 2)) schedule.push({ security_id: s.id, date: s.maturity, kind: 'principal', amount: s.face.toFixed(2), rate: null });
  }
  await insertAll(db, 'debt_schedule', schedule);

  S.log(`securities… ${all.length} (${S.sec.of('equity').length} listed equities, ${S.sec.of('fund').length} funds, ${S.sec.of('bond').length} bonds, ${S.sec.of('deposit').length} deposits, ${all.filter((s) => s.pending).length} pending approval)`);
}

/** Coupon dates of a bond between two dates, worked back from maturity. */
export function couponDates(sec, from, to) {
  const out = [];
  const step = 12 / sec.freq;
  for (let k = 0; k < 200; k += 1) {
    const d = addMonths(sec.maturity, -k * step);
    if (d < from) break;
    if (d <= to) out.push(d);
  }
  return out.reverse();
}

/** Last coupon date strictly before `date` (or the issue-side date half a year back). */
export function lastCouponBefore(sec, date) {
  const step = 12 / sec.freq;
  for (let k = 0; k < 400; k += 1) {
    const d = addMonths(sec.maturity, -k * step);
    if (d < date) return d;
  }
  return date;
}

// ---- prices ----

function generatePrices(S, models, rng) {
  const { n, days, plan, asOf } = S;
  const mrng = rng.child('market');
  const MU = 0.11;
  const SIGMA = 0.13;
  const market = new Float64Array(n);
  for (let d = 1; d < n; d += 1) market[d] = (MU - SIGMA * SIGMA / 2) / 252 + SIGMA / Math.sqrt(252) * mrng.normal();
  S.market = market;
  // `drag` is how much of the security's own variance is taken off its growth: 0.5 makes `drift` the expected return of
  // the single security; equities use less, so that a diversified portfolio of them keeps pace with the market.
  const walk = (r, { start, drift, vol, beta, drag = 0.5 }) => {
    const p = new Float64Array(n);
    p[0] = start;
    for (let d = 1; d < n; d += 1) p[d] = p[d - 1] * Math.exp(beta * (market[d] - MU / 252) + (drift - vol * vol * drag) / 252 + vol / Math.sqrt(252) * r.normal());
    return p;
  };
  const byCode = new Map(models.map((m) => [m.code, m]));
  const blank = () => new Float64Array(n).fill(NaN);
  const window = (m, p) => { for (let d = 0; d < n; d += 1) if (d < m.startIdx || d > m.endIdx) p[d] = NaN; return p; };

  // benchmark index levels
  S.benchmarkLevels = {};
  for (const b of BENCHMARKS.filter((x) => x.kind === 'index')) {
    S.benchmarkLevels[b.code] = walk(rng.child(`bm:${b.code}`), { start: b.start, drift: b.drift, vol: b.code === 'NLC50' ? 0.0001 : b.vol * 0.15, beta: b.beta });
  }

  for (const m of models) {
    const r = rng.child(`px:${m.code}`);
    if (m.kind === 'equity' || m.kind === 'pending') {
      const capVol = { Large: [0.16, 0.24], Mid: [0.22, 0.32], Small: [0.28, 0.4] }[m.cap] ?? [0.2, 0.3];
      const premium = { Mid: 0.025, Small: 0.04 }[m.cap] ?? 0;
      m.raw = walk(r, { start: Math.exp(r.range(Math.log(90), Math.log(2800))), drift: MU + premium + r.range(-0.06, 0.1), vol: r.range(...capVol), beta: r.range(0.7, 1.35), drag: 0.2 });
    } else if (m.kind === 'etf') {
      m.raw = S.benchmarkLevels.NLC50.map((v) => v / 100);
    } else if (m.kind === 'gold') {
      m.raw = walk(r, { start: 61.5, drift: 0.09, vol: 0.12, beta: 0 });
    } else if (m.kind === 'fund') {
      m.raw = walk(r, { start: m.start, drift: m.drift, vol: m.vol, beta: m.beta });
      m.decimals = 4;
    }
  }
  const dividendCodes = new Set(ROLES.dividends);
  for (const m of models) {
    if (!m.raw) continue;
    const p = Float64Array.from(m.raw);
    if (m.code === ROLES.bonus) for (let d = plan.bonusIdx; d < n; d += 1) p[d] /= 2;
    if (m.code === ROLES.split) for (let d = plan.splitIdx; d < n; d += 1) p[d] /= 5;
    if (m.code === ROLES.demerger) for (let d = plan.demergerIdx; d < n; d += 1) p[d] *= 0.75;
    if (m.code === ROLES.mergerFrom) m.endIdx = plan.mergerIdx - 1;
    if (m.demerged) {
      const parent = byCode.get(ROLES.demerger).raw;
      const scale = parent[plan.demergerIdx - 1] * 0.25 / m.raw[plan.demergerIdx];
      for (let d = 0; d < n; d += 1) p[d] = m.raw[d] * scale;
    }
    if (m.ipo) m.issuePrice = Math.round(p[plan.ipoListIdx] / 1.16);
    m.pays = dividendCodes.has(m.code);
    m.prices = m.kind === 'pending' ? blank() : window(m, p);
  }
  for (const m of models) delete m.raw;
  // bonds: clean price near par, pulled to par towards maturity
  for (const m of models.filter((x) => x.kind === 'bond')) {
    const r = rng.child(`px:${m.code}`);
    const p = blank();
    let x = r.range(-0.01, 0.012);
    for (let d = 0; d < n; d += 1) {
      x = 0.985 * x + 0.0011 * r.normal();
      const left = daysBetween(days[d], m.maturity);
      if (d >= m.startIdx && d <= m.endIdx && left > 0) p[d] = m.face * (1 + x * Math.min(1, left / 240));
    }
    m.prices = p;
    m.couponIdx = new Map();
    for (const c of couponDates(m, days[0], asOf)) {
      if (c === m.maturity) continue; // the last coupon is paid with the redemption
      const idx = days.findIndex((dd) => dd >= c);
      if (idx > 0 && days[idx - 1] < c) m.couponIdx.set(idx, c);
      else if (idx === 0 && c === days[0]) m.couponIdx.set(0, c);
    }
  }
  for (const m of models.filter((x) => x.kind === 'tbill')) {
    const p = blank();
    for (let d = m.startIdx; d <= m.endIdx; d += 1) {
      const left = daysBetween(days[d], m.maturity);
      if (left > 0) p[d] = 100 * (1 - 0.068 * left / 365);
    }
    if (m.matures) m.endIdx -= 1; // no trading on the maturity day
    m.prices = p;
    m.decimals = 4;
  }
  for (const m of models.filter((x) => x.kind === 'deposit' || x.kind === 'unlisted')) m.prices = blank();
  // the manager's own valuation of an unlisted holding: flat, revised about once a quarter
  for (const m of models.filter((x) => x.marked)) {
    const r = rng.child(`px:${m.code}`);
    let mark = 180;
    for (let d = 0; d < n; d += 1) {
      if (d > 0 && d % 63 === 0) mark = Math.round(mark * (1 + r.range(-0.02, 0.09)));
      m.prices[d] = mark;
    }
    m.manual = true;
  }
  const etf = models.find((x) => x.kind === 'etf');
  const fut = models.find((x) => x.kind === 'future');
  fut.prices = blank();
  for (let d = fut.startIdx; d < n; d += 1) fut.prices[d] = etf.prices[d] * (1 + 0.00025 * (n - 1 - d + 17));
  const opt = models.find((x) => x.kind === 'option');
  const under = byCode.get(ROLES.optionUnderlying);
  const spot0 = under.prices[plan.optionIdx];
  const stepSize = spot0 > 1000 ? 50 : spot0 > 250 ? 10 : 5;
  opt.strike = Math.max(stepSize, Math.round(spot0 * 1.03 / stepSize) * stepSize);
  opt.prices = blank();
  for (let d = opt.startIdx; d < n; d += 1) {
    const spot = under.prices[d];
    const time = Math.sqrt((n - 1 - d + 17) / 21);
    opt.prices[d] = Math.max(0.05, Math.max(0, spot - opt.strike) + spot * 0.022 * time * Math.exp(-Math.abs(spot - opt.strike) / (spot * 0.06)));
  }
  // securities whose prices stop in the database (the simulation still knows them)
  const stale = new Set(S.profile.name === 'tiny' ? ROLES.staleTiny : ROLES.staleFull);
  for (const m of models) {
    m.dbEndDate = stale.has(m.code) ? plan.staleCut : null;
    m.stale = stale.has(m.code);
  }
}

export async function seedPrices(S) {
  const { db, days, n } = S;
  const ids = [];
  const dates = [];
  const closes = [];
  for (const m of S.sec.all) {
    if (!m.prices) continue;
    for (let d = 0; d < n; d += 1) {
      const v = m.prices[d];
      if (Number.isNaN(v) || (m.dbEndDate && days[d] > m.dbEndDate)) continue;
      const rounded = Number(v.toFixed(m.decimals ?? 2));
      m.prices[d] = rounded; // the simulation trades at exactly the stored close
      ids.push(m.id);
      dates.push(days[d]);
      closes.push(rounded.toFixed(m.decimals ?? 2));
    }
  }
  const CHUNK = 20000;
  for (let i = 0; i < ids.length; i += CHUNK) {
    await db.query(
      `insert into price (security_id, date, source, close, created_by, updated_by)
       select s, d, 'feed', c, $4, $4 from unnest($1::bigint[], $2::date[], $3::numeric[]) as t(s, d, c)`,
      [ids.slice(i, i + CHUNK), dates.slice(i, i + CHUNK), closes.slice(i, i + CHUNK), S.users.ops.id],
    );
  }
  const manual = S.sec.all.filter((m) => m.manual).map((m) => m.id);
  if (manual.length) await db.query("update price set source = 'manual' where security_id = any($1)", [manual]);
  // settlement prices for the derivatives
  await db.query("update price p set settle = p.close from security s join security_type t on t.id = s.security_type_id where s.id = p.security_id and t.family in ('future','option')");

  const bIds = [];
  const bDates = [];
  const bValues = [];
  for (const [code, levels] of Object.entries(S.benchmarkLevels)) {
    // a level before the first day, so that returns since inception have a starting value
    bIds.push(S.org.benchmarkId[code]); bDates.push(addDays(days[0], -3)); bValues.push(levels[0].toFixed(2));
    for (let d = 0; d < n; d += 1) { bIds.push(S.org.benchmarkId[code]); bDates.push(days[d]); bValues.push(levels[d].toFixed(2)); }
  }
  await db.query(
    `insert into benchmark_value (benchmark_id, date, value, created_by, updated_by)
     select b, d, v, $4, $4 from unnest($1::bigint[], $2::date[], $3::numeric[]) as t(b, d, v)`,
    [bIds, bDates, bValues, S.users.ops.id],
  );
  S.log(`prices… ${ids.length.toLocaleString('en-US')} closes, ${bIds.length.toLocaleString('en-US')} benchmark values`);
}
