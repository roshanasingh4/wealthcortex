-- Accounting core: columns the posting engine needs to replay a transaction from its row alone,
-- a clearing account for corporate actions, and lookup indexes for lots and closures.

-- Effective treatment of this transaction ('capital' = funded by / paid to the investor directly).
alter table txn add column capital_treatment text not null default 'cash' check (capital_treatment in ('cash','capital'));
-- Total cost to carry on the lot opened by SEC_IN / CA_IN / IPO_ALLOT (null = quantity x price).
alter table txn add column cost_override numeric(20,4);
-- Original acquisition date for lots transferred in (null = trade date).
alter table txn add column acquired_date date;

create index txn_account_security_idx on txn (account_id, security_id, trade_date, id);
create index tax_lot_pair_idx on tax_lot (account_id, security_id);
create index lot_closure_lot_idx on lot_closure (tax_lot_id);
create index lot_closure_pair_idx on lot_closure (account_id, security_id);
create index capital_flow_txn_idx on capital_flow (txn_id);

-- Securities leaving and arriving through a corporate action pass through this account at carried cost.
insert into ledger_account (code, name, kind) values ('CA_CLEARING', 'Corporate action clearing', 'asset');

-- Cash received through a corporate action that is not a dividend or interest is other income.
update txn_type set income_kind = 'other' where code = 'CA_CASH';

-- Margin deposits and application money: assets that are neither cash nor a priced holding.
alter table account_value_daily add column other_assets numeric(20,4) not null default 0;
