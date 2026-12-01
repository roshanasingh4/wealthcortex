// Management information: the business seen across clients.

import { many } from '../../../db.js';
import { addDays, addYears, daysBetween } from '../../../lib/dates.js';
import { D, ZERO } from '../../../lib/money.js';
import { registerReport } from '../../../lib/reports.js';
import { accountValue } from '../../valuation/service.js';
import { accountInfo, AS_OF, asOfLine, col, f4, FROM_MONTH, groupBy, humanize, options, pctOf, periodLine, signed, sumBy, TO } from './util.js';

const MANAGEMENT_ROLES = ['operations', 'fund_manager', 'relationship_manager', 'compliance'];

const AUM_BY = {
  strategy: { label: 'Strategy', keyOf: (a) => a.strategy ?? 'No strategy' },
  relationship_manager: { label: 'Relationship manager', keyOf: (a) => a.relationship_manager ?? 'No relationship manager' },
  distributor: { label: 'Distributor', keyOf: (a) => a.distributor ?? 'Direct (no distributor)' },
  service_type: { label: 'Service type', keyOf: (a) => humanize(a.service_type) },
};

/** accountInfo rows joined to their value on a date. */
async function valuedAccounts(db, accountIds, asOf) {
  const values = new Map((await accountValue(db, accountIds, asOf)).map((v) => [v.account_id, v]));
  return (await accountInfo(db, accountIds)).map((a) => ({ ...a, ...(values.get(a.account_id) ?? { market_value: '0', cash: '0', net_value: '0' }) }));
}

registerReport({
  code: 'aum',
  name: 'Assets under management',
  category: 'Management',
  description: 'Net value of the accounts grouped by strategy, relationship manager, distributor or service type.',
  roles: MANAGEMENT_ROLES,
  params: [AS_OF, {
    name: 'by', label: 'Group by', type: 'select', required: true, default: 'strategy',
    options: options(['strategy', 'Strategy'], ['relationship_manager', 'Relationship manager'], ['distributor', 'Distributor'], ['service_type', 'Service type']),
  }],
  async run(db, { accountIds, params }) {
    const by = AUM_BY[params.by];
    const accounts = (await valuedAccounts(db, accountIds, params.as_of)).filter((a) => a.status !== 'closed' || !D(a.net_value).isZero());
    const total = sumBy(accounts, 'net_value');
    const rows = [...groupBy(accounts, by.keyOf).entries()].map(([name, list]) => ({
      name, accounts: list.length, clients: new Set(list.map((a) => a.family_group_id)).size, market_value: f4(sumBy(list, 'market_value')), cash: f4(sumBy(list, 'cash')),
      net_value: f4(sumBy(list, 'net_value')), weight_pct: pctOf(sumBy(list, 'net_value'), total),
    })).sort((a, b) => D(b.net_value).cmp(D(a.net_value)) || a.name.localeCompare(b.name));
    return {
      title: `Assets under management by ${by.label.toLowerCase()}`,
      subtitle: asOfLine(params.as_of),
      columns: [col('name', by.label), col('clients', 'Family groups', 'integer'), col('accounts', 'Accounts', 'integer'), col('market_value', 'Investments', 'money'),
        col('cash', 'Cash', 'money'), col('net_value', 'Assets under management', 'money'), col('weight_pct', 'Share', 'percent')],
      rows,
      totals: {
        name: 'Total', clients: new Set(accounts.map((a) => a.family_group_id)).size, accounts: accounts.length, market_value: f4(sumBy(accounts, 'market_value')),
        cash: f4(sumBy(accounts, 'cash')), net_value: f4(total), weight_pct: total.isZero() ? null : '100.0000',
      },
      notes: ['Assets under management is net value: investments, cash, accrued income and other assets less payables.'],
    };
  },
});

const CLIENT_LEVELS = {
  family_group: { label: 'Family group', keyOf: (a) => a.family_group_id, nameOf: (a) => a.family_group },
  owner: { label: 'Owner', keyOf: (a) => a.owner_id, nameOf: (a) => a.owner_name },
  account: { label: 'Account', keyOf: (a) => a.account_id, nameOf: (a) => `${a.account_code} - ${a.account_name}` },
};

