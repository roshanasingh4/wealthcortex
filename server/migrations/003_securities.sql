-- Security master, classification, prices and benchmarks.

create table asset_class (
  /*id*/,
  code text not null unique,
  name text not null,
  sort_order integer not null default 0,
  /*audit*/
);

create table security_type (
  /*id*/,
  asset_class_id bigint not null references asset_class (id),
  code text not null unique,
  name text not null,
  family text not null check (family in ('equity','fund','debt','deposit','discounted','future','option','cash','other')),
  /*audit*/
);

create table security_subtype (
  /*id*/,
  security_type_id bigint not null references security_type (id),
  code text not null unique,
  name text not null,
  -- equity-oriented instruments get the shorter long-term holding period
  equity_oriented boolean not null default false,
  /*audit*/
);

create table issuer (
  /*id*/,
  code text not null unique,
  name text not null,
  kind text not null default 'company' check (kind in ('company','fund_house','government','bank','other')),
  /*audit*/
);

create table registrar (
  /*id*/,
  code text not null unique,
  name text not null,
  /*audit*/
);

create table security (
  /*id*/,
  code text not null unique,
  name text not null,
  isin text,
  security_type_id bigint not null references security_type (id),
  security_subtype_id bigint references security_subtype (id),
  issuer_id bigint references issuer (id),
  registrar_id bigint references registrar (id),
  exchange_id bigint references exchange (id),
  face_value numeric(20,6),
  lot_size numeric(24,6) not null default 1,
  currency text not null default 'INR',
  sector text,
  market_cap_bucket text,
  active boolean not null default true,
  -- debt and deposits
  coupon_rate numeric(12,6),
  coupon_frequency integer check (coupon_frequency in (0, 1, 2, 4, 12) or coupon_frequency is null),
  day_count text check (day_count in ('ACT/365','ACT/360','30/360','ACT/ACT') or day_count is null),
  issue_date date,
  maturity_date date,
  redemption_value numeric(20,6),
  -- derivatives
  underlying_id bigint references security (id),
  derivative_kind text check (derivative_kind in ('future','call','put') or derivative_kind is null),
  expiry_date date,
  strike numeric(20,6),
  multiplier numeric(24,6),
  -- funds
  fund_plan text,
  fund_option text check (fund_option in ('growth','payout','reinvest') or fund_option is null),
  ext_refs jsonb not null default '{}',
  /*audit*/, /*approval*/
);
create index security_isin_idx on security (isin);
create index security_name_idx on security (lower(name));

create table debt_schedule (
  /*id*/,
  security_id bigint not null references security (id) on delete cascade,
  date date not null,
  kind text not null check (kind in ('coupon','call','put','principal')),
  amount numeric(20,6),
  rate numeric(12,6),
  /*audit*/
);
create index debt_schedule_idx on debt_schedule (security_id, date);

create table dimension (
  /*id*/,
  code text not null unique,
  name text not null,
  /*audit*/
);

create table dimension_value (
  /*id*/,
  dimension_id bigint not null references dimension (id) on delete cascade,
  code text not null,
  name text not null,
  parent_id bigint references dimension_value (id),
  /*audit*/,
  unique (dimension_id, code)
);

create table security_dimension_value (
  /*id*/,
  security_id bigint not null references security (id) on delete cascade,
  dimension_id bigint not null references dimension (id),
  dimension_value_id bigint not null references dimension_value (id),
  valid_from date not null default '1900-01-01',
  /*audit*/,
  unique (security_id, dimension_id, valid_from)
);

create table rating_agency (
  /*id*/,
  code text not null unique,
  name text not null,
  /*audit*/
);

create table rating_grade (
  /*id*/,
  rating_agency_id bigint not null references rating_agency (id) on delete cascade,
  grade text not null,
  rank integer not null,
  /*audit*/,
  unique (rating_agency_id, grade)
);

create table security_rating (
  /*id*/,
  security_id bigint not null references security (id) on delete cascade,
  rating_grade_id bigint not null references rating_grade (id),
  valid_from date not null,
  /*audit*/
);

create table price (
  /*id*/,
  security_id bigint not null references security (id),
  date date not null,
  source text not null default 'manual',
  close numeric(20,6) not null,
  settle numeric(20,6),
  /*audit*/,
  unique (security_id, date, source)
);
create index price_lookup_idx on price (security_id, date desc);

create table fx_rate (
  /*id*/,
  from_ccy text not null,
  to_ccy text not null,
  date date not null,
  rate numeric(20,8) not null,
  /*audit*/,
  unique (from_ccy, to_ccy, date)
);

