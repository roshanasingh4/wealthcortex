-- Firm structure, counterparties and calendars.

create table firm (
  /*id*/,
  name text not null,
  short_name text,
  registration_no text,
  tax_id text,
  address text,
  base_currency text not null default 'INR',
  processing_date date,
  /*audit*/
);

create table branch (
  /*id*/,
  firm_id bigint references firm (id),
  code text not null unique,
  name text not null,
  city text,
  state text,
  address text,
  active boolean not null default true,
  /*audit*/
);

create table staff (
  /*id*/,
  branch_id bigint references branch (id),
  code text not null unique,
  name text not null,
  role text not null default 'operations' check (role in ('fund_manager','relationship_manager','advisor','dealer','operations','compliance')),
  email text,
  phone text,
  start_date date,
  end_date date,
  active boolean not null default true,
  ext_refs jsonb not null default '{}',
  /*audit*/
);

create table distributor (
  /*id*/,
  code text not null unique,
  name text not null,
  registration_code text,
  tax_id text,
  contact_person text,
  email text,
  phone text,
  address text,
  default_share_pct numeric(12,6) not null default 0,
  active boolean not null default true,
  ext_refs jsonb not null default '{}',
  /*audit*/, /*approval*/
);

create table strategy (
  /*id*/,
  code text not null unique,
  name text not null,
  fund_manager_id bigint references staff (id),
  approach text,
  kind text not null default 'pms' check (kind in ('pms','aif','advisory','held_away')),
  start_date date,
  close_date date,
  min_investment numeric(20,4),
  min_additional numeric(20,4),
  min_redemption numeric(20,4),
  benchmark_id bigint,
  notes text,
  active boolean not null default true,
  ext_refs jsonb not null default '{}',
  /*audit*/
);

create table pool (
  /*id*/,
  code text not null unique,
  name text not null,
  strategy_id bigint references strategy (id),
  active boolean not null default true,
  /*audit*/
);

create table exchange (
  /*id*/,
  code text not null unique,
  name text not null,
  /*audit*/
);

create table broker (
  /*id*/,
  code text not null unique,
  name text not null,
  tax_id text,
  registration_no text,
  default_brokerage_pct numeric(12,6) not null default 0,
  active boolean not null default true,
  ext_refs jsonb not null default '{}',
  /*audit*/
);

create table broker_exchange (
  /*id*/,
  broker_id bigint not null references broker (id) on delete cascade,
  exchange_id bigint not null references exchange (id),
  registration_no text,
  clearing_id text,
  /*audit*/,
  unique (broker_id, exchange_id)
);

create table custodian (
  /*id*/,
  code text not null unique,
  name text not null,
  depository text check (depository in ('NSDL','CDSL') or depository is null),
  participant_id text,
  contact_person text,
  email text,
  phone text,
  active boolean not null default true,
  /*audit*/
);

create table bank (
  /*id*/,
  code text not null unique,
  name text not null,
  branch_name text,
  ifsc text,
  active boolean not null default true,
  /*audit*/
);

create table counterparty (
  /*id*/,
  code text not null unique,
  name text not null,
  active boolean not null default true,
  /*audit*/
);

create table holiday (
  /*id*/,
  exchange_id bigint references exchange (id),
  date date not null,
  description text not null,
  /*audit*/
);
create unique index holiday_key on holiday (coalesce(exchange_id, 0), date);

create table settlement_calendar (
  /*id*/,
  exchange_id bigint not null references exchange (id),
  trade_date date not null,
  settlement_date date not null,
  /*audit*/,
  unique (exchange_id, trade_date)
);
