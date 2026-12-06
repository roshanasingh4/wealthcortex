-- Indexes found by the load tests (docs/performance.md, "What was fixed"). Plain CREATE INDEX: migrations run
-- inside a transaction, so CONCURRENTLY is not possible here. Each one blocks writes to its table while it is
-- built (about a second per million rows on the test machine); on a large existing database apply the upgrade in
-- a quiet window, or create the index CONCURRENTLY by hand first under the same name, and this file skips it.

-- The transaction list in date order across many accounts (the whole firm, a relationship manager's book, the
-- dashboard's recent activity): read backwards from the newest instead of sorting every transaction in coverage.
-- 10,000 accounts and 2.45 million transactions, first page: 2.2 s -> under 1 ms.
create index if not exists txn_date_id_idx on txn (trade_date, id);
