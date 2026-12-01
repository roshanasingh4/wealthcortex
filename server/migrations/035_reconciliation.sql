-- Reconciliation: runs that compare our books with a custodian or bank statement, and the breaks found.

create table recon_run (
  /*id*/,
  kind text not null check (kind in ('holdings','cash','transactions')),
  as_of date,
  period_from date,
  period_to date,
  source_batch_id bigint references import_batch (id),
  file_name text,
  tolerance numeric(20,6) not null default 0,
  -- what the user asked for ({ as_of, from, to }); as_of / period_* above are what the run actually covered
  params jsonb not null default '{}',
  status text not null default 'running' check (status in ('running','done','failed')),
  compared_count integer not null default 0,
  matched_count integer not null default 0,
  break_count integer not null default 0,
  error text,
  /*audit*/
);
create index recon_run_kind_idx on recon_run (kind, created_at desc);

create table recon_break (
  /*id*/,
  recon_run_id bigint not null references recon_run (id) on delete cascade,
  account_id bigint references account (id),
  security_id bigint references security (id),
  -- what identifies the line within the run, e.g. "AC01|SEC01" or a statement reference
  key text not null,
  ours numeric(24,6),
  theirs numeric(24,6),
  difference numeric(24,6),
  break_type text not null check (break_type in ('missing_ours','missing_theirs','quantity','amount','price')),
  status text not null default 'open' check (status in ('open','explained','resolved')),
  note text,
  detail jsonb not null default '{}',
  resolved_by bigint,
  resolved_at timestamptz,
  /*audit*/
);
create index recon_break_run_idx on recon_break (recon_run_id, status);
create index recon_break_account_idx on recon_break (account_id);

-- Statement templates: loaded through the import framework, compared, never posted.
insert into import_template (code, name, target, description, options, system) values
  ('custodian_holdings', 'Custodian holdings statement', 'statement', 'Holdings as reported by the custodian, for reconciliation. Nothing is posted.', '{"requires_approval": false}', true),
  ('bank_balances', 'Bank balances statement', 'statement', 'Bank balances as reported by the bank, for reconciliation. Nothing is posted.', '{"requires_approval": false}', true),
  ('custodian_transactions', 'Custodian transactions statement', 'statement', 'Transactions as reported by the custodian, for reconciliation. Nothing is posted.', '{"requires_approval": false}', true);
