-- Investment constraints and the breaches found when they are checked.

create table constraint_rule (
  /*id*/,
  scope_kind text not null default 'firm' check (scope_kind in ('account','family_group','strategy','firm')),
  scope_id bigint,
  kind text not null check (kind in ('no_buy','no_sell','max_security_pct','max_sector_pct','max_asset_class_pct','min_asset_class_pct',
    'max_issuer_pct','max_positions','min_cash_pct','min_cash_amount','freeze_quantity','max_order_value')),
  target_kind text not null default 'none' check (target_kind in ('security','sector','asset_class','security_type','issuer','none')),
  target_id bigint,
  target_text text,
  limit_value numeric(24,6),
  limit_unit text check (limit_unit in ('pct','amount','count') or limit_unit is null),
  severity text not null default 'error' check (severity in ('error','warning')),
  valid_from date,
  valid_to date,
  note text,
  active boolean not null default true,
  /*audit*/, /*approval*/
);
create index constraint_rule_scope_idx on constraint_rule (scope_kind, scope_id);

create table constraint_breach (
  /*id*/,
  rule_id bigint not null references constraint_rule (id) on delete cascade,
  account_id bigint not null references account (id),
  date date not null,
  context text not null default 'post_trade' check (context in ('pre_trade','post_trade')),
  actual numeric(24,6),
  limit_value numeric(24,6),
  detail jsonb not null default '{}',
  status text not null default 'open' check (status in ('open','approved','resolved')),
  approved_by bigint,
  approved_at timestamptz,
  resolved_at timestamptz,
  note text,
  /*audit*/
);
create index constraint_breach_account_idx on constraint_breach (account_id, status);
-- The batch review keeps one live breach per rule and account.
create unique index constraint_breach_live_key on constraint_breach (rule_id, account_id) where context = 'post_trade' and status in ('open','approved');
