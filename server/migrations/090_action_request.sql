-- Second approver for actions one authorised user could previously take alone (see server/src/lib/secondApproval.js):
-- one person asks with a reason, a different checker or administrator approves, and only then does it happen.

insert into parameter (category, key, value, data_type, description) values
  ('General', 'second_approval_required', 'true', 'boolean',
   'Fee credit notes, cancelling a posted fee run, superseding a published NAV, deleting a posted import batch and paying a fund distribution wait for a second person to approve (keep this on)')
on conflict (key) do nothing;

create table action_request (
  /*id*/,
  kind text not null,                       -- registered in code: fee_credit_note, fee_run_cancel, nav_supersede, ...
  target_table text not null,
  target_id bigint not null,
  target_label text not null,               -- what the request is about, as shown in the inbox
  target_path text,                         -- where the web app shows that object, e.g. /fees/runs/12
  summary text,                             -- what would happen, in a few words
  payload jsonb not null default '{}',      -- the inputs of the action, checked when the request was made
  reason text not null check (length(btrim(reason)) > 0),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'withdrawn', 'stale')),
  requested_by bigint not null,
  requested_at timestamptz not null default now(),
  decided_by bigint,
  decided_at timestamptz,
  decision_reason text,
  result jsonb,                             -- what the approved action created or changed (ids only)
  /*audit*/,
  -- Nobody approves or rejects their own request, whatever the application does.
  constraint action_request_second_person check (status not in ('approved', 'rejected') or (decided_by is not null and decided_by <> requested_by)),
  constraint action_request_decided check (status = 'pending' or decided_at is not null)
);
-- One open request per action and object.
create unique index action_request_one_pending on action_request (kind, target_table, target_id) where status = 'pending';
create index action_request_target on action_request (target_table, target_id);
create index action_request_status on action_request (status, requested_at);
