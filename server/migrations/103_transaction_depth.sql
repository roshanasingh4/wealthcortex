-- Transaction depth: statutory levies broken out of `taxes`, the treatment of securities transaction tax,
-- transfers between accounts that carry cost, a lock on closed periods and settlement cycles.

-- Components of `taxes` on a trade. Whatever is left of `taxes` after them is "other levies".
alter table txn add column stt numeric(20,4) not null default 0;
alter table txn add column stamp_duty numeric(20,4) not null default 0;
alter table txn add column gst numeric(20,4) not null default 0;
-- 'cost': the transaction tax is part of cost (buy) or reduces proceeds (sell), as every other charge.
-- 'expense': it is charged to the STT expense account and left out of cost and of proceeds for gain.
alter table txn add column stt_treatment text not null default 'cost' check (stt_treatment in ('cost','expense'));
-- A transfer out that moves the lots at their cost (no gain) while the capital flow is recorded at transfer value.
alter table txn add column carry_cost boolean not null default false;
alter table txn add constraint txn_tax_parts_check check (stt >= 0 and stamp_duty >= 0 and gst >= 0 and stt + stamp_duty + gst <= taxes);

alter table account add column stt_treatment text not null default 'cost' check (stt_treatment in ('cost','expense'));

insert into ledger_account (code, name, kind) values ('STT', 'Securities transaction tax', 'expense') on conflict (code) do nothing;

-- Business days from trade to settlement, by instrument type; a security can override it.
alter table security_type add column settlement_days integer not null default 1 check (settlement_days between 0 and 30);
update security_type set settlement_days = 0 where family in ('deposit', 'cash');
update security_type set settlement_days = 2 where family = 'fund';
alter table security add column settlement_days integer check (settlement_days between 0 and 30 or settlement_days is null);

insert into parameter (category, key, value, data_type, description) values
  ('Accounting', 'books_locked_through', '', 'date',
   'Books are closed up to and including this date: nothing dated on or before it can be posted, amended or reversed. Leave empty for no lock'),
  ('Accounting', 'default_settlement_days', '1', 'integer',
   'Business days from trade date to settlement when neither the security nor its type says otherwise')
on conflict (key) do nothing;
