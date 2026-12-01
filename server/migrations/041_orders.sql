-- Orders, blocks, deals, allocations and systematic plans.

create table order_reason (
  /*id*/,
  code text not null unique,
  name text not null,
  sort_order integer not null default 0,
  active boolean not null default true,
  /*audit*/
);
comment on table order_reason is 'reference';
insert into order_reason (code, name, sort_order) values
  ('REBALANCE', 'Rebalancing', 10), ('CLIENT', 'Client instruction', 20), ('MODEL_CHANGE', 'Model change', 30), ('CASH_RAISE', 'Cash raising', 40),
  ('DEPLOY', 'Subscription deployment', 50), ('REDEEM', 'Redemption', 60), ('OTHER', 'Other', 90);

create table order_block (
  /*id*/,
  security_id bigint not null references security (id),
  side text not null check (side in ('buy','sell')),
  broker_id bigint references broker (id),
  exchange_id bigint references exchange (id),
  order_type text not null default 'market' check (order_type in ('market','limit')),
  limit_price numeric(20,6),
  -- quantity blocks carry a quantity; amount blocks (fund orders placed for an amount) carry an amount
  basis text not null default 'quantity' check (basis in ('quantity','amount')),
  total_quantity numeric(24,6) not null default 0,
  filled_quantity numeric(24,6) not null default 0,
  total_amount numeric(20,4) not null default 0,
  filled_amount numeric(20,4) not null default 0,
  status text not null default 'open' check (status in ('open','sent','part_filled','filled','cancelled')),
  sent_at timestamptz,
  sent_by bigint,
  note text,
  /*audit*/
);
create index order_block_status_idx on order_block (status);

create table trade_order (
  /*id*/,
  account_id bigint not null references account (id),
  security_id bigint not null references security (id),
  side text not null check (side in ('buy','sell')),
  quantity numeric(24,6),
  amount numeric(20,4),
  order_type text not null default 'market' check (order_type in ('market','limit')),
  limit_price numeric(20,6),
  reason_id bigint references order_reason (id),
  note text,
  batch_id bigint,
  source text not null default 'manual' check (source in ('manual','rebalance','plan')),
  source_ref text,
  order_date date not null,
  status text not null default 'draft' check (status in ('draft','verified','blocked','sent','part_filled','filled','cancelled','rejected')),
  check_result jsonb not null default '{}',
  est_price numeric(20,6),
  est_value numeric(20,4),
  block_id bigint references order_block (id),
  filled_quantity numeric(24,6) not null default 0,
  filled_amount numeric(20,4) not null default 0,
  avg_price numeric(20,6),
  verified_by bigint,
  verified_at timestamptz,
  override_by bigint,
  override_at timestamptz,
  override_reason text,
  cancel_reason text,
  /*audit*/,
  check (quantity is not null or amount is not null)
);
create index trade_order_account_idx on trade_order (account_id, status);
create index trade_order_security_idx on trade_order (security_id, status);
create index trade_order_block_idx on trade_order (block_id);
create index trade_order_batch_idx on trade_order (batch_id);
create sequence trade_order_batch_seq;

create table deal (
  /*id*/,
  order_block_id bigint not null references order_block (id),
  trade_date date not null,
  settle_date date,
  quantity numeric(24,6) not null,
  price numeric(20,6) not null,
  brokerage numeric(20,4) not null default 0,
  taxes numeric(20,4) not null default 0,
  other_charges numeric(20,4) not null default 0,
  deal_ref text,
  status text not null default 'entered' check (status in ('entered','allocated','posted','cancelled')),
  cancel_reason text,
  posted_at timestamptz,
  posted_by bigint,
  /*audit*/
);
create index deal_block_idx on deal (order_block_id);

create table deal_allocation (
  /*id*/,
  deal_id bigint not null references deal (id) on delete cascade,
  trade_order_id bigint not null references trade_order (id),
  account_id bigint not null references account (id),
  quantity numeric(24,6) not null,
  price numeric(20,6) not null,
  brokerage numeric(20,4) not null default 0,
  taxes numeric(20,4) not null default 0,
  other_charges numeric(20,4) not null default 0,
  txn_id bigint references txn (id),
  /*audit*/
);
create index deal_allocation_deal_idx on deal_allocation (deal_id);
create index deal_allocation_order_idx on deal_allocation (trade_order_id);

create table systematic_plan (
  /*id*/,
  account_id bigint not null references account (id),
  kind text not null check (kind in ('sip','swp','stp')),
  security_id bigint not null references security (id),
  target_security_id bigint references security (id),
  amount numeric(20,4) not null check (amount > 0),
  frequency text not null default 'monthly' check (frequency in ('monthly','quarterly','weekly')),
  day_of_month integer check (day_of_month between 1 and 31 or day_of_month is null),
  start_date date not null,
  end_date date,
  status text not null default 'active' check (status in ('active','paused','completed')),
  next_run_date date,
  last_run_date date,
  note text,
  /*audit*/
);
create index systematic_plan_due_idx on systematic_plan (status, next_run_date);

insert into parameter (category, key, value, data_type, description) values
  ('Trading', 'order_est_charges_pct', '0.25', 'decimal', 'Brokerage and taxes assumed, as a percent of order value, when checking cash before a trade')
on conflict (key) do nothing;
