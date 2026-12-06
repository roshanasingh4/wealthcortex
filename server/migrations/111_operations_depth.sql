-- Daily processing: close checks, reopening a closed day, retried runs. Imports: mapping versions and duplicate
-- rows across batches. Administration: dormant users and data retention settings.
-- Additive only: new tables, new nullable or defaulted columns, new parameters.

-- ---- daily processing ----

-- Every time a closed day was reopened: the processing date moved back so the day can be run again.
create table processing_reopen (
  /*id*/,
  business_date date not null,               -- the earliest day reopened
  previous_processing_date date not null,    -- where the processing date stood
  new_processing_date date,                  -- where it was moved back to
  reason text not null check (length(btrim(reason)) > 0),
  requested_by bigint,
  reopened_by bigint,
  reopened_at timestamptz not null default now(),
  /*audit*/
);
create index processing_reopen_date_idx on processing_reopen (business_date desc);

-- A run started again from a failed one points at it.
alter table job_run add column retry_of bigint;

-- Entries dated on a closed day are found by when they were written.
create index if not exists txn_created_at_idx on txn (created_at);

insert into parameter (category, key, value, data_type, description, options) values
  ('Processing', 'close_check_pending_imports', 'warn', 'select',
   'Closing a day while import batches are waiting to be approved or posted',
   '[{"value":"block","label":"Stop the close"},{"value":"warn","label":"Warn only"},{"value":"off","label":"Do not check"}]'),
  ('Processing', 'close_check_unposted_deals', 'warn', 'select',
   'Closing a day while deals dated on or before it are entered or allocated but not posted',
   '[{"value":"block","label":"Stop the close"},{"value":"warn","label":"Warn only"},{"value":"off","label":"Do not check"}]'),
  ('Processing', 'close_check_draft_transactions', 'warn', 'select',
   'Closing a day while draft transactions dated on or before it are not posted',
   '[{"value":"block","label":"Stop the close"},{"value":"warn","label":"Warn only"},{"value":"off","label":"Do not check"}]'),
  ('Processing', 'close_check_unprocessed_days', 'warn', 'select',
   'Closing a day while an earlier business day has not been closed',
   '[{"value":"block","label":"Stop the close"},{"value":"warn","label":"Warn only"},{"value":"off","label":"Do not check"}]'),
  ('Processing', 'close_check_open_recon_breaks', 'off', 'select',
   'Closing a day while reconciliation breaks are open',
   '[{"value":"block","label":"Stop the close"},{"value":"warn","label":"Warn only"},{"value":"off","label":"Do not check"}]'),
  ('Processing', 'reopen_max_days', '31', 'integer', 'How many calendar days back from the processing date a closed day can be reopened', null)
on conflict (key) do nothing;

-- ---- imports ----

-- A saved mapping keeps every version it has had; a batch records the one it was loaded with.
alter table import_mapping add column version integer not null default 1;

create table import_mapping_version (
  /*id*/,
  mapping_id bigint not null,
  template_code text not null,
  name text not null,
  version integer not null,
  mapping jsonb not null default '{}',
  /*audit*/,
  unique (mapping_id, version)
);
insert into import_mapping_version (mapping_id, template_code, name, version, mapping, created_at, created_by, updated_by)
select id, template_code, name, 1, mapping, updated_at, updated_by, updated_by from import_mapping;

alter table import_batch add column mapping_id bigint;
alter table import_batch add column mapping_name text;
alter table import_batch add column mapping_version integer;

-- What a row is in business terms (account, date, type, security, quantity, amount...), hashed, for templates that
-- declare one. A row whose key was already posted by an earlier batch is flagged.
alter table import_row add column business_key text;
create index import_row_business_key_idx on import_row (business_key) where business_key is not null;

-- ---- administration ----

insert into parameter (category, key, value, data_type, description) values
  ('Security', 'dormant_user_days', '90', 'integer', 'A user who has not signed in for this many days is listed as dormant'),
  ('Data retention', 'retention_audit_log_days', '2920', 'integer', 'How long audit log entries are to be kept, in days (0 = for good). Nothing is deleted by the application'),
  ('Data retention', 'retention_security_event_days', '730', 'integer', 'How long security events are to be kept, in days (0 = for good). Nothing is deleted by the application'),
  ('Data retention', 'retention_import_row_days', '730', 'integer', 'How long the rows of uploaded files are to be kept after a batch is finished, in days (0 = for good). Nothing is deleted by the application'),
  ('Data retention', 'retention_job_run_days', '730', 'integer', 'How long job history is to be kept, in days (0 = for good). Nothing is deleted by the application'),
  ('Data retention', 'retention_session_days', '90', 'integer', 'How long ended sign-in sessions are to be kept, in days (0 = for good). Nothing is deleted by the application')
on conflict (key) do nothing;
