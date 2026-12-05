// The two unitized funds: who invests in them, and what happens to their units over the history.
//
// A fund's assets sit in one fund account, which the account simulation (activity.js) runs like any other
// portfolio, except that its capital arrives and leaves through unit transactions. The investors are accounts of
// their own that hold units only. Everything with rules goes through the funds module's routes as the demo users:
// drawdown receipts become subscriptions, operations (or the fund manager) computes each NAV and a different user
// (the checker, or the fund manager) publishes it, and units are allotted at the published NAV.
//
//   Special Situations Fund I   launched about 14 months before the as-of date; commitments called in four
//                               drawdowns; a NAV at the first close and at every month end; one redemption, one
//                               transfer between two investors of a family, one income distribution paid and one
//                               declared, one subscription still waiting for the next NAV
//   Income Opportunities Fund   launched a few weeks ago; two investors, two unit classes, one NAV

import { insert, withTx } from '../db.js';
import { addDays, addYears, isWeekend } from '../lib/dates.js';
import { generateDrawdownPayments, receiveDrawdownPayment } from '../modules/clients/drawdowns.js';
import { accrueFees } from '../modules/fees/service.js';
import { CITIES } from './names.js';
import { fakePhone, fakeTaxId } from './masters.js';
import { askAndApprove, inr, insertAll, pad } from './util.js';

const CRORE = 10000000;
// [who, commitment in crore, joins at the second close]. `who` is a family group index, an owner kind, or one of the new families.
const SSF_INVESTORS = {
  full: [['g1', 3], ['company', 5], ['trust', 4], ['g8', 2], ['newA', 6], ['newA-trust', 2.5], ['g10', 2.5, true], ['newB', 4, true]],
  tiny: [['g0', 3], ['newA', 5], ['newA-trust', 2]],
};
// [who, subscription in crore, unit class]
const IOF_INVESTORS = { full: [['newB', 2.5, 'A'], ['g2', 1.5, 'B']], tiny: [['newB', 2.5, 'A'], ['g1', 1.5, 'B']] };
const REDEEMER = 0; // index in SSF_INVESTORS
const PART_PAYER = 2; // pays 60% of the third drawdown on time and the rest a few days before the as-of date

