-- Corporate actions: one definition per security event, one application row per account it was applied to.

create table corporate_action (
  /*id*/,
  security_id bigint not null references security (id),
  kind text not null check (kind in ('dividend','bonus','split','merger','demerger','rights','name_change','fund_dividend',
    'capital_reduction','cost_reduction','redemption','coupon')),
  ex_date date,
  record_date date,
  effective_date date,
  payment_date date,
  -- ratio_new units for every ratio_old held (bonus, rights, demerger), or ratio_old old become ratio_new new (split, merger)
  ratio_old numeric(24,6),
  ratio_new numeric(24,6),
  -- cash per unit; with rate_is_percent it is a percent of the security's face value
  rate numeric(20,6),
  rate_is_percent boolean not null default false,
  new_security_id bigint references security (id),
  -- demerger: percent of the original cost that moves to the new security
  cost_split_pct numeric(12,6),
  taxable boolean not null default true,
  tds_rate numeric(12,6),
  fraction_handling text not null default 'drop' check (fraction_handling in ('drop','cash')),
  fraction_rate numeric(20,6),
  -- fund_dividend: pay out in cash or reinvest at reinvest_price (null = the fund's own option)
  payout_option text check (payout_option in ('payout','reinvest') or payout_option is null),
  reinvest_price numeric(20,6),
  -- redemption: percent of the holding redeemed (null = all of it)
  redemption_pct numeric(12,6),
  -- redemption: also receive, and settle, the interest accrued and not yet paid
  include_accrued boolean not null default false,
  -- name_change: { name, code, isin } to set on the security
  payload jsonb not null default '{}',
  notes text,
  status text not null default 'draft' check (status in ('draft','approved','applied','reversed')),
  system_generated boolean not null default false,
  -- name_change keeps the previous values here so that a reversal can restore them
  result jsonb,
  applied_at timestamptz,
  applied_by bigint,
  reversed_at timestamptz,
  reversed_by bigint,
  reversal_reason text,
  /*audit*/, /*approval*/
);
create index corporate_action_security_idx on corporate_action (security_id);
create index corporate_action_status_idx on corporate_action (status);

create table corporate_action_application (
  /*id*/,
  corporate_action_id bigint not null references corporate_action (id),
  account_id bigint not null references account (id),
  entitled_quantity numeric(24,6) not null default 0,
  result jsonb,
  txn_ids bigint[] not null default '{}',
  status text not null check (status in ('applied','reversed','skipped','failed')),
  error text,
  /*audit*/,
  unique (corporate_action_id, account_id)
);
create index corporate_action_application_account_idx on corporate_action_application (account_id);

-- Capital returned to holders (capital or cost reduction): cash comes in against the cost carried on the lot it closes,
-- and only the excess over that cost is a realized gain. CA_CASH cannot do this because it always books income.
insert into txn_type (code, name, family, qty_effect, cash_effect, capital_treatment, lot_action, income_kind, expense_kind, needs_security, manual_entry, sort_order)
values ('CA_RETURN', 'Corporate action: capital returned', 'corporate_action', -1, 1, 'cash', 'close', null, null, true, false, 630);
