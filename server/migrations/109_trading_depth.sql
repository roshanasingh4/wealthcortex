-- Trading depth: order validity, price checks, deal interest, plan end conditions, substitute securities in models,
-- more constraint kinds, and a breach register that knows how a breach arose, by when it must be cured and its history.
-- Additive only: new columns are nullable or defaulted, and the widened check keeps every existing value.

-- ---- orders ----
alter table trade_order add column valid_until date;
alter table trade_order add column expired_at timestamptz;

alter table deal add column accrued_interest numeric(20,4) not null default 0 check (accrued_interest >= 0);
alter table deal add column outside_limit_reason text;
alter table deal_allocation add column accrued_interest numeric(20,4) not null default 0;

alter table systematic_plan add column max_installments integer check (max_installments is null or max_installments > 0);
alter table systematic_plan add column installments_done integer not null default 0;
alter table systematic_plan add column skip_installments integer not null default 0 check (skip_installments >= 0);
alter table systematic_plan add column skipped_count integer not null default 0;

insert into parameter (category, key, value, data_type, description) values
  ('Trading', 'order_limit_price_band_pct', '20', 'decimal', 'A limit price further than this percent from the latest price is questioned before the order can be verified; 0 switches the check off'),
  ('Trading', 'order_stale_price_days', '7', 'integer', 'An order valued at a price older than this many days carries a warning; 0 switches the warning off'),
  ('Trading', 'order_verify_four_eyes', 'false', 'boolean', 'When true, an order cannot be verified by the user who raised or changed it'),
  ('Trading', 'deal_limit_price_check', 'true', 'boolean', 'When true, a deal at a price worse than the limit of its block is refused unless a reason is given')
on conflict (key) do nothing;

-- ---- models ----
alter table model_line add column substitute_security_id bigint references security (id);

-- ---- constraints ----
alter table constraint_rule drop constraint constraint_rule_kind_check;
alter table constraint_rule add constraint constraint_rule_kind_check check (kind in (
  'no_buy','no_sell','max_security_pct','max_sector_pct','max_asset_class_pct','min_asset_class_pct',
  'max_issuer_pct','max_positions','min_cash_pct','min_cash_amount','freeze_quantity','max_order_value',
  'max_security_type_pct','min_security_pct','min_positions','max_cash_pct','max_order_pct'));
-- Days allowed to bring a breach back inside the limit before it counts as overdue (null = no period).
alter table constraint_rule add column cure_days integer check (cure_days is null or (cure_days >= 0 and cure_days <= 3650));

alter table constraint_breach add column first_date date;
alter table constraint_breach add column cause text check (cause is null or cause in ('trade','market'));
alter table constraint_breach add column cure_by date;
alter table constraint_breach add column worst_actual numeric(24,6);
alter table constraint_breach add column approved_actual numeric(24,6);
alter table constraint_breach add column approved_until date;
alter table constraint_breach add column reason_code text;
update constraint_breach set first_date = date where first_date is null;

create table constraint_breach_event (
  /*id*/,
  breach_id bigint not null references constraint_breach (id) on delete cascade,
  date date not null,
  event text not null check (event in ('opened','measured','worsened','reopened','approved','resolved','cleared')),
  actual numeric(24,6),
  limit_value numeric(24,6),
  note text,
  /*audit*/
);
create index constraint_breach_event_breach_idx on constraint_breach_event (breach_id, id);
