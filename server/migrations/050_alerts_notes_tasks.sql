-- Alerts and monitoring, notes and tasks.

create table alert_rule (
  /*id*/,
  name text not null,
  kind text not null check (kind in ('portfolio','market','account')),
  -- coverage the rule watches
  scope_kind text not null default 'firm'
    check (scope_kind in ('account','owner','family_group','list','advisor','relationship_manager','strategy','fund_manager','pool','firm')),
  scope_id bigint,
  -- { type: 'value_below', amount: '100000', ... }; validated by the alerts module
  condition jsonb not null,
  frequency text not null default 'daily' check (frequency in ('daily','weekly','monthly')),
  active boolean not null default true,
  notify_email text,
  -- true: while an event for the same subject is still open, later runs do not raise another one
  keep_open boolean not null default false,
  last_evaluated_on date,
  /*audit*/
);

create table alert_event (
  /*id*/,
  alert_rule_id bigint not null references alert_rule (id) on delete cascade,
  account_id bigint references account (id),
  security_id bigint references security (id),
  triggered_on date not null,
  last_seen_on date,
  value numeric(28,6),
  threshold numeric(28,6),
  message text not null,
  status text not null default 'open' check (status in ('open','acknowledged','closed')),
  acknowledged_by bigint references app_user (id),
  acknowledged_at timestamptz,
  closed_by bigint references app_user (id),
  closed_at timestamptz,
  note text,
  -- e-mail is not sent by this system; this is the message that would have gone out
  notify_email text,
  email_subject text,
  email_body text,
  /*audit*/
);

-- The same rule + account + security fires at most once a day.
create unique index alert_event_once_a_day
  on alert_event (alert_rule_id, coalesce(account_id, 0), coalesce(security_id, 0), triggered_on);
create index alert_event_status_idx on alert_event (status, triggered_on);
create index alert_event_account_idx on alert_event (account_id);

create table note (
  /*id*/,
  entity_kind text not null default 'none' check (entity_kind in ('account','owner','family_group','security','none')),
  entity_id bigint,
  body text not null,
  pinned boolean not null default false,
  /*audit*/,
  check ((entity_kind = 'none') = (entity_id is null))
);
create index note_entity_idx on note (entity_kind, entity_id);

create table task (
  /*id*/,
  title text not null,
  detail text,
  due_date date,
  assigned_to bigint references app_user (id),
  entity_kind text not null default 'none' check (entity_kind in ('account','owner','family_group','security','none')),
  entity_id bigint,
  status text not null default 'open' check (status in ('open','done')),
  completed_at timestamptz,
  completed_by bigint references app_user (id),
  /*audit*/,
  check ((entity_kind = 'none') = (entity_id is null))
);
create index task_assigned_idx on task (assigned_to, status, due_date);
create index task_entity_idx on task (entity_kind, entity_id);
