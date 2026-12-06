-- Found by the load tests (docs/performance.md). Plain CREATE INDEX, as in 101: each blocks writes to its table
-- while it is built (about a second for 900,000 income accruals).

-- fee_accrual.income_accrual_id references income_accrual ON DELETE SET NULL. Income accruals are deleted and
-- written again every time they are recomputed (the nightly accrual step, accruals over a range); without an index
-- each deleted row made PostgreSQL scan all of fee_accrual, which grows by a row per account per day. 22,707
-- deleted accruals against 17,500 fee accrual rows (500 accounts): 12.3 s -> 30 ms.
create index if not exists fee_accrual_income_accrual_idx on fee_accrual (income_accrual_id) where income_accrual_id is not null;

-- Cancelling a posted fee run opens again the accruals each invoice's transactions had settled
-- (`where settled_txn_id = any(...)`, once per invoice). Without an index that is a scan of all of income_accrual
-- per invoice: 9 ms each at 2,000 accounts (18 s for the run) and 36 ms each at 10,000 accounts (6 minutes for the
-- run's 10,000 invoices); with it, 0.02 ms.
create index if not exists income_accrual_settled_idx on income_accrual (settled_txn_id) where settled_txn_id is not null;
