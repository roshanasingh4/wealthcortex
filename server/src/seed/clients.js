// Family groups, owners, accounts and everything attached to them.

import { insert, withTx } from '../db.js';
import { addDays, addYears } from '../lib/dates.js';
import { generateDrawdownPayments, receiveDrawdownPayment } from '../modules/clients/drawdowns.js';
import { CITIES, COMPANY_OWNERS, LAST_NAMES, NOTE_TEXTS, TASK_TEXTS } from './names.js';
import { fakePhone, fakeTaxId } from './masters.js';
import { insertAll, pad } from './util.js';

const STRATEGY_PATTERN = { full: ['NCE', 'NEO', 'NMA', 'NSSF', 'NCE', 'NMA', 'NEO', 'NCE'], tiny: ['NCE', 'NMA', 'NSSF'] };
const RISK = { large: ['moderate', 'balanced', 'growth'], midsmall: ['growth', 'aggressive'], multi: ['conservative', 'moderate', 'balanced'], concentrated: ['aggressive', 'growth'] };

export async function seedClients(S) {
  const { db, rng: root, profile, n, days } = S;
  const rng = root.child('clients');
  const { staffBy, branches, strategies, distributors, pool, banks, custodians, brokers, benchmarkId } = S.org;
  const maker = S.users.ops.id;
  const checker = S.users.checker.id;
  const approved = { approval_status: 'approved', created_by: maker, updated_by: maker, approved_by: checker };
  const rms = staffBy('relationship_manager');
  const advisor = staffBy('advisor')[0];

  // family groups
  const surnames = rng.shuffle(LAST_NAMES).slice(0, profile.groups);
  const groupRows = surnames.map((surname, i) => {
    const head = S.person(rng.chance(0.7) ? 'm' : 'f', surname);
    const [city, state, postal] = CITIES[i % CITIES.length];
    return {
      row: {
        code: `FG${pad(i + 1, 3)}`, name: `${surname} Family`, contact_name: head.name, relationship_manager_id: rms[i < 5 ? 0 : i % 2].id,
        advisor_id: i % 3 === 0 ? advisor.id : null, branch_id: branches[i % 4 === 3 ? 1 : 0].id, email: `${surname.toLowerCase()}.family@example.com`, phone: fakePhone(),
        address: `${rng.int(1, 240)}, ${rng.pick(['Lake View Road', 'Temple Street', 'Park Avenue', 'Garden Layout', 'Hill Road', 'Station Road'])}`, city, state, postal_code: postal,
        contact_preference: rng.pick(['email', 'email', 'phone', 'post']), ...approved,
      },
      head, surname,
    };
  });
  const groups = await insertAll(db, 'family_group', groupRows.map((g) => g.row));
  groups.forEach((g, i) => { g.head = groupRows[i].head; g.surname = groupRows[i].surname; });

  // owners: a head per family, then spouses, an HUF, companies and a trust
  const ownerSpecs = groups.map((g) => ({ group: g, kind: 'individual', person: g.head, head: true }));
  const extras = profile.name === 'tiny' ? [[0, 'huf']] : [[0, 'spouse'], [1, 'huf'], [3, 'company'], [4, 'spouse'], [5, 'trust'], [7, 'spouse'], [8, 'company'], [10, 'spouse']];
  let company = 0;
  for (const [gi, kind] of extras.slice(0, Math.max(0, profile.owners - groups.length))) {
    const g = groups[gi % groups.length];
    if (kind === 'spouse') ownerSpecs.push({ group: g, kind: 'individual', person: S.person(g.head.gender === 'm' ? 'f' : 'm', g.surname) });
    else if (kind === 'huf') ownerSpecs.push({ group: g, kind: 'huf', name: `${g.head.name} HUF` });
    else if (kind === 'trust') ownerSpecs.push({ group: g, kind: 'trust', name: `${g.surname} Family Trust` });
    else ownerSpecs.push({ group: g, kind: 'company', name: COMPANY_OWNERS[(company += 1) - 1] });
  }
  const taxKind = { individual: 'P', huf: 'H', company: 'C', trust: 'T' };
  const owners = await insertAll(db, 'owner', ownerSpecs.map((o, i) => ({
    family_group_id: o.group.id, code: `OW${pad(i + 1, 3)}`, name: o.name ?? o.person.name, kind: o.kind, tax_id: fakeTaxId(rng, taxKind[o.kind]),
    date_of_birth: o.kind === 'individual' ? addDays(addYears(S.asOf, -rng.int(34, 72)), -rng.int(0, 364)) : addYears(S.histStart, -rng.int(3, 20)),
    email: o.person ? o.person.email : `accounts.ow${pad(i + 1, 3)}@example.com`, phone: fakePhone(), is_head_of_family: !!o.head, ...approved,
  })));
  owners.forEach((o, i) => { o.spec = ownerSpecs[i]; });

  // accounts
  const stratBy = Object.fromEntries(strategies.map((s) => [s.code, s]));
  const pattern = STRATEGY_PATTERN[profile.name] ?? STRATEGY_PATTERN.full;
  const specs = [];
  const A = profile.accounts;
  for (let i = 0; i < A; i += 1) {
    let frac;
    if (profile.name === 'tiny') frac = [0, 0.02, 0.05][i] ?? 0.05;
    else frac = i < 8 ? i * 0.006 : i < A - 3 ? 0.06 + (i - 8) * (0.66 / Math.max(1, A - 12)) : 0.89 + (i - (A - 3)) * 0.03;
    specs.push({ i, strategy: stratBy[pattern[i % pattern.length]], incIdx: Math.min(n - 20, Math.round(frac * (n - 1))), state: 'active' });
  }
  for (let k = 0; k < profile.closed; k += 1) specs.push({ i: specs.length, strategy: stratBy.NCE, incIdx: Math.round(0.08 * (n - 1)), state: 'closed', endIdx: Math.round(0.5 * (n - 1)) });
  for (let k = 0; k < profile.pending; k += 1) specs.push({ i: specs.length, strategy: stratBy[k % 2 ? 'NMA' : 'NCE'], incIdx: null, state: 'pending' });

  const rows = specs.map((s) => {
    const i = s.i;
    const owner = owners[i % owners.length];
    const flavour = s.strategy.flavour;
    const joint = owner.kind === 'individual' && i % 5 === 1;
    const distributor = i % 4 === 1 ? distributors[0] : i % 6 === 3 ? distributors[1] : null;
    const opening = i === 0 ? 40000000 : Math.round(Math.exp(rng.range(Math.log(5000000), Math.log(80000000))) / 500000) * 500000;
    Object.assign(s, { owner, flavour, joint, opening });
    const pending = s.state === 'pending';
    return {
      owner_id: owner.id, code: `NF${pad(i + 1, 4)}`, name: `${owner.name} - ${s.strategy.code}`, strategy_id: s.strategy.id,
      pool_id: flavour === 'concentrated' ? pool.id : null,
      service_type: flavour === 'concentrated' ? 'fund_investor' : i % 7 === 3 ? 'non_discretionary' : i % 11 === 5 ? 'advisory' : 'discretionary',
      holding_mode: joint ? 'joint' : 'single', status: pending ? 'pending' : 'active', inception_date: pending ? null : days[s.incIdx],
      performance_start_date: pending ? null : days[s.incIdx], taxable: owner.kind !== 'trust', residency: i % 13 === 6 ? 'nri' : 'resident',
      lot_method: i % 6 === 2 ? 'average' : i % 9 === 4 ? 'lifo' : i % 10 === 7 ? 'highest_cost' : 'fifo',
      distributor_id: distributor?.id ?? null, distributor_share_pct: distributor && i % 8 === 1 ? '20' : null,
      risk_profile: rng.pick(RISK[flavour]), investor_class: owner.kind === 'individual' ? (opening >= 20000000 ? 'Ultra HNI' : 'HNI') : 'Non-individual',
      occupation: owner.kind === 'individual' ? rng.pick(['Business', 'Professional', 'Salaried', 'Retired']) : null,
      annual_income: String(rng.int(30, 400) * 100000), net_worth: String(opening * rng.int(3, 9)),
      kyc_status: pending || i % 15 === 5 ? 'pending' : i % 17 === 14 ? 'expired' : 'verified', kyc_ref: `KYC-Z${pad(i + 1, 6)}`,
      email: owner.email, phone: owner.phone, address: { city: owner.spec.group.city, state: owner.spec.group.state },
      notes: null, ...approved, approval_status: pending ? 'pending' : 'approved', approved_by: pending ? null : checker,
    };
  });
  const inserted = await insertAll(db, 'account', rows);
  const accounts = specs.map((s, k) => ({
    ...s, id: inserted[k].id, code: rows[k].code, name: rows[k].name, lotMethod: rows[k].lot_method, strategyCode: s.strategy.code,
    distributor: !!rows[k].distributor_id,
  }));

  await insertAll(db, 'account_status_history', accounts.filter((a) => a.state !== 'pending').map((a) => ({
    account_id: a.id, status: 'active', effective_date: days[a.incIdx], reason: 'Account opened', created_by: maker,
  })));
  await insertAll(db, 'account_holder', accounts.filter((a) => a.joint).map((a) => {
    const p = S.person(a.owner.spec.person?.gender === 'm' ? 'f' : 'm', a.owner.spec.group.surname);
    return { account_id: a.id, seq: 2, name: p.name, tax_id: fakeTaxId(rng, 'P'), date_of_birth: addYears(S.asOf, -rng.int(30, 68)), relationship: rng.pick(['Spouse', 'Spouse', 'Parent', 'Child']) };
  }));
  const nominees = [];
  for (const a of accounts.filter((x) => x.owner.kind === 'individual' && x.i % 3 !== 2)) {
    const p1 = S.person(undefined, a.owner.spec.group.surname);
    if (a.i % 4 === 0) {
      const p2 = S.person(undefined, a.owner.spec.group.surname);
      nominees.push({ account_id: a.id, name: p1.name, relationship: 'Child', share_pct: '50', guardian_name: null }, { account_id: a.id, name: p2.name, relationship: 'Child', share_pct: '50', guardian_name: null });
    } else nominees.push({ account_id: a.id, name: p1.name, relationship: rng.pick(['Spouse', 'Child', 'Sibling']), share_pct: '100', guardian_name: null });
  }
  await insertAll(db, 'account_nominee', nominees);

  const bankRows = [];
  const custodyRows = [];
  const brokerRows = [];
  const benchRows = [];
  for (const a of accounts) {
    bankRows.push({ account_id: a.id, bank_id: banks[a.i % banks.length].id, account_no: `0000${pad(700000 + a.i * 37, 8)}`, kind: a.owner.kind === 'individual' ? 'savings' : 'current', is_default: true });
    if (a.i % 5 === 0) bankRows.push({ account_id: a.id, bank_id: banks[(a.i + 1) % banks.length].id, account_no: `0000${pad(900000 + a.i * 41, 8)}`, kind: 'savings', is_default: false });
    custodyRows.push({ account_id: a.id, custodian_id: custodians[a.i % custodians.length].id, client_id: `00000000${pad(10000 + a.i * 13, 8)}`, is_default: true });
    brokerRows.push({ account_id: a.id, broker_id: brokers[a.i % brokers.length].id, client_code: `ZC${pad(a.i + 1, 5)}` });
    if (a.i % 3 === 0) brokerRows.push({ account_id: a.id, broker_id: brokers[(a.i + 2) % brokers.length].id, client_code: `ZC${pad(500 + a.i, 5)}` });
    // some accounts are measured against a benchmark of their own instead of the strategy's
    if (a.i % 4 === 2 && a.state !== 'pending') benchRows.push({ account_id: a.id, benchmark_id: benchmarkId[a.flavour === 'multi' ? 'NSTB' : 'NBM500'], asset_class_id: null, valid_from: days[a.incIdx] });
  }
  const bankIds = await insertAll(db, 'account_bank', bankRows);
  const custodyIds = await insertAll(db, 'account_custody', custodyRows);
  await insertAll(db, 'account_broker', brokerRows);
  await insertAll(db, 'account_benchmark', benchRows);
  for (const a of accounts) {
    a.bankId = bankIds.find((b) => b.account_id === a.id && b.is_default).id;
    a.custodyId = custodyIds.find((c) => c.account_id === a.id).id;
    a.custodyClientId = custodyIds.find((c) => c.account_id === a.id).client_id;
    a.brokerId = brokers[a.i % brokers.length].id;
  }

  // the rm sign-in only sees the first families
  const scoped = groups.slice(0, Math.min(5, Math.max(1, groups.length - 1)));
  await insertAll(db, 'user_scope', scoped.map((g) => ({ user_id: S.users.rm.id, scope_kind: 'family_group', scope_id: g.id })));

  // client lists
  const live = accounts.filter((a) => a.state === 'active');
  const bySize = [...live].sort((a, b) => b.opening - a.opening);
  const lists = [
    { name: 'Top relationships', description: 'Largest accounts by capital committed', members: bySize.slice(0, Math.min(10, Math.ceil(live.length / 2))), owner: S.users.rm.id },
    { name: 'Quarterly review', description: 'Accounts due a review meeting this quarter', members: live.filter((a) => a.i % 5 === 2 || a.i % 7 === 0).slice(0, 8), owner: S.users.fm.id },
  ];
  for (const l of lists) {
    const row = await insert(db, 'client_list', { name: l.name, description: l.description, owner_user_id: l.owner, shared: true, created_by: l.owner });
    await insertAll(db, 'client_list_member', l.members.map((a) => ({ client_list_id: row.id, account_id: a.id })));
  }

  // held-away assets
  const eq = (await db.query("select id, code from asset_class")).rows;
  const ac = Object.fromEntries(eq.map((r) => [r.code, r.id]));
  const away = [
    ['Residential apartment (self-occupied)', 'RE', 'Self', 32000000], ['Employer stock options (vested)', 'EQ', 'Employer trust', 8500000],
    ['Public provident fund balance', 'FI', 'Post office', 2400000], ['Gold jewellery and coins', 'CMD', 'Bank locker', 4100000], ['Commercial property share', 'RE', 'Co-owned', 18500000],
  ];
  await insertAll(db, 'held_away_asset', away.slice(0, profile.name === 'tiny' ? 2 : 5).map(([description, cls, institution, value], i) => ({
    owner_id: owners[(i * 3) % owners.length].id, description, asset_class_id: ac[cls], institution, value: String(value), as_of: addDays(S.asOf, -30 - i * 11), created_by: maker,
  })));

  S.clients = { groups, owners, accounts };
  S.log(`clients… ${groups.length} family groups, ${owners.length} owners, ${accounts.length} accounts`);
}

