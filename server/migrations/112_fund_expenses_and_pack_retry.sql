-- Funds: expenses accrued into the NAV (audit, trustee, administration, ...), and what has been paid against them.
-- A fund with no expense rows computes its NAV exactly as before.
-- Reports: which accounts of a scheduled pack to produce again on a retry.

-- An expense the fund bears, accrued day by day from accrue_from to accrue_to (both included; no end date: open).
-- fixed: annual_amount a year. pct_net_assets: rate_pct a year of the net assets of the latest published NAV.
create table fund_expense (
  /*id*/,
  fund_id bigint not null references fund (id),
  name text not null,
  basis text not null check (basis in ('fixed', 'pct_net_assets')),
  annual_amount numeric(20,4) check (annual_amount is null or annual_amount >= 0),
  rate_pct numeric(12,6) check (rate_pct is null or (rate_pct >= 0 and rate_pct <= 100)),
  accrue_from date not null,
  accrue_to date,
  notes text,
  /*audit*/,
  check ((basis = 'fixed' and annual_amount is not null) or (basis = 'pct_net_assets' and rate_pct is not null)),
  check (accrue_to is null or accrue_to >= accrue_from)
);
create index fund_expense_fund_idx on fund_expense (fund_id);

-- Money paid out of the fund account against an expense. Posted as an EXPENSE transaction on the fund account;
-- cancelling reverses that transaction and keeps the row.
create table fund_expense_payment (
  /*id*/,
  fund_expense_id bigint not null references fund_expense (id),
  date date not null,
  amount numeric(20,4) not null check (amount > 0),
  txn_id bigint references txn (id),
  status text not null default 'paid' check (status in ('paid', 'cancelled')),
  narration text,
  cancel_reason text,
  /*audit*/
);
create index fund_expense_payment_expense_idx on fund_expense_payment (fund_expense_id, date);

-- Reports: a scheduled pack with one file per account that failed for some accounts is tried again for those
-- accounts only. Null: the next attempt produces every file.
alter table report_schedule add column retry_account_ids bigint[];