const endOfMonth = (date) => {
  const d = new Date(`${date.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
};

/** Positions in the list of business days at which the funds' events happen. */
function timeline(S) {
  const { n, days, plan, profile } = S;
  const tiny = profile.name === 'tiny';
  const launch = tiny ? plan.at(0.08) : plan.at(0.39);
  const monthEnd = (d) => days[d].slice(0, 7) !== days[d + 1].slice(0, 7);
  // NAV dates: the first close, then every month end that is at least four business days old
  const firstNav = launch + 6;
  const navIdx = [firstNav];
  for (let d = firstNav + 1; d <= n - 5; d += 1) if (monthEnd(d)) navIdx.push(d);
  // every month end has the management fee accrued, published NAV or not, so no quarter is billed before it is accrued
  const accrualIdx = [];
  for (let d = launch; d <= n - 2; d += 1) if (monthEnd(d)) accrualIdx.push(d);
  const K = navIdx.length;
  const lastNav = navIdx[K - 1];
  const span = lastNav - launch;
  const calls = [launch, launch + Math.round(span * 0.33), launch + Math.round(span * 0.66), lastNav - (tiny ? 6 : 9)];
  const paidAt = K >= 4 ? K - 1 - Math.ceil(K * 0.35) : Math.max(0, K - 2);
  // (not at the last NAV: an exit load stays in the fund and only shows in the NAV after the one it was charged at)
  const redeemAt = K >= 4 ? K - 1 - Math.floor(K / 5) : Math.max(0, K - 2);
  return {
    launch, firstNav, navIdx, accrualIdx, lastNav, calls, secondClose: calls[1] - (tiny ? 4 : 12),
    distribution: { recordIdx: navIdx[paidAt], declareIdx: navIdx[paidAt] + 1, payIdx: navIdx[paidAt] + 3 },
    redemption: { requestIdx: navIdx[redeemAt] - 4, navIdx: navIdx[redeemAt] },
    transferIdx: navIdx[Math.max(0, redeemAt - 2)] + 6,
    launch2: lastNav - (tiny ? 7 : 11),
  };
}

/** Families, owners and accounts of the funds, the fund records themselves and the commitments. Runs after seedClients. */
export async function seedFundClients(S) {
  const { db, days, profile } = S;
  const rng = S.rng.child('funds');
  const { branches, banks, custodians, brokers, strategies, staffBy, pool } = S.org;
  const { groups, owners, accounts } = S.clients;
  const maker = S.users.ops.id;
  const checker = S.users.checker.id;
  const approved = { approval_status: 'approved', created_by: maker, updated_by: maker, approved_by: checker };
  const T = timeline(S);
  const rm = staffBy('relationship_manager')[1] ?? staffBy('relationship_manager')[0];

  // two families that only invest in the funds, and a group for the vehicles that own the fund accounts
  const newGroups = [];
  for (const [k, surname] of S.clients.spareSurnames.slice(0, 2).entries()) {
    const head = S.person(k ? 'f' : 'm', surname);
    const [city, state, postal] = CITIES[(groups.length + k) % CITIES.length];
    const row = await insert(db, 'family_group', {
      code: `FG${pad(groups.length + k + 1, 3)}`, name: `${surname} Family`, contact_name: head.name, relationship_manager_id: rm.id, branch_id: branches[k % branches.length].id,
      email: `${surname.toLowerCase()}.family@example.com`, phone: fakePhone(), address: `${rng.int(1, 240)}, ${rng.pick(['Palm Grove Road', 'Mill Street', 'Riverside Drive'])}`,
      city, state, postal_code: postal, contact_preference: 'email', ...approved,
    });
    newGroups.push({ ...row, head, surname });
  }
  const vehicles = await insert(db, 'family_group', {
    code: 'FG900', name: 'Northfield fund vehicles', contact_name: staffBy('fund_manager')[0].name, relationship_manager_id: null, branch_id: branches[0].id,
    email: 'funds@example.com', phone: fakePhone(), address: S.org.firm.address, city: 'Bengaluru', state: 'Karnataka', postal_code: '560025', contact_preference: 'email', ...approved,
  });
  const [gA, gB] = newGroups;
  const fundStrategies = strategies.filter((s) => s.kind === 'aif');
  let ownerSeq = owners.length;
  const ownerRow = (group, name, kind, person = null) => ({
    family_group_id: group.id, code: `OW${pad((ownerSeq += 1), 3)}`, name, kind, tax_id: fakeTaxId(rng, { individual: 'P', trust: 'T' }[kind]),
    date_of_birth: kind === 'individual' ? addDays(addYears(S.asOf, -rng.int(38, 66)), -rng.int(0, 364)) : addYears(S.histStart, -rng.int(2, 9)),
    email: person ? person.email : `accounts.ow${pad(ownerSeq, 3)}@example.com`, phone: fakePhone(), is_head_of_family: !!person, ...approved,
  });
  const added = await insertAll(db, 'owner', [
    ownerRow(gA, gA.head.name, 'individual', gA.head), ownerRow(gA, `${gA.surname} Family Trust`, 'trust'), ownerRow(gB, gB.head.name, 'individual', gB.head),
    ...fundStrategies.map((s) => ownerRow(vehicles, `${s.name} (fund vehicle)`, 'trust')),
  ]);
  const groupOf = new Map([[added[0].id, gA], [added[1].id, gA], [added[2].id, gB]]);
  const headOf = (gi) => owners.find((o) => o.spec.group === groups[gi % groups.length] && o.spec.head);
  const who = (key) => {
    if (key === 'newA') return added[0];
    if (key === 'newA-trust') return added[1];
    if (key === 'newB') return added[2];
    if (key === 'company' || key === 'trust') return owners.find((o) => o.kind === key) ?? headOf(key === 'company' ? 3 : 5);
    return headOf(Number(key.slice(1)));
  };

  // accounts: one fund account per fund, then the investors
  let seq = accounts.length;
  const accountRow = (owner, strategy, extra) => ({
    owner_id: owner.id, code: `NF${pad((seq += 1), 4)}`, name: `${owner.name} - ${strategy.code}`, strategy_id: strategy.id, pool_id: null, service_type: 'fund_investor', account_kind: 'separate',
    holding_mode: 'single', status: 'active', taxable: owner.kind !== 'trust', residency: 'resident', lot_method: 'fifo', risk_profile: 'aggressive',
    investor_class: owner.kind === 'individual' ? 'Ultra HNI' : 'Non-individual', kyc_status: 'verified', kyc_ref: `KYC-Z${pad(seq, 6)}`, email: owner.email, phone: owner.phone,
    address: { city: (owner.spec?.group ?? groupOf.get(owner.id) ?? vehicles).city, state: (owner.spec?.group ?? groupOf.get(owner.id) ?? vehicles).state }, ...approved, ...extra,
  });
  const defs = [
    { key: 'NSSF', launchIdx: T.launch, firstNavIdx: T.firstNav, weightScale: 0.84, investors: SSF_INVESTORS[profile.name] ?? SSF_INVESTORS.full, classes: null },
    { key: 'NIOF', launchIdx: T.launch2, firstNavIdx: T.lastNav, weightScale: 0.85, investors: IOF_INVESTORS[profile.name] ?? IOF_INVESTORS.full, classes: [['A', 'Class A (direct)', '1.00'], ['B', 'Class B (through a distributor)', '1.75']] },
  ];
  const rows = [];
  const funds = [];
  for (const def of defs) {
    const strategy = fundStrategies.find((s) => s.code === def.key);
    const vehicle = added[3 + fundStrategies.indexOf(strategy)];
    const launch = days[def.launchIdx];
    const fund = { ...def, strategy, launch, investors: [] };
    fund.accountRow = accountRow(vehicle, strategy, {
      code: `${def.key}-FA`, name: `${strategy.name} - fund assets`, service_type: 'fund_account', account_kind: 'pool', taxable: false, risk_profile: null, investor_class: null,
      inception_date: launch, performance_start_date: launch, pool_id: def.key === 'NSSF' ? pool.id : null,
    });
    seq -= 1; // the fund account has a code of its own
    rows.push(fund.accountRow);
    for (const [k, [key, crore, third]] of def.investors.entries()) {
      const owner = who(key);
      const late = def.key === 'NSSF' && third === true;
      const joinIdx = def.key === 'NSSF' ? (late ? T.secondClose : def.launchIdx) : def.launchIdx;
      const row = accountRow(owner, strategy, { inception_date: days[joinIdx], performance_start_date: days[joinIdx], pool_id: def.key === 'NSSF' ? pool.id : null });
      rows.push(row);
      fund.investors.push({ k, owner, row, amount: crore * CRORE, late, joinIdx, cls: def.key === 'NIOF' ? third : null });
    }
    funds.push(fund);
  }
  const inserted = await insertAll(db, 'account', rows);
  const idOf = new Map(inserted.map((r) => [r.code, r.id]));
  await insertAll(db, 'account_status_history', inserted.map((r) => ({ account_id: r.id, status: 'active', effective_date: r.inception_date, reason: r.service_type === 'fund_account' ? 'Fund launched' : 'Contribution agreement signed', created_by: maker })));
  const bankRows = await insertAll(db, 'account_bank', inserted.map((r, k) => ({ account_id: r.id, bank_id: banks[k % banks.length].id, account_no: `0000${pad(800000 + k * 53, 8)}`, kind: 'current', is_default: true })));

  for (const [f, fund] of funds.entries()) {
    const id = idOf.get(fund.accountRow.code);
    const custody = await insert(db, 'account_custody', { account_id: id, custodian_id: custodians[f % custodians.length].id, client_id: `00000000${pad(90000 + f * 17, 8)}`, is_default: true });
    await insert(db, 'account_broker', { account_id: id, broker_id: brokers[(f + 1) % brokers.length].id, client_code: `ZF${pad(f + 1, 5)}` });
    for (const inv of fund.investors) { inv.id = idOf.get(inv.row.code); inv.code = inv.row.code; inv.name = inv.row.name; }
    const drawn = fund.key === 'NSSF' ? fund.investors.filter((i) => !i.late).reduce((s, i) => s + i.amount * 0.25, 0) : fund.investors.reduce((s, i) => s + i.amount, 0);
    // the simulation's view of the fund account: no capital of its own, it starts buying after the first subscriptions
    fund.account = {
      i: 900 + f, id, code: fund.accountRow.code, name: fund.accountRow.name, strategy: fund.strategy, strategyCode: fund.strategy.code, flavour: fund.strategy.flavour, owner: { kind: 'trust' },
      incIdx: fund.launchIdx, feeFrom: addDays(days[fund.firstNavIdx], 1), state: 'active', joint: false, distributor: false, lotMethod: 'fifo', opening: drawn, fund: true, weightScale: fund.weightScale,
      buildFrom: fund.key === 'NSSF' ? fund.firstNavIdx : fund.launchIdx + 2,
      bankId: bankRows.find((b) => b.account_id === id).id, custodyId: custody.id, custodyClientId: custody.client_id, brokerId: brokers[(f + 1) % brokers.length].id,
      unlistedBuys: fund.key === 'NSSF' ? [{ idx: fund.firstNavIdx + 3, which: 0, share: 0.05 }, { idx: T.calls[1] + 5, which: 1, share: 0.05 }] : [],
    };
    accounts.push(fund.account);

    const ops = S.api.as(S.users.ops);
    const record = await ops.post('/funds', { name: fund.strategy.name, strategy_id: fund.strategy.id, fund_account_id: id, launch_date: fund.launch, nav_frequency: 'monthly', classes_enabled: !!fund.classes });
    fund.id = record.id;
    for (const [code, name, fee] of fund.classes ?? []) await ops.post('/fund-classes', { fund_id: fund.id, code, name, management_fee_pct: fee, expense_treatment: 'class_fee', active: true });
  }

  // commitments of the first fund (the second takes subscriptions without a commitment)
  const ssf = funds[0];
  await insertAll(db, 'commitment', ssf.investors.map((inv) => ({ account_id: inv.id, amount: String(inv.amount), date: days[inv.joinIdx], notes: inv.late ? 'Contribution agreement, second close' : 'Contribution agreement, first close', created_by: maker })));

  S.funds = { T, list: funds, ssf, iof: funds[1], calls: [], counts: { navs: 0, subscriptions: 0 } };
  S.clients.investors = funds.flatMap((fund) => fund.investors);
  S.clients.fundGroups = newGroups;
  S.log(`funds… ${funds.length} funds, ${S.clients.investors.length} investor accounts (2 new families), commitments of INR ${inr(ssf.investors.reduce((s, i) => s + i.amount, 0))}`);
}

// ---- what happens during the history (events for story.js) ----

const publisherOf = (S, k) => (k % 3 === 2 ? S.users.fm : S.users.checker);
const makerOf = (S, k) => (k % 4 === 1 ? S.users.fm : S.users.ops);

async function strikeNav(S, fund, idx, k) {
  const date = S.days[idx];
  // the fund manager may compute a NAV, but then cannot be the one who publishes it
  const maker = makerOf(S, k);
  const publisher = maker === S.users.fm ? S.users.checker : publisherOf(S, k);
  const draft = await S.api.as(maker).post(`/funds/${fund.id}/nav/compute`, { date });
  for (const nav of draft.navs) await S.api.as(publisher).post(`/funds/navs/${nav.id}/publish`, {});
  const res = await S.api.as(S.users.ops).post(`/funds/${fund.id}/allot-pending`, { date });
  if (res.skipped?.length) S.problems.push(`fund ${fund.key}: ${res.skipped.length} unit transaction(s) not allotted on ${date}: ${res.skipped[0].reason}`);
  S.funds.counts.navs += draft.navs.length;
  fund.lastNav = draft.navs[0].nav_per_unit;
  fund.lastNavIdx = idx;
}

const unitsHeld = async (S, fund, accountId = null) => Number((await S.db.query(`
  select coalesce(sum(case when kind in ('subscription','transfer_in','distribution_reinvest') then units else -units end), 0)::float8 as units
  from fund_unit_txn where fund_id = $1 and status = 'allotted' and ($2::bigint is null or investor_account_id = $2)`, [fund.id, accountId])).rows[0].units);

/** The share of a drawdown each investor pays on time, by drawdown and position in the list of investors. */
const PAY_SHARE = [() => 1, () => 1, (k) => (k === PART_PAYER ? 0.6 : 1), (k) => [1, 0.5, 0][k % 3]];

export function fundEvents(S) {
  const { days } = S;
  const { T, ssf, iof } = S.funds;
  const { ops } = S.users;
  const asOps = S.api.as(ops);
  const events = [];
  const at = (idx, label, run, extra = {}) => events.push({ idx, through: idx - 1, rank: 0, label, run, ...extra });

  // drawdown notices, and the days on which the money arrives and is subscribed
  const receipts = new Map();
  T.calls.forEach((callIdx, c) => {
    at(callIdx, `drawdown ${c + 1}`, async () => {
      const pct = ['25', '20', '15', '15'][c];
      const d = await insert(S.db, 'drawdown', { scope_kind: 'strategy', scope_id: ssf.strategy.id, date: days[callIdx], notice_date: addDays(days[callIdx], -15), pct, purpose: 'investment', created_by: ops.id });
      const res = await withTx((tx) => generateDrawdownPayments(tx, d.id, ops));
      S.funds.calls[c] = { id: d.id, payments: new Map(res.payments.map((p) => [p.account_id, p])) };
    });
    for (const inv of ssf.investors) {
      if (inv.joinIdx > callIdx) continue;
      const share = PAY_SHARE[c](inv.k);
      if (share <= 0) continue;
      const idx = callIdx + 2 + (inv.k % 4);
      if (!receipts.has(idx)) receipts.set(idx, []);
      receipts.get(idx).push({ c, inv, share });
    }
  });
  for (const [idx, list] of receipts) {
    at(idx, 'fund subscriptions', async () => {
      for (const { c, inv, share } of list) {
        const p = S.funds.calls[c].payments.get(inv.id);
        await withTx((tx) => receiveDrawdownPayment(tx, p.id, { amount: (Number(p.amount_due) * share).toFixed(2), paid_date: days[idx] }, ops));
        await asOps.post(`/funds/drawdown-payments/${p.id}/subscribe`, {});
        S.funds.counts.subscriptions += 1;
      }
    });
  }
  // the second fund takes its first money directly, into two unit classes
  iof.investors.forEach((inv, k) => at(T.launch2 + 1 + k, 'fund subscription', async () => {
    await asOps.post(`/funds/${iof.id}/subscribe`, { investor_account_id: inv.id, date: days[T.launch2 + 1 + k], amount: String(inv.amount), class: inv.cls, entry_load_pct: inv.cls === 'B' ? '0.5' : '0', narration: 'Initial subscription' });
    S.funds.counts.subscriptions += 1;
  }));

  // management fee accrued to each month end before anything is billed or a NAV is struck
  const accrue = async (idx, to) => {
    for (const fund of [ssf, iof]) {
      if (fund.firstNavIdx > idx) continue;
      // the fee template applies from the day after the first NAV (see seedFeeTemplates)
      const from = fund.feeAccrued ? addDays(fund.feeAccrued, 1) : fund.account.feeFrom;
      if (from > to) continue;
      await accrueFees(S.db, [fund.account.id], from, to, ops);
      fund.feeAccrued = to;
    }
  };
  for (const idx of T.accrualIdx) events.push({ idx, through: idx, rank: 1.5, accrueThrough: endOfMonth(days[idx]), label: 'fund fee accrual', run: () => accrue(idx, endOfMonth(days[idx])) });
  // the NAV of each date, after the day's trades, income and fees are in the books
  T.navIdx.forEach((idx, k) => events.push({
    idx, through: idx, rank: 3, label: `NAV ${days[idx]}`,
    run: async () => {
      await accrue(idx, days[idx]);
      await strikeNav(S, ssf, idx, k);
      if (idx >= iof.firstNavIdx) await strikeNav(S, iof, idx, k + 1);
    },
  }));

  // an income distribution: declared the day after a NAV, paid two days later
  at(T.distribution.declareIdx, 'fund distribution declared', async () => {
    const dist = await asOps.post(`/funds/${ssf.id}/distributions`, {
      record_date: days[T.distribution.recordIdx], payment_date: days[T.distribution.payIdx], kind: 'income', amount_per_unit: '0.25', tds_rate: '10', notes: 'Dividends and interest received since launch',
    });
    ssf.distributionId = dist.id;
    ssf.account.reserve = { amount: (await unitsHeld(S, ssf)) * 0.25, untilIdx: T.distribution.payIdx - 1, narration: 'Cash raised for the income distribution' };
  });
  // paying needs a second approver: operations asks, the checker approves
  at(T.distribution.payIdx, 'fund distribution paid', () => askAndApprove(S, ops, S.users.checker, `/funds/distributions/${ssf.distributionId}/pay`, { reason: 'Income distribution approved by the investment committee' }));

  // a gift of units inside one family, and a partial redemption with an exit load
  at(T.transferIdx, 'unit transfer', async () => {
    const from = ssf.investors.find((i) => i.owner.kind === 'individual' && ssf.investors.some((j) => j !== i && j.owner.family_group_id === i.owner.family_group_id));
    const to = from && ssf.investors.find((j) => j !== from && j.owner.family_group_id === from.owner.family_group_id);
    if (!to) return;
    const units = Math.floor((await unitsHeld(S, ssf, from.id)) * 0.15);
    if (units > 0) await asOps.post(`/funds/${ssf.id}/transfer`, { from_account_id: from.id, to_account_id: to.id, date: days[T.transferIdx], units: String(units), narration: 'Units settled on the family trust' });
  });
  at(T.redemption.requestIdx, 'redemption request', async () => {
    const inv = ssf.investors[REDEEMER];
    const units = Math.floor((await unitsHeld(S, ssf, inv.id)) * 0.2);
    if (units <= 0) return;
    await asOps.post(`/funds/${ssf.id}/redeem`, { investor_account_id: inv.id, date: days[T.redemption.requestIdx], units: String(units), exit_load_pct: '1', narration: 'Partial redemption requested by the investor' });
    ssf.account.reserve = { amount: units * Number(ssf.lastNav) * 1.05, untilIdx: T.redemption.navIdx, narration: 'Cash raised for a redemption' };
  });
  return events;
}

// ---- what is still in the queue on the as-of date ----

/** After the history: money received after the last NAV, a distribution not yet paid, a drawdown not yet due. */
export async function seedFundQueue(S) {
  const { days, n, asOf } = S;
  const { T, ssf, calls } = S.funds;
  const { ops } = S.users;
  const asOps = S.api.as(ops);

  // the rest of an old drawdown arrives: subscribed, and waiting for the next NAV
  const late = calls[2]?.payments.get(ssf.investors[Math.min(PART_PAYER, ssf.investors.length - 1)].id);
  if (late) {
    const row = (await S.db.query('select amount_due - amount_paid as balance from drawdown_payment where id = $1', [late.id])).rows[0];
    if (Number(row.balance) > 0) {
      await withTx((tx) => receiveDrawdownPayment(tx, late.id, { amount: Number(row.balance).toFixed(2), paid_date: days[n - 3] }, ops));
      await asOps.post(`/funds/drawdown-payments/${late.id}/subscribe`, {});
      S.funds.counts.subscriptions += 1;
    }
  }
  let pay = addDays(asOf, 6);
  while (isWeekend(pay) || S.holidays.has(pay)) pay = addDays(pay, 1);
  await asOps.post(`/funds/${ssf.id}/distributions`, { record_date: days[T.lastNav], payment_date: pay, kind: 'income', amount_per_unit: '0.2', tds_rate: '10', notes: 'Half-yearly income distribution; payment awaiting the bank mandate' });

  // a drawdown for expenses whose notice has gone out; nothing is due yet
  let due = addDays(asOf, 12);
  while (isWeekend(due) || S.holidays.has(due)) due = addDays(due, 1);
  const d = await insert(S.db, 'drawdown', { scope_kind: 'strategy', scope_id: ssf.strategy.id, date: due, notice_date: addDays(due, -15), pct: '10', purpose: 'fees', created_by: ops.id });
  await withTx((tx) => generateDrawdownPayments(tx, d.id, ops));

  const c = (await S.db.query(`
    select (select count(*)::int from fund_nav where status = 'published') as navs, (select count(*)::int from fund_unit_txn where status = 'allotted') as allotted,
           (select count(*)::int from fund_unit_txn where status = 'pending') as pending, (select count(*)::int from drawdown) as drawdowns, (select count(*)::int from fund_distribution) as distributions`)).rows[0];
  S.log(`funds… ${c.navs} NAVs published (${days[T.firstNav]} to ${days[T.lastNav]}), ${c.allotted} unit transactions allotted and ${c.pending} pending, ${c.drawdowns} drawdowns, ${c.distributions} distributions`);
}

/** At the very end, on the final books: a NAV for the as-of date computed by operations and waiting for its checker. */
export async function seedDraftNav(S) {
  await S.api.as(S.users.ops).post(`/funds/${S.funds.ssf.id}/nav/compute`, { date: S.asOf });
}
