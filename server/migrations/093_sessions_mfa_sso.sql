-- Server-side sessions, two-step sign-in (TOTP) and single sign-on.

-- One row per sign-in. Its id is the `sid` claim of the session token: a token is only good while its row is
-- neither revoked nor expired nor idle for too long. Signing out revokes the row.
create table user_session (
  id uuid primary key,
  user_id bigint not null references app_user (id) on delete cascade,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null,
  ip text,
  user_agent text,
  method text not null default 'password' check (method in ('password', 'sso')),
  -- true while the user must set up two-step sign-in before doing anything else
  mfa_pending boolean not null default false,
  revoked_at timestamptz,
  revoked_reason text
);
create index user_session_user_idx on user_session (user_id, revoked_at, expires_at);

-- Two-step sign-in. `secret` and `pending_secret` are encrypted with the data key; `last_step` is the last
-- 30-second step a code was accepted for, so that a code cannot be used twice.
create table user_mfa (
  user_id bigint primary key references app_user (id) on delete cascade,
  secret text,
  enabled_at timestamptz,
  last_step bigint,
  pending_secret text,
  pending_at timestamptz,
  updated_at timestamptz not null default now()
);

-- Single-use recovery codes, stored as SHA-256 hashes (the codes are random, 80 bits each).
create table user_recovery_code (
  /*id*/,
  user_id bigint not null references app_user (id) on delete cascade,
  code_hash text not null,
  created_at timestamptz not null default now(),
  used_at timestamptz,
  unique (user_id, code_hash)
);

-- A single sign-on attempt in flight, from "start" to the one-time code the web app exchanges for a session.
-- Only hashes of the state, the browser key and the one-time code are stored; the PKCE verifier is encrypted.
create table sso_login (
  state_hash text primary key,
  nonce text not null,
  code_verifier text not null,
  browser_hash text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  callback_at timestamptz,
  user_id bigint references app_user (id) on delete cascade,
  code_hash text unique,
  code_expires_at timestamptz,
  exchanged_at timestamptz
);
create index sso_login_expires_idx on sso_login (expires_at);
