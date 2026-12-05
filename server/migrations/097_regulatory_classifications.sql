-- Classifications the regulator's formats need and the masters do not carry. They are mapping tables owned by the
-- regulatory module, so the client, strategy and security masters stay as they are.

-- Investor category of an account, as the formats break clients down.
create table regulatory_account_class (
  /*id*/,
  account_id bigint not null unique references account (id) on delete cascade,
  -- portfolio manager monthly report: domestic PF/EPFO, corporates, non-corporates; foreign non-residents, FPI, others
  investor_category text check (investor_category in ('pf_epfo','corporate','non_corporate','non_resident','fpi','foreign_other') or investor_category is null),
  -- alternative fund activity report: one of the investor columns of the investor tables (see formats/classify.js)
  aif_investor_category text,
  -- investment adviser periodic report: individual or non-individual; resident, non-resident or FPI
  ia_client_category text check (ia_client_category in ('ind_resident','ind_non_resident','ind_fpi','non_ind_resident','non_ind_non_resident','non_ind_fpi') or ia_client_category is null),
  -- an associate or group company of the firm (disclosure document, client representation)
  is_associate boolean not null default false,
  note text,
  /*audit*/
);

-- How a strategy is reported as an investment approach.
create table regulatory_strategy_class (
  /*id*/,
  strategy_id bigint not null unique references strategy (id) on delete cascade,
  sebi_strategy text check (sebi_strategy in ('equity','debt','hybrid','multi_asset') or sebi_strategy is null),
  approach_name text,
  -- the benchmark reported for the approach; empty uses the strategy's own benchmark
  benchmark_id bigint references benchmark (id),
  note text,
  /*audit*/
);

-- How a security is reported where the formats ask for more than the security master holds.
create table regulatory_security_class (
  /*id*/,
  security_id bigint not null unique references security (id) on delete cascade,
  pms_asset_bucket text check (pms_asset_bucket in ('equity_listed','equity_unlisted','plain_debt_listed','plain_debt_unlisted','structured_debt_listed','structured_debt_unlisted',
    'derivatives_equity','derivatives_commodity','derivatives_others','mutual_funds','others') or pms_asset_bucket is null),
  aif_investee_type text,
  aif_security_type text,
  aif_sector text,
  temporary_investment boolean,
  note text,
  /*audit*/
);

-- Complaints: where the complaint came from, which registered activity it is about, and the category of a
-- complainant who has no account.
alter table complaint
  add column source text not null default 'direct' check (source in ('direct','scores','other')),
  add column activity text check (activity in ('pms','aif','ia') or activity is null),
  add column investor_category text check (investor_category in ('pf_epfo','corporate','non_corporate','non_resident','fpi','foreign_other') or investor_category is null),
  add column impersonation boolean not null default false;

insert into parameter (category, key, value, data_type, description) values
  ('Compliance', 'regulatory_pms_registration_no', '', 'text', 'Portfolio manager registration number printed on regulatory formats'),
  ('Compliance', 'regulatory_aif_name', '', 'text', 'Name of the alternative investment fund as registered, printed on the fund activity report'),
  ('Compliance', 'regulatory_aif_registration_no', '', 'text', 'Alternative investment fund registration number'),
  ('Compliance', 'regulatory_aif_category', '', 'text', 'Category and sub-category of the alternative investment fund, as worded in the activity report (for example: Category-2 AIF)'),
  ('Compliance', 'regulatory_ia_registration_no', '', 'text', 'Investment adviser registration number')
on conflict (key) do nothing;
