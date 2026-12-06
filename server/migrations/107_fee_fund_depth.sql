-- Fees: maximum fee, fee basis exclusions, slabs on family assets, fee holidays.
-- Funds: dealing cut-off, minimum holding.
-- Every option is off by default, so templates, invoices and NAVs that exist do not change.

-- A cap on the management fee from the slabs, pro-rated like the minimum. Null: no cap.
alter table fee_template add column max_annual numeric(20,4) check (max_annual is null or max_annual >= 0);
-- Charge on investments only: cash, margin and application money are left out of the fee basis.
alter table fee_template add column basis_excludes_cash boolean not null default false;
-- Find the slab from the combined basis of the family's accounts on this template in the same run.
alter table fee_template add column aggregate_family boolean not null default false;

-- A security an account is not charged a management fee on (for example a holding the client brought in
-- and asked to keep outside the mandate). Dates are optional: empty means from the start / with no end.
create table fee_basis_exclusion (
  /*id*/,
  account_id bigint not null references account (id),
  security_id bigint not null references security (id),
  valid_from date,
  valid_to date,
  reason text,
  /*audit*/,
  check (valid_from is null or valid_to is null or valid_to >= valid_from)
);
create index fee_basis_exclusion_account_idx on fee_basis_exclusion (account_id);

-- Days on which an account is charged no management fee.
create table fee_holiday (
  /*id*/,
  account_id bigint not null references account (id),
  date_from date not null,
  date_to date not null,
  reason text,
  /*audit*/,
  check (date_to >= date_from)
);
create index fee_holiday_account_idx on fee_holiday (account_id, date_from);

-- Dealing cut-off: an instruction received after this time of day is dealt from the next day's NAV. Null: no cut-off.
alter table fund add column dealing_cutoff_time time;
-- The smallest value an investor may be left holding after a partial redemption. Null: no minimum.
alter table fund add column min_holding numeric(20,4) check (min_holding is null or min_holding >= 0);
-- When the instruction was received (time of day on its date), and the first date whose NAV may deal it
-- (null: its own date).
alter table fund_unit_txn add column received_time time;
alter table fund_unit_txn add column dealing_date date;
