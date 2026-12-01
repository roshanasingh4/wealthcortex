-- Import framework: templates, saved column mappings, batches and their rows.

create table import_template (
  /*id*/,
  code text not null unique,
  name text not null,
  -- what a posted row becomes: price, benchmark_value, transaction, master, corporate_action, statement
  target text not null,
  description text,
  -- [{ key, label, type, required, aliases[], example }]; kept in step with the handler in code at startup
  columns jsonb not null default '[]',
  -- { requires_approval: boolean, ... }
  options jsonb not null default '{}',
  system boolean not null default false,
  /*audit*/
);
comment on table import_template is 'reference';

create table import_mapping (
  /*id*/,
  template_code text not null references import_template (code),
  name text not null,
  -- { "<heading in the file>": "<template column key>" }
  mapping jsonb not null default '{}',
  /*audit*/
);
create unique index import_mapping_key on import_mapping (template_code, lower(name));

create table import_batch (
  /*id*/,
  template_code text not null references import_template (code),
  file_name text,
  file_hash text not null,
  total_rows integer not null default 0,
  valid_rows integer not null default 0,
  error_rows integer not null default 0,
  posted_rows integer not null default 0,
  skipped_rows integer not null default 0,
  status text not null default 'uploaded'
    check (status in ('uploaded','validated','pending_approval','approved','posting','posted','rejected','deleted','failed')),
  -- true when an administrator loaded a file that had been loaded before
  forced boolean not null default false,
  uploaded_by bigint,
  uploaded_at timestamptz not null default now(),
  submitted_at timestamptz,
  approved_by bigint,
  approved_at timestamptz,
  rejected_by bigint,
  rejected_at timestamptz,
  rejection_reason text,
  posted_by bigint,
  posted_at timestamptz,
  deleted_by bigint,
  deleted_at timestamptz,
  -- headings of the file in order, and the heading -> column key map that was applied
  headers jsonb not null default '[]',
  mapping jsonb not null default '{}',
  options jsonb not null default '{}',
  error text,
  /*audit*/
);
create index import_batch_template_idx on import_batch (template_code, uploaded_at desc);
-- The same file cannot be loaded twice for a template while an earlier load is still standing.
create unique index import_batch_file_key on import_batch (template_code, file_hash)
  where status not in ('deleted', 'rejected', 'failed') and not forced;

create table import_row (
  /*id*/,
  batch_id bigint not null references import_batch (id) on delete cascade,
  row_no integer not null,
  -- the row as it was in the file: { "<heading>": "<text>" }
  raw jsonb not null default '{}',
  -- typed values keyed by template column key, with <key>_id for resolved codes
  parsed jsonb,
  status text not null default 'valid' check (status in ('valid','error','posted','skipped','deleted')),
  -- [{ path, message }]; for a skipped row, the reason
  errors jsonb not null default '[]',
  -- { entity, id, ... } of what posting this row created or changed
  created_ref jsonb,
  /*audit*/,
  unique (batch_id, row_no)
);
create index import_row_status_idx on import_row (batch_id, status, row_no);

insert into import_template (code, name, target, description, options, system) values
  ('prices', 'Prices and NAVs', 'price', 'Closing prices or NAVs by security and date.', '{"requires_approval": false}', true),
  ('benchmark_values', 'Benchmark values', 'benchmark_value', 'Index levels by benchmark and date.', '{"requires_approval": false}', true),
  ('transactions', 'Transactions', 'transaction', 'Trades and other transactions, one per row, posted in trade-date order.', '{"requires_approval": true}', true),
  ('opening_holdings', 'Opening holdings', 'transaction', 'Holdings brought in at their original cost and acquisition date.', '{"requires_approval": true}', true),
  ('opening_cash', 'Opening cash', 'transaction', 'Opening bank balance of each account, posted as a capital deposit.', '{"requires_approval": true}', true),
  ('dividends_interest', 'Dividends and interest', 'transaction', 'Dividend and interest receipts with tax deducted at source.', '{"requires_approval": true}', true),
  ('capital_flows', 'Capital flows', 'transaction', 'Money paid in or withdrawn by clients.', '{"requires_approval": true}', true),
  ('corporate_actions', 'Corporate actions', 'corporate_action', 'Announced corporate actions, created as drafts for review.', '{"requires_approval": true}', true),
  ('securities', 'Securities', 'master', 'Security master records. Existing codes are updated.', '{"requires_approval": true}', true),
  ('family_groups', 'Family groups', 'master', 'Client family groups. Existing codes are updated.', '{"requires_approval": true}', true),
  ('owners', 'Owners', 'master', 'Owners within a family group. Existing codes are updated.', '{"requires_approval": true}', true),
  ('accounts', 'Accounts', 'master', 'Client accounts. Existing codes are updated; new accounts become active when the batch is approved.', '{"requires_approval": true}', true),
  ('account_banks', 'Account bank details', 'master', 'Bank accounts linked to client accounts.', '{"requires_approval": true}', true),
  ('account_custody', 'Account custody details', 'master', 'Custody (demat) accounts linked to client accounts.', '{"requires_approval": true}', true);
