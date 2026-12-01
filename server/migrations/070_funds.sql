-- Fund accounting: the unit layer on top of a fund account (a strategy whose assets sit in one account).
-- Units, NAV per unit, subscriptions and redemptions, transfers and distributions.

insert into parameter (category, key, value, data_type, description) values
  ('Funds', 'funds_nav_maker_checker', 'true', 'boolean', 'A NAV must be published by a different user from the one who computed the draft')
on conflict (key) do nothing;

create table fund (
  /*id*/,
  strategy_id bigint not null unique references strategy (id),
  fund_account_id bigint not null unique references account (id),
  name text not null,
  unit_face_value numeric(20,4) not null default 10 check (unit_face_value > 0),
  unit_precision integer not null default 4 check (unit_precision between 0 and 6),
  unit_rounding text not null default 'half_up' check (unit_rounding in ('half_up','down')),
  nav_frequency text not null default 'daily' check (nav_frequency in ('daily','weekly','monthly')),
  launch_date date,
  classes_enabled boolean not null default false,
  status text not null default 'active' check (status in ('active','closed')),
  /*audit*/
);

create table fund_class (
  /*id*/,
  fund_id bigint not null references fund (id) on delete cascade,
  code text not null,
  name text not null,
  management_fee_pct numeric(12,6) not null default 0 check (management_fee_pct >= 0),
  -- shared: the class bears the fund's expenses in proportion to its assets only.
  -- class_fee: the difference between this class's fee rate and the fund's average is charged to the class.
  expense_treatment text not null default 'class_fee' check (expense_treatment in ('shared','class_fee')),
  active boolean not null default true,
  /*audit*/,
  unique (fund_id, code)
);

create table fund_nav (
  /*id*/,
  fund_id bigint not null references fund (id),
  fund_class_id bigint references fund_class (id),
  date date not null,
  -- net assets and units before the day's subscriptions and redemptions are dealt
  net_assets numeric(20,4) not null,
  units_outstanding numeric(24,6) not null,
  nav_per_unit numeric(20,6) not null,
  status text not null default 'draft' check (status in ('draft','published','superseded')),
  published_by bigint,
  published_at timestamptz,
  supersedes_id bigint references fund_nav (id),
  supersede_reason text,
  detail jsonb not null default '{}',
  /*audit*/
);
-- One live NAV per fund, class and date. Superseded rows are kept as history.
create unique index fund_nav_key on fund_nav (fund_id, coalesce(fund_class_id, 0), date) where status <> 'superseded';
create index fund_nav_fund_idx on fund_nav (fund_id, date);

create table fund_unit_txn (
  /*id*/,
  fund_id bigint not null references fund (id),
  fund_class_id bigint references fund_class (id),
  investor_account_id bigint not null references account (id),
  date date not null,
  kind text not null check (kind in ('subscription','redemption','transfer_in','transfer_out','distribution_reinvest')),
  -- subscription: money received. redemption: gross value of the units (units x NAV) once allotted.
  amount numeric(20,4),
  -- a redemption may be asked for in units or as an amount; the one given is kept until allotment
  requested_units numeric(24,6),
  nav_date date,
  nav_per_unit numeric(20,6),
  units numeric(24,6),
  entry_load numeric(20,4) not null default 0 check (entry_load >= 0),
  exit_load numeric(20,4) not null default 0 check (exit_load >= 0),
  exit_load_pct numeric(12,6) not null default 0 check (exit_load_pct >= 0),
  -- money paid to the investor on a redemption
  proceeds numeric(20,4),
  -- cost of the units leaving (average cost), set when a redemption or transfer is allotted
  cost numeric(20,4),
  drawdown_payment_id bigint references drawdown_payment (id),
  cash_txn_id bigint references txn (id),
  pair_id bigint references fund_unit_txn (id),
  fund_distribution_id bigint,
  status text not null default 'pending' check (status in ('pending','allotted','cancelled')),
  cancel_reason text,
  narration text,
  /*audit*/
);
create index fund_unit_txn_fund_idx on fund_unit_txn (fund_id, date, id);
create index fund_unit_txn_investor_idx on fund_unit_txn (investor_account_id, fund_id);

create table fund_distribution (
  /*id*/,
  fund_id bigint not null references fund (id),
  fund_class_id bigint references fund_class (id),
  record_date date not null,
  payment_date date not null,
  kind text not null default 'income' check (kind in ('income','capital')),
  amount_per_unit numeric(20,6) not null check (amount_per_unit > 0),
  tds_rate numeric(12,6) not null default 0 check (tds_rate >= 0 and tds_rate <= 100),
  status text not null default 'declared' check (status in ('declared','paid','cancelled')),
  total_units numeric(24,6),
  total_gross numeric(20,4),
  total_tds numeric(20,4),
  total_net numeric(20,4),
  paid_by bigint,
  paid_at timestamptz,
  notes text,
  /*audit*/,
  check (payment_date >= record_date)
);

create table fund_distribution_payout (
  /*id*/,
  fund_distribution_id bigint not null references fund_distribution (id) on delete cascade,
  investor_account_id bigint not null references account (id),
  fund_class_id bigint references fund_class (id),
  units numeric(24,6) not null,
  gross numeric(20,4) not null,
  tds numeric(20,4) not null,
  net numeric(20,4) not null,
  /*audit*/,
  unique (fund_distribution_id, investor_account_id, fund_class_id)
);
