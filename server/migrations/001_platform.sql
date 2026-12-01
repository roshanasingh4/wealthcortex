-- Platform tables: users, parameters, audit, jobs.
-- Macros (see src/migrate.js): /*id*/, /*audit*/, /*approval*/.
-- Tables seeded by migrations are marked with: comment on table x is 'reference';

create table app_user (
  /*id*/,
  login text not null,
  password_hash text not null,
  name text not null,
  email text,
  roles text[] not null default '{viewer}',
  staff_id bigint,
  active boolean not null default true,
  failed_logins integer not null default 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  /*audit*/
);
create unique index app_user_login_key on app_user (lower(login));

create table user_scope (
  /*id*/,
  user_id bigint not null references app_user (id) on delete cascade,
  scope_kind text not null,
  scope_id bigint,
  /*audit*/
);
create index user_scope_user_idx on user_scope (user_id);

create table parameter (
  /*id*/,
  category text not null,
  key text not null unique,
  value text,
  data_type text not null default 'text' check (data_type in ('text','integer','decimal','boolean','date','select')),
  options jsonb,
  description text,
  /*audit*/
);
comment on table parameter is 'reference';

create table audit_log (
  /*id*/,
  entity text not null,
  entity_id bigint,
  action text not null,
  before jsonb,
  after jsonb,
  user_id bigint,
  at timestamptz not null default now()
);
create index audit_log_entity_idx on audit_log (entity, entity_id);
create index audit_log_at_idx on audit_log (at desc);

create table job_run (
  /*id*/,
  job text not null,
  business_date date,
  params jsonb,
  status text not null default 'running' check (status in ('running','done','failed')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  summary jsonb,
  error text,
  /*audit*/
);
create index job_run_job_idx on job_run (job, business_date desc);

insert into parameter (category, key, value, data_type, description) values
  ('General', 'base_currency', 'INR', 'text', 'Currency all values are reported in'),
  ('General', 'allow_self_approval', 'false', 'boolean', 'Let a user approve their own changes (not recommended)'),
  ('Accounting', 'default_lot_method', 'fifo', 'select', 'Tax-lot method for new accounts'),
  ('Accounting', 'equity_long_term_days', '365', 'integer', 'Holding days after which equity and equity fund gains are long term'),
  ('Accounting', 'debt_long_term_days', '1095', 'integer', 'Holding days after which other gains are long term'),
  ('Performance', 'default_return_method', 'twr_daily', 'select', 'Return method used when a report does not ask for one'),
  ('Performance', 'annualize_after_days', '365', 'integer', 'Returns for longer periods are annualized'),
  ('Reports', 'report_footer', '', 'text', 'Text printed at the bottom of client reports');