registerReport({
  code: 'top-clients',
  name: 'Top clients by value',
  category: 'Management',
  description: 'The largest family groups, owners or accounts by net value.',
  roles: MANAGEMENT_ROLES,
  params: [AS_OF,
    { name: 'level', label: 'Rank', type: 'select', required: true, default: 'family_group', options: options(['family_group', 'Family groups'], ['owner', 'Owners'], ['account', 'Accounts']) },
    { name: 'top_n', label: 'Number of clients', type: 'integer', required: true, default: 20, min: 1, max: 1000 }],
  async run(db, { accountIds, params }) {
    const level = CLIENT_LEVELS[params.level];
    const accounts = await valuedAccounts(db, accountIds, params.as_of);
    const total = sumBy(accounts, 'net_value');
    const ranked = [...groupBy(accounts, level.keyOf).values()].map((list) => ({
      name: level.nameOf(list[0]), relationship_manager: list[0].relationship_manager, accounts: list.length, net_value: sumBy(list, 'net_value'),
    })).sort((a, b) => b.net_value.cmp(a.net_value) || a.name.localeCompare(b.name));
    let running = ZERO;
    const rows = ranked.slice(0, params.top_n).map((r, i) => {
      running = running.plus(r.net_value);
      return { ...r, rank: i + 1, net_value: f4(r.net_value), weight_pct: pctOf(r.net_value, total), cumulative_pct: pctOf(running, total) };
    });
    return {
      title: `Top ${params.top_n} ${level.label.toLowerCase()}s by value`,
      subtitle: asOfLine(params.as_of),
      columns: [col('rank', 'Rank', 'integer'), col('name', level.label), col('relationship_manager', 'Relationship manager'), col('accounts', 'Accounts', 'integer'),
        col('net_value', 'Net value', 'money'), col('weight_pct', 'Share', 'percent'), col('cumulative_pct', 'Cumulative', 'percent')],
      rows,
      totals: { name: `Top ${rows.length} of ${ranked.length}`, accounts: rows.reduce((n, r) => n + r.accounts, 0), net_value: f4(running), weight_pct: pctOf(running, total) },
    };
  },
});

registerReport({
  code: 'new-accounts-flows',
  name: 'New accounts and capital flows',
  category: 'Management',
  description: 'Accounts opened in a period and the capital brought in and taken out by account.',
  roles: MANAGEMENT_ROLES,
  params: [FROM_MONTH, TO],
  async run(db, { accountIds, params }) {
    const info = await accountInfo(db, accountIds);
    const flows = new Map((await many(db, `
      select account_id, sum(case when amount > 0 then amount else 0 end) as capital_in, sum(case when amount < 0 then -amount else 0 end) as capital_out, sum(amount) as net
      from capital_flow where account_id = any($1) and date between $2 and $3 group by account_id`, [accountIds, params.from, params.to])).map((f) => [f.account_id, f]));
    const withFlow = info.map((a) => ({ ...a, service_type: humanize(a.service_type), capital_in: '0', capital_out: '0', net: '0', ...(flows.get(a.account_id) ?? {}) }));
    const opened = withFlow.filter((a) => a.inception_date && a.inception_date >= params.from && a.inception_date <= params.to)
      .sort((a, b) => a.inception_date.localeCompare(b.inception_date) || a.account_code.localeCompare(b.account_code));
    const moved = withFlow.filter((a) => flows.has(a.account_id)).sort((a, b) => D(b.net).cmp(D(a.net)) || a.account_code.localeCompare(b.account_code));
    const totals = (list) => ({ capital_in: f4(sumBy(list, 'capital_in')), capital_out: f4(sumBy(list, 'capital_out')), net: f4(sumBy(list, 'net')) });
    return {
      title: 'New accounts and capital flows',
      subtitle: periodLine(params.from, params.to),
      sections: [
        {
          title: 'Accounts opened',
          columns: [col('inception_date', 'Opened', 'date'), col('account_code', 'Account'), col('account_name', 'Name'), col('family_group', 'Family group'),
            col('strategy', 'Strategy'), col('service_type', 'Service type'), col('capital_in', 'Capital in', 'money'), signed('net', 'Net capital')],
          rows: opened,
          totals: { account_name: `${opened.length} account${opened.length === 1 ? '' : 's'} opened`, capital_in: totals(opened).capital_in, net: totals(opened).net },
        },
        {
          title: 'Capital flows by account',
          columns: [col('account_code', 'Account'), col('account_name', 'Name'), col('family_group', 'Family group'), col('strategy', 'Strategy'),
            col('capital_in', 'Capital in', 'money'), col('capital_out', 'Capital out', 'money'), signed('net', 'Net capital')],
          rows: moved,
          totals: { account_name: 'Total', ...totals(moved) },
        },
      ],
      notes: ['Capital flows are deposits, withdrawals and securities transferred in or out at their transfer value.'],
    };
  },
});

