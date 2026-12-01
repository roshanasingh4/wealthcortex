-- Client hierarchy: family group -> owner -> account, and everything hanging off an account.

create table family_group (
  /*id*/,
  code text not null unique,
  name text not null,
  contact_name text,
  relationship_manager_id bigint references staff (id),
  advisor_id bigint references staff (id),
  branch_id bigint references branch (id),
  email text,
  phone text,
  address text,
  city text,
  state text,
  postal_code text,
  contact_preference text check (contact_preference in ('email','phone','post') or contact_preference is null),
  share_reports_with_rm boolean not null default true,
  share_reports_with_advisor boolean not null default false,
  ext_refs jsonb not null default '{}',
  /*audit*/, /*approval*/
);

create table owner (
  /*id*/,
  family_group_id bigint not null references family_group (id),
  code text not null unique,
  name text not null,
  kind text not null default 'individual' check (kind in ('individual','huf','company','trust','partnership','other')),
  tax_id text,
  date_of_birth date,
  email text,
  phone text,
  is_head_of_family boolean not null default false,
  ext_refs jsonb not null default '{}',
  /*audit*/, /*approval*/
);
create index owner_group_idx on owner (family_group_id);


create table account (
  /*id*/,
  owner_id bigint not null references owner (id),
  code text not null unique,
  name text not null,
  strategy_id bigint references strategy (id),
  pool_id bigint references pool (id),
  service_type text not null default 'discretionary'
    check (service_type in ('discretionary','non_discretionary','advisory','execution_only','held_away','fund_account','fund_investor','co_investment')),
  account_kind text not null default 'separate' check (account_kind in ('separate','pool')),
  holding_mode text not null default 'single' check (holding_mode in ('single','joint','anyone_or_survivor')),
  status text not null default 'pending' check (status in ('pending','active','suspended','closed')),
  inception_date date,
  performance_start_date date,
  closed_date date,
  taxable boolean not null default true,
  residency text not null default 'resident' check (residency in ('resident','nri','foreign')),
  lot_method text not null default 'fifo' check (lot_method in ('fifo','lifo','average','highest_cost')),
  default_capital_treatment text not null default 'cash' check (default_capital_treatment in ('cash','capital')),
  distributor_id bigint references distributor (id),
  distributor_share_pct numeric(12,6),
  fee_template_id bigint,
  risk_profile text check (risk_profile in ('conservative','moderate','balanced','growth','aggressive') or risk_profile is null),
  investor_class text,
  occupation text,
  annual_income numeric(20,4),
  net_worth numeric(20,4),
  kyc_status text not null default 'pending' check (kyc_status in ('pending','verified','expired')),
  kyc_ref text,
  email text,
  phone text,
  address jsonb not null default '{}',
  mailing_address jsonb not null default '{}',
  share_reports_with_distributor boolean not null default false,
  notes text,
  ext_refs jsonb not null default '{}',
  /*audit*/, /*approval*/
);
create index account_owner_idx on account (owner_id);
create index account_strategy_idx on account (strategy_id);

create table account_holder (
  /*id*/,
  account_id bigint not null references account (id) on delete cascade,
  seq integer not null default 2,
  name text not null,
  tax_id text,
  date_of_birth date,
  relationship text,
  /*audit*/
);

create table account_nominee (
  /*id*/,
  account_id bigint not null references account (id) on delete cascade,
  name text not null,
  relationship text,
  share_pct numeric(12,6) not null default 100,
  guardian_name text,
  /*audit*/
);

create table account_bank (
  /*id*/,
  account_id bigint not null references account (id) on delete cascade,
  bank_id bigint not null references bank (id),
  account_no text not null,
  kind text not null default 'savings' check (kind in ('savings','current','nre','nro','collection','operating')),
  is_default boolean not null default false,
  /*audit*/
);

create table account_custody (
  /*id*/,
  account_id bigint not null references account (id) on delete cascade,
  custodian_id bigint not null references custodian (id),
  client_id text not null,
  is_default boolean not null default false,
  /*audit*/
);

create table account_broker (
  /*id*/,
  account_id bigint not null references account (id) on delete cascade,
  broker_id bigint not null references broker (id),
  client_code text,
  /*audit*/
);

create table account_benchmark (
  /*id*/,
  account_id bigint not null references account (id) on delete cascade,
  benchmark_id bigint not null references benchmark (id),
  asset_class_id bigint references asset_class (id),
  valid_from date not null default '1900-01-01',
  /*audit*/
);

create table account_status_history (
  /*id*/,
  account_id bigint not null references account (id) on delete cascade,
  status text not null,
  effective_date date not null,
  reason text,
  /*audit*/
);

create table account_document (
  /*id*/,
  account_id bigint not null references account (id) on delete cascade,
  kind text not null,
  file_name text not null,
  content_type text,
  content bytea,
  /*audit*/
);

create table client_list (
  /*id*/,
  name text not null,
  description text,
  owner_user_id bigint references app_user (id),
  shared boolean not null default true,
  /*audit*/
);

create table client_list_member (
  /*id*/,
  client_list_id bigint not null references client_list (id) on delete cascade,
  account_id bigint not null references account (id) on delete cascade,
  /*audit*/,
  unique (client_list_id, account_id)
);

create table commitment (
  /*id*/,
  account_id bigint not null references account (id),
  amount numeric(20,4) not null,
  date date not null,
  notes text,
  /*audit*/
);

create table drawdown (
  /*id*/,
  scope_kind text not null check (scope_kind in ('account','strategy')),
  scope_id bigint not null,
  date date not null,
  notice_date date,
  pct numeric(12,6) not null,
  purpose text not null default 'investment' check (purpose in ('investment','fees','penalty')),
  /*audit*/
);

create table drawdown_payment (
  /*id*/,
  drawdown_id bigint not null references drawdown (id) on delete cascade,
  account_id bigint not null references account (id),
  amount_due numeric(20,4) not null,
  amount_paid numeric(20,4) not null default 0,
  paid_date date,
  /*audit*/,
  unique (drawdown_id, account_id)
);

create table held_away_asset (
  /*id*/,
  owner_id bigint not null references owner (id),
  description text not null,
  asset_class_id bigint references asset_class (id),
  institution text,
  value numeric(20,4) not null,
  as_of date not null,
  /*audit*/
);