create table benchmark (
  /*id*/,
  code text not null unique,
  name text not null,
  kind text not null default 'index' check (kind in ('index','blend')),
  /*audit*/
);

create table benchmark_component (
  /*id*/,
  benchmark_id bigint not null references benchmark (id) on delete cascade,
  component_id bigint not null references benchmark (id),
  weight numeric(12,6) not null,
  valid_from date not null default '1900-01-01',
  /*audit*/
);

create table benchmark_value (
  /*id*/,
  benchmark_id bigint not null references benchmark (id) on delete cascade,
  date date not null,
  value numeric(20,6) not null,
  /*audit*/,
  unique (benchmark_id, date)
);

alter table strategy add constraint strategy_benchmark_fk foreign key (benchmark_id) references benchmark (id);

insert into asset_class (code, name, sort_order) values
  ('EQ', 'Equity', 10), ('FI', 'Fixed income', 20), ('HY', 'Hybrid', 30), ('ALT', 'Alternatives', 40),
  ('CMD', 'Commodities', 50), ('RE', 'Real estate', 60), ('CASH', 'Cash and equivalents', 70), ('OTH', 'Other assets', 80);

insert into security_type (asset_class_id, code, name, family)
select ac.id, v.code, v.name, v.family from (values
  ('EQ', 'SHARE', 'Shares', 'equity'),
  ('EQ', 'MF_EQ', 'Equity mutual funds', 'fund'),
  ('FI', 'MF_DEBT', 'Debt mutual funds', 'fund'),
  ('HY', 'MF_HYB', 'Hybrid mutual funds', 'fund'),
  ('FI', 'BOND', 'Bonds and debentures', 'debt'),
  ('FI', 'FD', 'Fixed deposits', 'deposit'),
  ('FI', 'MMD', 'Money market (discounted)', 'discounted'),
  ('FI', 'MLD', 'Market linked debentures', 'debt'),
  ('EQ', 'FUT', 'Futures', 'future'),
  ('EQ', 'OPT', 'Options', 'option'),
  ('ALT', 'AIF', 'Alternative fund units', 'fund'),
  ('CMD', 'GOLD', 'Gold', 'other'),
  ('CASH', 'CASH', 'Cash', 'cash'),
  ('OTH', 'OTHER', 'Other assets', 'other')
) as v(ac, code, name, family) join asset_class ac on ac.code = v.ac;

insert into security_subtype (security_type_id, code, name, equity_oriented)
select st.id, v.code, v.name, v.eq from (values
  ('SHARE', 'EQ_LISTED', 'Listed equity', true),
  ('SHARE', 'EQ_PREF', 'Preference shares', false),
  ('SHARE', 'EQ_ETF', 'Equity ETF', true),
  ('SHARE', 'EQ_UNLISTED', 'Unlisted equity', false),
  ('MF_EQ', 'MF_EQ_OPEN', 'Open-ended equity fund', true),
  ('MF_DEBT', 'MF_DEBT_OPEN', 'Open-ended debt fund', false),
  ('MF_DEBT', 'MF_LIQUID', 'Liquid fund', false),
  ('MF_HYB', 'MF_HYB_OPEN', 'Open-ended hybrid fund', false),
  ('BOND', 'BOND_CORP', 'Corporate bond', false),
  ('BOND', 'BOND_GSEC', 'Government security', false),
  ('BOND', 'BOND_TAXFREE', 'Tax-free bond', false),
  ('FD', 'FD_BANK', 'Bank deposit', false),
  ('FD', 'FD_CORP', 'Corporate deposit', false),
  ('MMD', 'MMD_TBILL', 'Treasury bill', false),
  ('MMD', 'MMD_CP', 'Commercial paper', false),
  ('MMD', 'MMD_CD', 'Certificate of deposit', false),
  ('MLD', 'MLD_STD', 'Market linked debenture', false),
  ('FUT', 'FUT_STOCK', 'Stock future', false),
  ('FUT', 'FUT_INDEX', 'Index future', false),
  ('OPT', 'OPT_STOCK', 'Stock option', false),
  ('OPT', 'OPT_INDEX', 'Index option', false),
  ('AIF', 'AIF_UNIT', 'AIF units', false),
  ('GOLD', 'GOLD_SGB', 'Sovereign gold bond', false),
  ('GOLD', 'GOLD_ETF', 'Gold ETF', false),
  ('CASH', 'CASH_BANK', 'Bank balance', false),
  ('OTHER', 'OTHER_MISC', 'Miscellaneous asset', false)
) as v(st, code, name, eq) join security_type st on st.code = v.st;

comment on table asset_class is 'reference';
comment on table security_type is 'reference';
comment on table security_subtype is 'reference';
