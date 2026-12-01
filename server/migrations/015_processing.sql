-- Daily processing: one row per business date and step, overwritten on a rerun. Each run also writes a job_run row.

create table processing_step_run (
  /*id*/,
  business_date date not null,
  step text not null,
  status text not null default 'pending' check (status in ('pending','running','done','failed','skipped')),
  started_at timestamptz,
  finished_at timestamptz,
  summary jsonb,
  error text,
  /*audit*/,
  unique (business_date, step)
);

insert into parameter (category, key, value, data_type, description) values
  ('Processing', 'block_on_missing_prices', 'false', 'boolean', 'Stop the end-of-day run when a held security has no recent price')
on conflict (key) do nothing;
