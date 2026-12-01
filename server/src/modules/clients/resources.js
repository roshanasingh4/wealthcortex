// Client hierarchy (family group -> owner -> account) and everything hanging off an account,
// declared as CRUD resources. Child resources are filtered with ?account_id=.
import { one } from '../../db.js';
import { badRequest, rule } from '../../http.js';
import { D } from '../../lib/money.js';
import { activateOnApproval } from './accounts.js';

const text = (name, label, extra = {}) => ({ name, label, type: 'text', ...extra });
const dec = (name, label, extra = {}) => ({ name, label, type: 'decimal', ...extra });
const date = (name, label, extra = {}) => ({ name, label, type: 'date', ...extra });
const bool = (name, label, dflt = false, extra = {}) => ({ name, label, type: 'boolean', default: dflt, ...extra });
const ref = (name, label, resource, extra = {}) => ({ name, label, type: 'ref', resource, ...extra });
const select = (name, label, options, extra = {}) => ({ name, label, type: 'select', options: options.map(([value, l]) => ({ value, label: l })), ...extra });
const json = (name, label) => ({ name, label, type: 'json', default: {}, list: false });
const code = text('code', 'Code', { required: true, unique: true });
const name = text('name', 'Name', { required: true });
const accountRef = ref('account_id', 'Account', 'accounts', { required: true });

const merged = (data, existing) => ({ ...(existing || {}), ...data });
const has = (v) => v !== null && v !== undefined && v !== '';
const invalid = (path, message) => badRequest(message, [{ path, message }]);

/** Lock the parent account so concurrent child edits are checked one after another. */
const lockAccount = (db, accountId) => db.query('select id from account where id = $1 for update', [accountId]);

/** beforeSave for account_bank / account_custody: a new default takes the flag from the others. */
const singleDefault = (table) => async (db, data, { existing }) => {
  const row = merged(data, existing);
  if (row.is_default !== true) return;
  await lockAccount(db, row.account_id);
  await db.query(`update ${table} set is_default = false, updated_at = now() where account_id = $1 and is_default and id <> $2`, [row.account_id, existing?.id ?? 0]);
};

const SERVICE_TYPES = [
  ['discretionary', 'Discretionary'], ['non_discretionary', 'Non-discretionary'], ['advisory', 'Advisory'], ['execution_only', 'Execution only'],
  ['held_away', 'Held away'], ['fund_account', 'Fund account'], ['fund_investor', 'Fund investor'], ['co_investment', 'Co-investment'],
];
export const ACCOUNT_STATUSES = [['pending', 'Pending'], ['active', 'Active'], ['suspended', 'Suspended'], ['closed', 'Closed']];

