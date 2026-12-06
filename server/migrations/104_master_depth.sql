-- Client and security master depth: KYC validity, nominee and bank details, identifier checks,
-- listing status, former identifiers and price source priority.

alter table account add column kyc_verified_on date;
alter table account add column kyc_valid_until date;
create index account_kyc_valid_idx on account (kyc_valid_until) where kyc_valid_until is not null;

alter table account_nominee add column date_of_birth date;
alter table account_nominee add column guardian_relationship text;

alter table account_bank add column ifsc text;
alter table account_bank add column holder_name text;
alter table account_bank add column active boolean not null default true;

alter table security add column listing_status text not null default 'listed'
  check (listing_status in ('listed','unlisted','suspended','delisted'));
alter table security add column listing_status_date date;

-- Identifiers a security used to have, so that an old code or ISIN in a file or a search still finds it.
create table security_identifier_history (
  /*id*/,
  security_id bigint not null references security (id) on delete cascade,
  kind text not null check (kind in ('code','isin','name')),
  value text not null,
  -- the last day the identifier was in use
  valid_until date not null,
  note text,
  /*audit*/
);
create index security_identifier_history_security_idx on security_identifier_history (security_id);
create index security_identifier_history_value_idx on security_identifier_history (kind, upper(value));

insert into parameter (category, key, value, data_type, description) values
  ('Account opening', 'validate_tax_id_format', 'false', 'boolean',
   'Check that an owner''s or joint holder''s tax ID has the ten-character shape of a permanent account number'),
  ('Account opening', 'allow_duplicate_tax_id', 'false', 'boolean',
   'Allow two owners to carry the same tax ID'),
  ('Account opening', 'kyc_review_days', '30', 'integer',
   'How many days ahead the KYC review list looks for validity dates that are about to pass'),
  ('Prices', 'price_source_priority', '', 'text',
   'Price sources in order of preference, separated by commas. When a security has several prices for a day the first source listed wins; empty = the price entered last'),
  ('Prices', 'price_change_alert_pct', '20', 'decimal',
   'A new price that differs from the previous one by more than this percent is flagged for review')
on conflict (key) do nothing;