/** Commitments and drawdowns for the AIF-style accounts. Payments are received through the drawdown service. */
export async function seedCommitments(S) {
  const { db, days, plan } = S;
  const aif = S.org.strategies.find((s) => s.kind === 'aif');
  const accounts = S.clients.accounts.filter((a) => a.strategy.id === aif.id && a.state === 'active');
  if (!accounts.length) return;
  const ops = S.users.ops;
  await insertAll(db, 'commitment', accounts.map((a) => ({ account_id: a.id, amount: String(a.opening * 2), date: days[a.incIdx], notes: 'Contribution agreement', created_by: ops.id })));
  const first = accounts.filter((a) => a.incIdx < plan.at(0.3));
  const calls = [
    { date: days[plan.at(0.3)], pct: '25', purpose: 'investment', pay: (k) => (k % 3 === 2 ? 0.6 : 1) },
    { date: addDays(S.asOf, -24), pct: '15', purpose: 'investment', pay: (k) => (k % 2 === 0 ? 1 : k % 4 === 1 ? 0.5 : 0) },
    { date: addDays(S.asOf, 12), pct: '10', purpose: 'fees', pay: () => 0 },
  ];
  let payments = 0;
  for (const call of calls) {
    const d = await insert(db, 'drawdown', { scope_kind: 'strategy', scope_id: aif.id, date: call.date, notice_date: addDays(call.date, -15), pct: call.pct, purpose: call.purpose, created_by: ops.id });
    const res = await withTx((tx) => generateDrawdownPayments(tx, d.id, ops));
    const rows = (res.payments ?? (await db.query('select * from drawdown_payment where drawdown_id = $1 order by account_id', [d.id])).rows).sort((x, y) => x.account_id - y.account_id);
    for (const [k, p] of rows.entries()) {
      const share = call.pay(k);
      if (share <= 0) continue;
      const amount = (Number(p.amount_due) * share).toFixed(2);
      await withTx((tx) => receiveDrawdownPayment(tx, p.id, { amount, paid_date: addDays(call.date, 3 + (k % 5)) }, ops));
      payments += 1;
    }
  }
  S.log(`commitments… ${accounts.length} commitments, ${calls.length} drawdowns, ${payments} payments received (${first.length} accounts in the first call)`);
}

