-- Parallel run: load a book and its reported results from another system, recompute here, compare.
-- The book itself is never stored in the live tables: each run works in a schema of its own (prw_<id>).

create table parallel_run (
  /*id*/,
  name text not null,
  source_system text,
  opening_date date,
  lot_method text not null default 'fifo' check (lot_method in ('fifo','lifo','average','highest_cost')),
  status text not null default 'draft' check (status in ('draft','compared','signed_off')),
  schema_name text unique,
  tolerances jsonb not null default '{}',
  settings jsonb not null default '{}',
  summary jsonb,
  issues jsonb not null default '[]',
  data_version integer not null default 0,
  compared_version integer,
  compared_at timestamptz,
  compared_by bigint,
  notes text,
  /*audit*/
);

create table parallel_run_profile (
  /*id*/,
  name text not null,
  dataset text not null,
  mapping jsonb not null default '{}',
  options jsonb not null default '{}',
  /*audit*/,
  unique (dataset, name)
);

create table parallel_run_file (
  /*id*/,
  run_id bigint not null references parallel_run (id) on delete cascade,
  dataset text not null,
  file_name text not null,
  sheet text,
  header_row integer,
  headers jsonb not null default '[]',
  mapping jsonb not null default '{}',
  options jsonb not null default '{}',
  row_count integer not null default 0,
  skipped jsonb not null default '[]',
  errors jsonb not null default '[]',
  records jsonb not null default '[]',
  /*audit*/
);
create index parallel_run_file_run_idx on parallel_run_file (run_id, dataset);

create table parallel_run_result (
  /*id*/,
  run_id bigint not null references parallel_run (id) on delete cascade,
  metric text not null,
  account text not null,
  security text,
  as_of date,
  period_from date,
  reference numeric,
  computed numeric,
  difference numeric,
  status text not null check (status in ('match','break','not_in_reference','not_computed')),
  cause text,
  cause_detail text,
  evidence jsonb,
  source jsonb,
  /*audit*/
);
create index parallel_run_result_run_idx on parallel_run_result (run_id, status, metric);

create table parallel_run_signoff (
  /*id*/,
  run_id bigint not null references parallel_run (id) on delete cascade,
  data_version integer not null,
  signed_by bigint not null,
  signed_by_name text,
  signed_at timestamptz not null default now(),
  comment text not null,
  summary jsonb not null,
  superseded boolean not null default false,
  /*audit*/
);

insert into parameter (category, key, value, data_type, description) values
  ('Accounting', 'bonus_units_inherit_acquisition_date', 'false', 'boolean',
   'Date bonus units from the original purchase instead of from their allotment (Indian tax law dates them from allotment)')
on conflict (key) do nothing;
