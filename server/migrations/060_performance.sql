-- Performance: composites (groups of accounts managed to one strategy, reported as one return).

create table composite (
  /*id*/,
  code text not null unique,
  name text not null,
  strategy_id bigint references strategy (id),
  benchmark_id bigint references benchmark (id),
  inception_date date,
  description text,
  active boolean not null default true,
  /*audit*/
);

-- An account counts towards the composite on every date from entry_date to exit_date, both inclusive.
create table composite_member (
  /*id*/,
  composite_id bigint not null references composite (id) on delete cascade,
  account_id bigint not null references account (id),
  entry_date date not null,
  exit_date date,
  /*audit*/,
  check (exit_date is null or exit_date >= entry_date)
);
create index composite_member_idx on composite_member (composite_id, account_id);
