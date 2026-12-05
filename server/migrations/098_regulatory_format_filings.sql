-- Filing register for output generated in a regulator's layout: what was generated, from which template version,
-- by whom, the hash of each file, and its review and filing.
create table regulatory_format_filing (
  /*id*/,
  format_code text not null,
  template_version text not null,
  period_from date not null,
  period_to date not null,
  subject_kind text not null default 'firm' check (subject_kind in ('firm','account')),
  subject_id bigint,
  subject_label text,
  status text not null default 'generated' check (status in ('generated','reviewed','filed')),
  -- the filled layout as generated, the validation findings and the cross-checks at that moment
  document jsonb not null,
  validation jsonb not null default '[]',
  cross_checks jsonb not null default '[]',
  file_name text not null,
  file_xlsx bytea not null,
  file_csv bytea not null,
  sha256_xlsx text not null,
  sha256_csv text not null,
  generated_by bigint,
  generated_at timestamptz not null default now(),
  reviewed_by bigint,
  reviewed_at timestamptz,
  filed_on date,
  filed_by bigint,
  filing_reference text,
  notes text,
  /*audit*/,
  check (period_to >= period_from)
);
create index regulatory_format_filing_idx on regulatory_format_filing (format_code, period_to desc, id desc);
