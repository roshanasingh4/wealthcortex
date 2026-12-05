-- Feeds: files in the layouts exchanges, AMFI and mutual fund registrars publish, read without a mapping step.
-- A feed run is one file: parsed, matched against the masters, previewed, then committed as an import batch
-- (the imports module validates, approves, posts and undoes it).

create table feed_run (
  /*id*/,
  -- a connector code (nse_cm_bhavcopy, amfi_nav, ...) or 'profile' for a file read with a layout profile
  feed_code text not null,
  profile_id bigint,
  -- which published layout the heading row matched, and that layout's version
  layout text,
  layout_version text,
  origin text not null default 'upload' check (origin in ('upload', 'download')),
  source_url text,
  file_name text,
  file_hash text not null,
  file_size integer not null default 0,
  -- first and last date found in the rows
  date_from date,
  date_to date,
  status text not null default 'preview' check (status in ('preview', 'committed', 'discarded', 'failed')),
  total_rows integer not null default 0,
  -- rows that will be (or were) handed to the import batch
  matched_rows integer not null default 0,
  -- security master feeds: rows for instruments not in the master yet
  new_rows integer not null default 0,
  -- rows whose instrument, account or transaction type is not known; never dropped, listed in feed_run_item
  unmatched_rows integer not null default 0,
  ignored_rows integer not null default 0,
  skipped_rows integer not null default 0,
  error_rows integer not null default 0,
  -- the import template the rows go to, and the batch made at commit
  template_code text,
  batch_id bigint,
  options jsonb not null default '{}',
  -- { notes[], columns[], sample[], validation{} }
  summary jsonb not null default '{}',
  -- the file itself while the run is a preview; cleared when the run is committed or discarded
  content bytea,
  uploaded_by bigint,
  uploaded_at timestamptz not null default now(),
  committed_by bigint,
  committed_at timestamptz,
  discarded_by bigint,
  discarded_at timestamptz,
  error text,
  /*audit*/
);
create index feed_run_feed_idx on feed_run (feed_code, uploaded_at desc);
create index feed_run_hash_idx on feed_run (file_hash);

-- Everything of a run that did not go straight through: one row per unknown instrument, account or
-- transaction type (however many lines of the file it is on), per line that could not be read, and per line
-- that was left out on purpose with the reason.
create table feed_run_item (
  /*id*/,
  run_id bigint not null references feed_run (id) on delete cascade,
  -- first line of the file this is about
  line_no integer,
  kind text not null check (kind in ('instrument', 'account', 'txn_type', 'row')),
  status text not null check (status in ('unmatched', 'new', 'error', 'ignored', 'skipped', 'loaded')),
  -- what identifies it across files, e.g. 'isin:INE000A01010' or 'cams_folio:1234567/89'
  key text not null default '',
  label text,
  field text,
  message text,
  occurrences integer not null default 1,
  data jsonb not null default '{}',
  /*audit*/
);
create index feed_run_item_idx on feed_run_item (run_id, status, kind, line_no);

-- What an identifier in a feed means here: the security or account it stands for, or that it is known and
-- deliberately not loaded. Made when someone resolves an unmatched row, and used by every later run.
create table feed_alias (
  /*id*/,
  kind text not null check (kind in ('instrument', 'account')),
  -- isin, nse_symbol, bse_code, amfi_code, nse_contract, cams_product, kfintech_product, cams_folio, kfintech_folio
  scheme text not null,
  value text not null,
  action text not null default 'map' check (action in ('map', 'ignore')),
  security_id bigint references security (id) on delete cascade,
  account_id bigint references account (id) on delete cascade,
  note text,
  /*audit*/,
  check (action = 'ignore' or (kind = 'instrument' and security_id is not null) or (kind = 'account' and account_id is not null))
);
create unique index feed_alias_key on feed_alias (kind, scheme, upper(value));

-- How a registrar's transaction codes become transaction types here. Data, not code: edit it on the
-- "Registrar transaction types" screen.
create table feed_txn_type_map (
  /*id*/,
  registrar text not null check (registrar in ('cams', 'kfintech')),
  code text not null,
  description text,
  -- exact: the code as it stands. prefix: any code that starts with it (the longest mapped prefix wins).
  match text not null default 'exact' check (match in ('exact', 'prefix')),
  -- post: becomes txn_type_code. ignore: left out, counted. review: stops the commit until someone decides.
  action text not null default 'post' check (action in ('post', 'ignore', 'review')),
  txn_type_code text,
  active boolean not null default true,
  /*audit*/,
  check (action <> 'post' or txn_type_code is not null)
);
create unique index feed_txn_type_map_key on feed_txn_type_map (registrar, upper(code));
comment on table feed_txn_type_map is 'reference';

-- A layout a firm defines once for a custodian, bank or broker whose files follow no public standard:
-- where the heading row is, which heading feeds which field of an import template, fixed values and code
-- translations.
create table feed_profile (
  /*id*/,
  name text not null,
  source_name text,
  custodian_id bigint references custodian (id),
  template_code text not null,
  -- { skip_lines, delimiter, sheet, date_order: 'DMY' | 'MDY' | 'YMD' }
  settings jsonb not null default '{}',
  -- { "<heading in the file>": "<template column key>" }
  mapping jsonb not null default '{}',
  -- { "<template column key>": "<value used for every row>" }
  constants jsonb not null default '{}',
  -- { "<template column key>": { "<value in the file>": "<value to load>" } }
  translations jsonb not null default '{}',
  active boolean not null default true,
  notes text,
  /*audit*/
);
create unique index feed_profile_name_key on feed_profile (lower(name));

-- Where a feed can be downloaded from. Nothing is fetched unless the firm switches the `feeds_auto_download`
-- parameter on and enables the source.
create table feed_source (
  /*id*/,
  feed_code text not null unique,
  -- {YYYY} {MM} {DD} {YYYYMMDD} {DDMMYYYY} {MON} are replaced with the business date
  url_template text not null,
  enabled boolean not null default false,
  -- commit a downloaded file without waiting for a person (only feeds whose batches need no approval)
  auto_commit boolean not null default false,
  last_attempt_at timestamptz,
  last_business_date date,
  last_status text,
  last_message text,
  /*audit*/
);
comment on table feed_source is 'reference';