export async function seedNotesAndTasks(S) {
  const { db, rng: root, profile } = S;
  const rng = root.child('notes');
  const { accounts, owners, groups } = S.clients;
  const authors = [S.users.rm, S.users.ops, S.users.fm, S.users.compliance];
  const count = profile.name === 'tiny' ? 4 : NOTE_TEXTS.length;
  const notes = NOTE_TEXTS.slice(0, count).map((body, i) => {
    const kind = ['account', 'family_group', 'owner', 'account'][i % 4];
    const target = kind === 'account' ? accounts[(i * 3) % accounts.length] : kind === 'owner' ? owners[(i * 2) % owners.length] : groups[i % groups.length];
    return { entity_kind: kind, entity_id: target.id, body, pinned: i % 5 === 0, created_by: authors[i % authors.length].id };
  });
  notes.push({ entity_kind: 'security', entity_id: S.sec.all.find((s) => s.stale)?.id ?? S.sec.all[0].id, body: 'Price feed stopped for this security; vendor ticket raised.', pinned: false, created_by: S.users.ops.id });
  notes.push({ entity_kind: 'none', entity_id: null, body: 'Month-end close checklist: prices, corporate actions, reconciliation, fee accruals, client packs.', pinned: true, created_by: S.users.ops.id });
  await insertAll(db, 'note', notes);

  const tasks = TASK_TEXTS.slice(0, profile.name === 'tiny' ? 4 : TASK_TEXTS.length).map(([title, detail], i) => {
    const kind = ['account', 'family_group', 'account', 'none'][i % 4];
    const target = kind === 'account' ? accounts[(i * 5 + 1) % accounts.length] : kind === 'family_group' ? groups[i % groups.length] : null;
    const done = i % 5 === 4;
    const assignee = [S.users.rm, S.users.ops, S.users.compliance, S.users.fm, S.users.admin][i % 5];
    return {
      title, detail, due_date: i % 6 === 5 ? null : addDays(S.asOf, rng.int(-12, 21)), assigned_to: assignee.id, entity_kind: kind, entity_id: target?.id ?? null,
      status: done ? 'done' : 'open', completed_at: done ? new Date(`${S.asOf}T10:00:00Z`) : null, completed_by: done ? assignee.id : null, created_by: S.users.admin.id,
    };
  });
  await insertAll(db, 'task', tasks);
  S.log(`notes and tasks… ${notes.length} notes, ${tasks.length} tasks`);
}
