-- Fees and billing: templates, slabs, assignments, accruals, bill runs, invoices, credit notes, high-water marks.

-- Transaction types the fee module posts that the core set does not have.
-- FEE_TAX: GST charged on a fee invoice (an expense of the portfolio, ledger OTHER_EXPENSE).
-- ENTRY_LOAD / EXIT_LOAD: loads on deposits and withdrawals (ledger OTHER_EXPENSE).
-- FEE_CREDIT: money returned by a credit note (ledger OTHER_INCOME).
insert into txn_type (code, name, family, qty_effect, cash_effect, capital_treatment, lot_action, income_kind, expense_kind, needs_security, manual_entry, sort_order) values
  ('FEE_TAX',    'GST on fees',     'fee', 0, -1, 'cash', 'none', null,    'other', false, false, 82),
  ('ENTRY_LOAD', 'Entry load',      'fee', 0, -1, 'cash', 'none', null,    'other', false, false, 84),
  ('EXIT_LOAD',  'Exit load',       'fee', 0, -1, 'cash', 'none', null,    'other', false, false, 86),
  ('FEE_CREDIT', 'Fee credit note', 'fee', 0,  1, 'cash', 'none', 'other', null,    false, false, 88)
on conflict (code) do nothing;

insert into parameter (category, key, value, data_type, description) values
  ('Fees', 'fees_block_on_insufficient_cash', 'false', 'boolean', 'Refuse to post a fee run when an account does not hold enough cash for its invoice'),
  ('Fees', 'fees_accrual_in_valuation', 'true', 'boolean', 'Show accrued management fees as expenses payable in valuations')
on conflict (key) do nothing;

create table fee_template (
  /*id*/,
  name text not null,
  description text,
  valid_from date not null default '1900-01-01',
  valuation_basis text not null default 'average_daily' check (valuation_basis in ('average_daily','period_end','period_start','average_month_end')),
  rate_level text not null default 'portfolio' check (rate_level in ('portfolio','asset_class')),
  frequency text not null default 'quarterly' check (frequency in ('monthly','quarterly','half_yearly','annual')),
  charge_at text not null default 'end' check (charge_at in ('end','begin')),
  slab_mode text not null default 'stepped' check (slab_mode in ('stepped','flat')),
  min_annual numeric(20,4) not null default 0 check (min_annual >= 0),
  fixed_annual numeric(20,4) not null default 0 check (fixed_annual >= 0),
  tax_rate_pct numeric(12,6) not null default 18 check (tax_rate_pct >= 0),
  day_basis text not null default '365' check (day_basis in ('365','actual')),
  active boolean not null default true,
  /*audit*/, /*approval*/
);
create unique index fee_template_name_key on fee_template (lower(name), valid_from);

create table fee_slab (
  /*id*/,
  fee_template_id bigint not null references fee_template (id) on delete cascade,
  component text not null check (component in ('management','performance','entry_load','exit_load')),
  asset_class_id bigint references asset_class (id),
  -- management: value of the basis; performance: excess return in percent; entry_load: deposit amount;
  -- exit_load: days the money was held
  from_value numeric(24,6) not null default 0 check (from_value >= 0),
  to_value numeric(24,6),
  rate_pct numeric(12,6) not null check (rate_pct >= 0),
  distributor_share_pct numeric(12,6) check (distributor_share_pct is null or (distributor_share_pct >= 0 and distributor_share_pct <= 100)),
  /*audit*/,
  check (to_value is null or to_value > from_value)
);
create index fee_slab_template_idx on fee_slab (fee_template_id, component, from_value);

create table performance_fee_terms (
  /*id*/,
  fee_template_id bigint not null unique references fee_template (id) on delete cascade,
  hurdle_rate_pct numeric(12,6) not null default 0,
  hurdle_type text not null default 'none' check (hurdle_type in ('fixed','benchmark','none')),
  benchmark_id bigint references benchmark (id),
  high_water_mark boolean not null default true,
  hwm_reset text not null default 'on_charge' check (hwm_reset in ('on_charge','never')),
  charge_frequency text not null default 'annual' check (charge_frequency in ('annual','quarterly','on_anniversary')),
  catch_up boolean not null default false,
  before_expenses boolean not null default false,
  first_charge_after_months integer not null default 0 check (first_charge_after_months >= 0),
  partial_withdrawal text not null default 'crystallize_proportionally' check (partial_withdrawal in ('crystallize_proportionally','none')),
  /*audit*/
);