registerReport({
  code: 'client-master',
  name: 'Client master listing',
  category: 'Management',
  description: 'Every account with its family group, owner, strategy, service type, status and who looks after it.',
  roles: MANAGEMENT_ROLES,
  params: [{ name: 'status', label: 'Status', type: 'select', options: options(['pending', 'Pending'], ['active', 'Active'], ['suspended', 'Suspended'], ['closed', 'Closed']) }],
  async run(db, { accountIds, params }) {
    const rows = (await accountInfo(db, accountIds)).filter((a) => !params.status || a.status === params.status)
      .map((a) => ({ ...a, service_type: humanize(a.service_type), status: humanize(a.status), kyc_status: humanize(a.kyc_status) }));
    return {
      title: 'Client master listing',
      subtitle: params.status ? `${humanize(params.status)} accounts` : 'All accounts',
      columns: [col('family_group', 'Family group'), col('owner_name', 'Owner'), col('account_code', 'Account'), col('account_name', 'Name'), col('strategy', 'Strategy'),
        col('service_type', 'Service type'), col('status', 'Status'), col('inception_date', 'Opened', 'date'), col('kyc_status', 'KYC'),
        col('relationship_manager', 'Relationship manager'), col('distributor', 'Distributor')],
      rows,
      totals: { family_group: `${rows.length} account${rows.length === 1 ? '' : 's'} in ${new Set(rows.map((r) => r.family_group_id)).size} family groups` },
    };
  },
});

/** The first anniversary of `date` that falls on or after `asOf`. */
export function nextAnniversary(date, asOf) {
  let years = Math.max(1, Number(asOf.slice(0, 4)) - Number(date.slice(0, 4)));
  if (addYears(date, years) < asOf) years += 1;
  return { date: addYears(date, years), years };
}

registerReport({
  code: 'account-anniversaries',
  name: 'Accounts due for review',
  category: 'Management',
  description: 'Accounts whose inception anniversary falls in the next N days, as a prompt for the periodic review.',
  roles: MANAGEMENT_ROLES,
  params: [AS_OF, { name: 'days', label: 'Within days', type: 'integer', required: true, default: 30, min: 1, max: 366 }],
  async run(db, { accountIds, params }) {
    const until = addDays(params.as_of, params.days);
    const rows = (await accountInfo(db, accountIds)).filter((a) => a.inception_date && ['active', 'suspended'].includes(a.status)).map((a) => {
      const next = nextAnniversary(a.inception_date, params.as_of);
      return { ...a, anniversary: next.date, years: next.years, days_away: daysBetween(params.as_of, next.date) };
    }).filter((a) => a.anniversary <= until).sort((a, b) => a.days_away - b.days_away || a.account_code.localeCompare(b.account_code));
    return {
      title: 'Accounts due for review',
      subtitle: `Inception anniversaries from ${asOfLine(params.as_of).slice(6)} for ${params.days} days`,
      columns: [col('anniversary', 'Anniversary', 'date'), col('days_away', 'Days away', 'integer'), col('account_code', 'Account'), col('account_name', 'Name'),
        col('family_group', 'Family group'), col('inception_date', 'Opened', 'date'), col('years', 'Years completed', 'integer'), col('relationship_manager', 'Relationship manager')],
      rows,
      totals: { account_name: `${rows.length} account${rows.length === 1 ? '' : 's'}` },
      notes: ['Only active and suspended accounts are listed. An account opened on 29 February is reviewed on 28 February in other years.'],
    };
  },
});
