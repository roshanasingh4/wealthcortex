-- Reconciliation, alerts and tasks: tolerances, break ageing and sign-off, alert snooze, escalation and
-- the e-mail outbox, recurring and linked tasks. Additive only: new tables and new nullable or defaulted columns.

-- ---- reconciliation ----

-- How big a difference still counts as a match. One default row per kind (security_type_id null) and, for
-- holdings and transactions, optional rows per security type. A difference is within tolerance when it is at
-- most abs_tolerance, or at most pct_tolerance percent of the statement's figure.
create table recon_tolerance (
  /*id*/,
  kind text not null check (kind in ('holdings','cash','transactions')),
  security_type_id bigint references security_type (id),
  abs_tolerance numeric(20,6) not null default 0 check (abs_tolerance >= 0),
  pct_tolerance numeric(9,6) not null default 0 check (pct_tolerance >= 0 and pct_tolerance <= 100),
  -- transactions, read from the kind's default row: how many days apart the two dates may be, and whether
  -- several lines on one side may be matched with one on the other
  date_window_days integer not null default 0 check (date_window_days between 0 and 10),
  group_matching boolean not null default true,
  active boolean not null default true,
  /*approval*/,
  /*audit*/
);
create unique index recon_tolerance_key on recon_tolerance (kind, coalesce(security_type_id, 0));

-- The accounts a run covered (those on the statement), so the next run of the same kind knows which earlier
-- run to carry open breaks forward from. last_run_by is who ran or reran it last; sign-off needs somebody else.
alter table recon_run add column account_ids bigint[];
alter table recon_run add column last_run_by bigint;
alter table recon_run add column signed_off_by bigint references app_user (id);
alter table recon_run add column signed_off_at timestamptz;
alter table recon_run add column sign_off_note text;
create index recon_run_accounts_idx on recon_run using gin (account_ids);

-- first_seen_on: the date the same break was first found (carried across runs). lineage_id: the id of the first
-- break of the chain; the comment thread hangs on it, so comments follow the break from run to run.
alter table recon_break add column first_seen_on date;
alter table recon_break add column lineage_id bigint;
alter table recon_break add column carried_from_run_id bigint;
alter table recon_break add column assigned_to bigint references app_user (id);
alter table recon_break add column reason_code text;
update recon_break set first_seen_on = created_at::date, lineage_id = id;
create index recon_break_lineage_idx on recon_break (lineage_id);
create index recon_break_assigned_idx on recon_break (assigned_to) where assigned_to is not null;

create table recon_break_comment (
  /*id*/,
  lineage_id bigint not null,
  body text not null,
  /*audit*/
);
create index recon_break_comment_lineage_idx on recon_break_comment (lineage_id, id);

-- ---- alerts ----

-- delivery: whether an alert of this rule is e-mailed to notify_email at once, in the daily summary, or not at all.
-- cooldown_days: after an event, the same account and security is not raised again for this many days.
-- escalate_after_days / escalate_to_role: an event nobody acknowledged in that many days goes to this role.
alter table alert_rule add column delivery text not null default 'none' check (delivery in ('none','immediate','digest'));
alter table alert_rule add column cooldown_days integer not null default 0 check (cooldown_days between 0 and 365);
alter table alert_rule add column escalate_after_days integer check (escalate_after_days between 1 and 365);
alter table alert_rule add column escalate_to_role text;

alter table alert_event add column snoozed_until date;
alter table alert_event add column snoozed_by bigint references app_user (id);
alter table alert_event add column escalated_at timestamptz;
alter table alert_event add column escalated_on date;
alter table alert_event add column escalated_to_role text;

-- Messages waiting to be e-mailed. A row is always addressed to an active user and holds only alerts that user
-- may see. Nothing leaves the server unless a mail transport is configured.
create table alert_outbox (
  /*id*/,
  kind text not null check (kind in ('immediate','digest','escalation')),
  to_user_id bigint not null references app_user (id),
  to_email text not null,
  subject text not null,
  body text not null,
  event_ids bigint[] not null default '{}',
  business_date date not null,
  status text not null default 'queued' check (status in ('queued','sent','failed','cancelled')),
  attempts integer not null default 0,
  last_error text,
  sent_at timestamptz,
  /*audit*/
);
create index alert_outbox_status_idx on alert_outbox (status, id);
create index alert_outbox_events_idx on alert_outbox using gin (event_ids);

-- ---- tasks ----

alter table task add column priority text not null default 'normal' check (priority in ('low','normal','high'));
alter table task add column recurrence text not null default 'none' check (recurrence in ('none','daily','weekly','monthly','quarterly','yearly'));
-- the task this one followed when a repeating task was completed
alter table task add column recurs_from_id bigint;
-- a reconciliation break (by lineage) or an alert the task is about, beside the client record in entity_kind / entity_id
alter table task add column link_kind text check (link_kind in ('recon_break','alert_event'));
alter table task add column link_id bigint;
alter table task add constraint task_link_both check ((link_kind is null) = (link_id is null));
create index task_link_idx on task (link_kind, link_id) where link_kind is not null;
create unique index task_recurs_from_key on task (recurs_from_id) where recurs_from_id is not null;