create table account_fee_assignment (
  /*id*/,
  account_id bigint not null references account (id),
  fee_template_id bigint not null references fee_template (id),
  valid_from date not null,
  /*audit*/,
  unique (account_id, valid_from)
);

create table fee_run (
  /*id*/,
  period_from date not null,
  period_to date not null,
  components text[] not null,
  scope_kind text not null default 'firm',
  scope_id bigint,
  scope_label text,
  status text not null default 'draft' check (status in ('draft','approved','posted','cancelled')),
  account_count integer not null default 0,
  subtotal numeric(20,4) not null default 0,
  tax numeric(20,4) not null default 0,
  total numeric(20,4) not null default 0,
  distributor_share numeric(20,4) not null default 0,
  warnings jsonb not null default '[]',
  approved_by bigint,
  approved_at timestamptz,
  posted_by bigint,
  posted_at timestamptz,
  cancelled_by bigint,
  cancelled_at timestamptz,
  cancel_reason text,
  /*audit*/,
  check (period_to >= period_from)
);

create table fee_number_sequence (
  kind text not null,
  financial_year text not null,
  last_number integer not null default 0,
  primary key (kind, financial_year)
);

create table invoice (
  /*id*/,
  fee_run_id bigint not null references fee_run (id),
  account_id bigint not null references account (id),
  fee_template_id bigint references fee_template (id),
  number text not null unique,
  period_from date not null,
  period_to date not null,
  invoice_date date not null,
  status text not null default 'draft' check (status in ('draft','approved','posted','cancelled')),
  subtotal numeric(20,4) not null default 0,
  tax_rate_pct numeric(12,6) not null default 0,
  tax numeric(20,4) not null default 0,
  total numeric(20,4) not null default 0,
  posted_txn_ids jsonb not null default '[]',
  posted_at timestamptz,
  distributor_id bigint references distributor (id),
  distributor_share numeric(20,4) not null default 0,
  credited numeric(20,4) not null default 0,
  detail jsonb not null default '{}',
  /*audit*/
);
create index invoice_account_idx on invoice (account_id, period_to);
create index invoice_run_idx on invoice (fee_run_id);

create table invoice_line (
  /*id*/,
  invoice_id bigint not null references invoice (id) on delete cascade,
  component text not null check (component in ('management','performance','entry_load','exit_load')),
  description text not null,
  basis_amount numeric(20,4),
  rate_pct numeric(12,6),
  days integer,
  amount numeric(20,4) not null,
  distributor_share numeric(20,4) not null default 0,
  detail jsonb not null default '{}',
  sort_order integer not null default 0,
  /*audit*/
);
create index invoice_line_invoice_idx on invoice_line (invoice_id, sort_order);

create table credit_note (
  /*id*/,
  invoice_id bigint not null references invoice (id),
  number text not null unique,
  date date not null,
  amount numeric(20,4) not null check (amount > 0),
  tax numeric(20,4) not null default 0,
  total numeric(20,4) not null,
  reason text not null,
  posted_txn_id bigint references txn (id),
  /*audit*/
);
create index credit_note_invoice_idx on credit_note (invoice_id);

create table fee_accrual (
  /*id*/,
  account_id bigint not null references account (id),
  date date not null,
  component text not null default 'management' check (component in ('management','performance','entry_load','exit_load')),
  amount numeric(20,4) not null,
  fee_template_id bigint references fee_template (id),
  basis_amount numeric(20,4),
  -- the income_accrual row (kind 'expense') that shows this accrual as a payable in valuations
  income_accrual_id bigint references income_accrual (id) on delete set null,
  /*audit*/,
  unique (account_id, date, component)
);

-- value_per_unit is the level of the account's time-weighted unit value (100 at inception) that the
-- portfolio has to exceed before a performance fee is charged again.
create table high_water_mark (
  /*id*/,
  account_id bigint not null references account (id),
  date date not null,
  value_per_unit numeric(24,10) not null,
  fees_charged numeric(20,4) not null default 0,
  invoice_id bigint references invoice (id),
  note text,
  /*audit*/
);
create index high_water_mark_account_idx on high_water_mark (account_id, date, id);

alter table account add constraint account_fee_template_fk foreign key (fee_template_id) references fee_template (id);
