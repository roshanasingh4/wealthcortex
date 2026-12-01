-- Security hardening: session invalidation, security events, append-only audit trail.

-- Tokens carry the user's token_version; bumping it (password change or reset, deactivation, sign-out everywhere)
-- invalidates every token issued before.
alter table app_user add column token_version integer not null default 0;
alter table app_user add column password_changed_at timestamptz;

-- Things an auditor wants that are not changes to a record: failed sign-ins, lockouts, refused actions, rate limits.
create table security_event (
  /*id*/,
  at timestamptz not null default now(),
  kind text not null,
  user_id bigint,
  login text,
  ip text,
  method text,
  path text,
  detail jsonb
);
create index security_event_at_idx on security_event (at desc);
create index security_event_kind_idx on security_event (kind, at desc);
create index security_event_user_idx on security_event (user_id, at desc);

-- The audit trail and the security events are append-only: no update or delete, whatever the application does.
create function wc_append_only() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = '42501';
end $$;

create trigger audit_log_append_only before update or delete on audit_log
  for each row execute function wc_append_only();
create trigger security_event_append_only before update or delete on security_event
  for each row execute function wc_append_only();
