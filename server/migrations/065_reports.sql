-- Reports: the library of generated files, report packs and schedules.

create table report_pack (
  /*id*/,
  name text not null,
  description text,
  active boolean not null default true,
  /*audit*/
);
create unique index report_pack_name_key on report_pack (lower(name));

create table report_pack_item (
  /*id*/,
  report_pack_id bigint not null references report_pack (id) on delete cascade,
  position integer not null default 0,
  report_code text not null,
  params jsonb not null default '{}',
  /*audit*/
);
create index report_pack_item_pack_idx on report_pack_item (report_pack_id, position);

create table report_schedule (
  /*id*/,
  name text not null,
  -- exactly one of report_code / report_pack_id
  report_code text,
  report_pack_id bigint references report_pack (id) on delete cascade,
  params jsonb not null default '{}',
  scope_kind text not null default 'firm',
  scope_id bigint,
  output text not null default 'merged' check (output in ('merged','per_account')),
  frequency text not null check (frequency in ('daily','weekly','monthly','quarterly')),
  -- weekly: 0 (Sunday) to 6; monthly and quarterly: 1 to 31 (clamped to the month end)
  run_day integer,
  format text not null default 'pdf' check (format in ('pdf','xlsx','csv')),
  active boolean not null default true,
  -- the user the schedule runs as (coverage and role checks use this user)
  run_as bigint references app_user (id) on delete set null,
  last_run_at timestamptz,
  last_status text,
  last_error text,
  next_run_at timestamptz,
  /*audit*/,
  check ((report_code is null) <> (report_pack_id is null))
);
create index report_schedule_due_idx on report_schedule (next_run_at) where active;

create table report_run (
  /*id*/,
  code text not null,
  title text not null,
  params jsonb not null default '{}',
  scope_kind text,
  scope_id bigint,
  coverage_label text,
  requested_by bigint references app_user (id) on delete set null,
  report_pack_id bigint references report_pack (id) on delete set null,
  report_schedule_id bigint references report_schedule (id) on delete set null,
  status text not null default 'running' check (status in ('running','done','failed')),
  format text not null check (format in ('pdf','xlsx','csv')),
  file bytea,
  file_name text,
  content_type text,
  file_size integer,
  row_count integer,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  duration_ms integer,
  /*audit*/
);
create index report_run_code_idx on report_run (code, created_at desc);
create index report_run_user_idx on report_run (requested_by, created_at desc);
