-- Model portfolios, allocation preferences and rebalancing runs.

create table model (
  /*id*/,
  code text not null unique,
  name text not null,
  strategy_id bigint references strategy (id),
  kind text not null default 'static' check (kind in ('static','dynamic')),
  benchmark_id bigint references benchmark (id),
  notes text,
  active boolean not null default true,
  /*audit*/, /*approval*/
);

create table model_version (
  /*id*/,
  model_id bigint not null references model (id) on delete cascade,
  effective_date date not null,
  note text,
  /*audit*/,
  unique (model_id, effective_date)
);

create table model_line (
  /*id*/,
  model_version_id bigint not null references model_version (id) on delete cascade,
  line_kind text not null default 'security' check (line_kind in ('security','asset_class','sector','cash')),
  security_id bigint references security (id),
  asset_class_id bigint references asset_class (id),
  sector text,
  weight_pct numeric(12,6) not null check (weight_pct >= 0 and weight_pct <= 100),
  min_pct numeric(12,6),
  max_pct numeric(12,6),
  /*audit*/
);
create index model_line_version_idx on model_line (model_version_id);

create table model_assignment (
  /*id*/,
  model_id bigint not null references model (id) on delete cascade,
  scope_kind text not null check (scope_kind in ('account','strategy','family_group')),
  scope_id bigint not null,
  valid_from date not null,
  /*audit*/
);
create index model_assignment_scope_idx on model_assignment (scope_kind, scope_id);

create table allocation_preference (
  /*id*/,
  name text not null,
  notes text,
  active boolean not null default true,
  /*audit*/
);

create table allocation_preference_line (
  /*id*/,
  allocation_preference_id bigint not null references allocation_preference (id) on delete cascade,
  asset_class_id bigint not null references asset_class (id),
  target_pct numeric(12,6) not null check (target_pct >= 0 and target_pct <= 100),
  min_pct numeric(12,6),
  max_pct numeric(12,6),
  /*audit*/,
  unique (allocation_preference_id, asset_class_id)
);

create table allocation_preference_assignment (
  /*id*/,
  allocation_preference_id bigint not null references allocation_preference (id) on delete cascade,
  scope_kind text not null check (scope_kind in ('account','strategy','family_group')),
  scope_id bigint not null,
  valid_from date not null,
  /*audit*/
);

create table rebalance_run (
  /*id*/,
  kind text not null default 'rebalance' check (kind in ('rebalance','raise_cash','swap','deploy_cash')),
  params jsonb not null default '{}',
  scope_kind text not null default 'firm',
  scope_id bigint,
  as_of date not null,
  status text not null default 'draft' check (status in ('draft','orders_created','discarded')),
  summary jsonb not null default '{}',
  batch_id bigint,
  /*audit*/
);

create table rebalance_proposal (
  /*id*/,
  run_id bigint not null references rebalance_run (id) on delete cascade,
  account_id bigint not null references account (id),
  security_id bigint references security (id),
  label text,
  current_qty numeric(24,6),
  current_value numeric(20,4),
  current_pct numeric(12,6),
  target_pct numeric(12,6),
  target_value numeric(20,4),
  drift_pct numeric(12,6),
  price numeric(20,6),
  trade_side text check (trade_side in ('buy','sell') or trade_side is null),
  trade_qty numeric(24,6),
  trade_value numeric(20,4),
  post_pct numeric(12,6),
  note text,
  skipped_reason text,
  order_id bigint,
  /*audit*/
);
create index rebalance_proposal_run_idx on rebalance_proposal (run_id, account_id);