export const resources = [
  {
    name: 'family-groups', table: 'family_group', label: 'Family group', group: 'Clients', searchFields: ['code', 'name', 'contact_name'], defaultSort: 'name', approval: true,
    fields: [
      code, name, text('contact_name', 'Contact name'),
      ref('relationship_manager_id', 'Relationship manager', 'staff'), ref('advisor_id', 'Advisor', 'staff', { list: false }),
      ref('branch_id', 'Branch', 'branches', { list: false }),
      text('email', 'Email'), text('phone', 'Phone', { list: false }),
      { name: 'address', label: 'Address', type: 'textarea', list: false },
      text('city', 'City'), text('state', 'State', { list: false }), text('postal_code', 'Postal code', { list: false }),
      select('contact_preference', 'Contact preference', [['email', 'Email'], ['phone', 'Phone'], ['post', 'Post']], { list: false }),
      bool('share_reports_with_rm', 'Share reports with relationship manager', true, { list: false }),
      bool('share_reports_with_advisor', 'Share reports with advisor', false, { list: false }),
      json('ext_refs', 'External references'),
    ],
  },
  {
    name: 'owners', table: 'owner', label: 'Owner', group: 'Clients', searchFields: ['code', 'name', 'tax_id'], defaultSort: 'name', approval: true,
    fields: [
      ref('family_group_id', 'Family group', 'family-groups', { required: true }), code, name,
      select('kind', 'Kind', [['individual', 'Individual'], ['huf', 'Hindu undivided family'], ['company', 'Company'], ['trust', 'Trust'],
        ['partnership', 'Partnership'], ['other', 'Other']], { default: 'individual' }),
      text('tax_id', 'Tax ID', { sensitive: true }), date('date_of_birth', 'Date of birth / incorporation', { list: false, sensitive: true }),
      text('email', 'Email', { list: false }), text('phone', 'Phone', { list: false }),
      bool('is_head_of_family', 'Head of family', false, { list: false }), json('ext_refs', 'External references'),
    ],
  },
  {
    // hidden: the web app has a purpose-built screen for this, so no generic link in the navigation (the /r/ pages still work)
    name: 'accounts', table: 'account', label: 'Account', group: 'Clients', hidden: true, searchFields: ['code', 'name'], approval: true,
    labelSql: "t.code || ' - ' || t.name", defaultSort: 'code',
    async beforeSave(db, data, { existing }) {
      if (!existing) data.status = 'pending';
      const row = merged(data, existing);
      if (has(row.distributor_share_pct) && (D(row.distributor_share_pct).lt(0) || D(row.distributor_share_pct).gt(100))) {
        throw invalid('distributor_share_pct', 'Must be between 0 and 100');
      }
      if (has(row.inception_date) && has(row.performance_start_date) && row.performance_start_date < row.inception_date) {
        throw invalid('performance_start_date', 'Cannot be before the inception date');
      }
    },
    afterApprove: activateOnApproval,
    fields: [
      ref('owner_id', 'Owner', 'owners', { required: true }), code, name,
      ref('strategy_id', 'Strategy', 'strategies'), ref('pool_id', 'Pool', 'pools', { list: false }),
      select('service_type', 'Service type', SERVICE_TYPES, { default: 'discretionary' }),
      select('account_kind', 'Account kind', [['separate', 'Separate'], ['pool', 'Pool']], { default: 'separate', list: false }),
      select('holding_mode', 'Holding mode', [['single', 'Single'], ['joint', 'Joint'], ['anyone_or_survivor', 'Anyone or survivor']], { default: 'single', list: false }),
      select('status', 'Status', ACCOUNT_STATUSES, { readOnly: true, help: 'Changed with the activate, suspend, close and reopen actions' }),
      date('inception_date', 'Inception date'), date('performance_start_date', 'Performance start date', { list: false }),
      date('closed_date', 'Closed on', { readOnly: true, list: false }),
      bool('taxable', 'Taxable', true, { list: false }),
      select('residency', 'Residency', [['resident', 'Resident'], ['nri', 'Non-resident'], ['foreign', 'Foreign']], { default: 'resident', list: false }),
      select('lot_method', 'Tax-lot method', [['fifo', 'First in, first out'], ['lifo', 'Last in, first out'], ['average', 'Average cost'], ['highest_cost', 'Highest cost first']],
        { default: 'fifo', list: false }),
      select('default_capital_treatment', 'Default treatment of inflows', [['cash', 'Cash'], ['capital', 'Capital']], { default: 'cash', list: false }),
      ref('distributor_id', 'Distributor', 'distributors', { list: false }), dec('distributor_share_pct', 'Distributor share of fees (%)', { list: false }),
      // A ref so that generic screens show the template's name. The fees module keeps it in step with fee assignments.
      { name: 'fee_template_id', label: 'Fee template', type: 'ref', resource: 'fee-templates', list: false, help: 'Kept in step with the assignments under Fees: assign fee templates' },
      select('risk_profile', 'Risk profile', [['conservative', 'Conservative'], ['moderate', 'Moderate'], ['balanced', 'Balanced'], ['growth', 'Growth'], ['aggressive', 'Aggressive']], { list: false }),
      text('investor_class', 'Investor classification', { list: false }), text('occupation', 'Occupation', { list: false }),
      dec('annual_income', 'Annual income', { list: false }), dec('net_worth', 'Net worth', { list: false }),
      select('kyc_status', 'KYC status', [['pending', 'Pending'], ['verified', 'Verified'], ['expired', 'Expired']], { default: 'pending' }),
      text('kyc_ref', 'KYC reference', { list: false, sensitive: true }), text('email', 'Email', { list: false }), text('phone', 'Phone', { list: false }),
      json('address', 'Address'), json('mailing_address', 'Mailing address'),
      bool('share_reports_with_distributor', 'Share reports with distributor', false, { list: false }),
      { name: 'notes', label: 'Notes', type: 'textarea', list: false }, json('ext_refs', 'External references'),
    ],
  },
  {
    name: 'account-holders', table: 'account_holder', label: 'Joint holder', group: 'Clients', hidden: true, searchFields: ['name'], defaultSort: 'seq',
    fields: [
      accountRef, { name: 'seq', label: 'Holder number', type: 'integer', default: 2 }, name, text('tax_id', 'Tax ID', { sensitive: true }),
      date('date_of_birth', 'Date of birth', { sensitive: true }), text('relationship', 'Relationship'),
    ],
  },
  {
    name: 'account-nominees', table: 'account_nominee', label: 'Nominee', group: 'Clients', hidden: true, searchFields: ['name'],
    async beforeSave(db, data, { existing }) {
      const row = merged(data, existing);
      const share = D(has(row.share_pct) ? row.share_pct : 100);
      if (share.lte(0) || share.gt(100)) throw invalid('share_pct', 'Must be more than 0 and at most 100');
      await lockAccount(db, row.account_id);
      const others = await one(db, 'select coalesce(sum(share_pct), 0) as total from account_nominee where account_id = $1 and id <> $2', [row.account_id, existing?.id ?? 0]);
      if (D(others.total).plus(share).gt(100)) {
        throw rule(`Nominee shares cannot add up to more than 100% (the other nominees already hold ${D(others.total).toString()}%)`);
      }
    },
    fields: [accountRef, name, text('relationship', 'Relationship'), dec('share_pct', 'Share (%)', { default: '100' }), text('guardian_name', 'Guardian (for a minor)')],
  },
  {
    name: 'account-banks', table: 'account_bank', label: 'Account bank', group: 'Clients', hidden: true, labelField: 'account_no', searchFields: ['account_no'],
    beforeSave: singleDefault('account_bank'),
    fields: [
      accountRef, ref('bank_id', 'Bank', 'banks', { required: true }), text('account_no', 'Account number', { required: true, sensitive: true }),
      select('kind', 'Kind', [['savings', 'Savings'], ['current', 'Current'], ['nre', 'NRE'], ['nro', 'NRO'], ['collection', 'Collection'], ['operating', 'Operating']], { default: 'savings' }),
      bool('is_default', 'Default', false, { help: 'Making this the default clears the flag on the account\'s other banks' }),
    ],
  },
  {
    name: 'account-custody', table: 'account_custody', label: 'Custody account', group: 'Clients', hidden: true, labelField: 'client_id', searchFields: ['client_id'],
    beforeSave: singleDefault('account_custody'),
    fields: [
      accountRef, ref('custodian_id', 'Custodian', 'custodians', { required: true }), text('client_id', 'Client / demat ID', { required: true, sensitive: true }),
      bool('is_default', 'Default', false, { help: 'Making this the default clears the flag on the account\'s other custody accounts' }),
    ],
  },
  {
    name: 'account-brokers', table: 'account_broker', label: 'Broker account', group: 'Clients', hidden: true, labelField: 'client_code', searchFields: ['client_code'],
    fields: [accountRef, ref('broker_id', 'Broker', 'brokers', { required: true }), text('client_code', 'Client code')],
  },
  {
    name: 'account-benchmarks', table: 'account_benchmark', label: 'Account benchmark', group: 'Clients', hidden: true, labelField: 'valid_from',
    fields: [
      accountRef, ref('benchmark_id', 'Benchmark', 'benchmarks', { required: true }),
      ref('asset_class_id', 'Asset class', 'asset-classes', { help: 'Leave empty for the benchmark of the whole account' }),
      date('valid_from', 'Valid from', { default: '1900-01-01' }),
    ],
  },
  {
    // hidden: the web app has a purpose-built screen for this, so no generic link in the navigation (the /r/ pages still work)
    name: 'client-lists', table: 'client_list', label: 'Client list', group: 'Clients', hidden: true, searchFields: ['name', 'description'],
    writeRoles: ['admin', 'operations', 'relationship_manager', 'fund_manager'],
    // Users limited to some clients see shared lists and their own (members are filtered to their coverage anyway).
    scope: { where: (vis, add, alias) => `(${alias}.shared or ${alias}.owner_user_id = ${add(vis.userId)})` },
    async beforeSave(db, data, { user, existing }) {
      if (!existing) data.owner_user_id = user.id;
    },
    fields: [
      name, text('description', 'Description'),
      { name: 'owner_user_id', label: 'Created by user', type: 'integer', readOnly: true, list: false },
      bool('shared', 'Shared with everyone', true),
    ],
  },
  {
    name: 'client-list-members', table: 'client_list_member', label: 'Client list member', group: 'Clients', hidden: true, labelField: 'account_id',
    writeRoles: ['admin', 'operations', 'relationship_manager', 'fund_manager'],
    fields: [ref('client_list_id', 'Client list', 'client-lists', { required: true }), accountRef],
  },
  {
    name: 'commitments', table: 'commitment', label: 'Commitment', group: 'Clients', labelField: 'date', defaultSort: 'date',
    async beforeSave(db, data, { existing }) {
      const row = merged(data, existing);
      if (!D(row.amount).gt(0)) throw invalid('amount', 'Must be greater than zero');
    },
    fields: [accountRef, dec('amount', 'Committed amount', { required: true }), date('date', 'Date', { required: true }), { name: 'notes', label: 'Notes', type: 'textarea', list: false }],
  },
  {
    // hidden: the web app has a purpose-built screen for this, so no generic link in the navigation (the /r/ pages still work)
    name: 'drawdowns', table: 'drawdown', label: 'Drawdown', group: 'Clients', hidden: true, labelField: 'date', defaultSort: 'date',
    // A drawdown on one account belongs to that client; one on a whole strategy spans clients and is hidden from users limited to some.
    scope: { where: (vis, add, alias) => `(${alias}.scope_kind = 'account' and ${alias}.scope_id = any(${add(vis.accountIds)}::bigint[]))` },
    // What the drawdown covers, in words: the strategy's name or the account's code and name.
    computed: {
      scope_label: `case when t.scope_kind = 'strategy' then (select s.name from strategy s where s.id = t.scope_id)
                         else (select a.code || ' - ' || a.name from account a where a.id = t.scope_id) end`,
    },
    async beforeSave(db, data, { existing }) {
      const row = merged(data, existing);
      if (D(row.pct).lte(0) || D(row.pct).gt(100)) throw invalid('pct', 'Must be more than 0 and at most 100');
      if (has(row.notice_date) && row.notice_date > row.date) throw invalid('notice_date', 'Cannot be after the drawdown date');
      const target = await one(db, `select id from ${row.scope_kind === 'strategy' ? 'strategy' : 'account'} where id = $1`, [row.scope_id]);
      if (!target) throw invalid('scope_id', `Unknown ${row.scope_kind}`);
      if (existing && (has(data.pct) || has(data.scope_kind) || has(data.scope_id))) {
        const used = await one(db, 'select count(*)::int as n from drawdown_payment where drawdown_id = $1', [existing.id]);
        const changed = !D(row.pct).eq(existing.pct) || row.scope_kind !== existing.scope_kind || Number(row.scope_id) !== existing.scope_id;
        if (used.n && changed) throw rule('The percentage and coverage cannot change once amounts have been generated for this drawdown');
      }
    },
    async beforeDelete(db, row) {
      const paid = await one(db, 'select count(*)::int as n from drawdown_payment where drawdown_id = $1 and amount_paid > 0', [row.id]);
      if (paid.n) throw rule('This drawdown has payments received against it and cannot be deleted');
    },
    fields: [
      select('scope_kind', 'Applies to', [['account', 'One account'], ['strategy', 'Every account of a strategy']], { required: true }),
      { name: 'scope_id', label: 'Account or strategy', type: 'integer', required: true },
      date('date', 'Drawdown date', { required: true }), date('notice_date', 'Notice date'),
      dec('pct', 'Percentage of commitment', { required: true }),
      select('purpose', 'Purpose', [['investment', 'Investment'], ['fees', 'Fees'], ['penalty', 'Penalty']], { default: 'investment' }),
    ],
  },
  {
    name: 'drawdown-payments', table: 'drawdown_payment', label: 'Drawdown payment', group: 'Clients', hidden: true, labelField: 'amount_due', defaultSort: 'id',
    async beforeSave(db, data, { existing }) {
      const row = merged(data, existing);
      if (!D(row.amount_due).gt(0)) throw invalid('amount_due', 'Must be greater than zero');
      if (D(row.amount_paid).lt(0)) throw invalid('amount_paid', 'Cannot be negative');
      if (D(row.amount_paid).gt(row.amount_due)) throw invalid('amount_paid', 'Cannot be more than the amount due');
    },
    async beforeDelete(db, row) {
      if (D(row.amount_paid).gt(0)) throw rule('Money has been received against this drawdown payment, so it cannot be deleted');
    },
    fields: [
      ref('drawdown_id', 'Drawdown', 'drawdowns', { required: true }), accountRef,
      dec('amount_due', 'Amount due', { required: true }), dec('amount_paid', 'Amount received', { default: '0' }), date('paid_date', 'Last received on'),
    ],
  },
  {
    name: 'held-away-assets', table: 'held_away_asset', label: 'Held-away asset', group: 'Clients', labelField: 'description', searchFields: ['description', 'institution'],
    fields: [
      ref('owner_id', 'Owner', 'owners', { required: true }), text('description', 'Description', { required: true }),
      ref('asset_class_id', 'Asset class', 'asset-classes'), text('institution', 'Held with'),
      dec('value', 'Value', { required: true }), date('as_of', 'As of', { required: true }),
    ],
  },
];
