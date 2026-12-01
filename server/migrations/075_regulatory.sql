-- Regulatory and compliance reporting: complaints register, related parties, filing packs.

insert into parameter (category, key, value, data_type, description) values
  ('Compliance', 'regulatory_disclosure_disclaimer',
   'This statement is prepared from the records of the portfolio manager for the information of the client. Past performance is not a guarantee of future returns. Investments in securities are subject to market risks and the value of the portfolio may go up or down. Please report any discrepancy within thirty days of receiving this statement.',
   'text', 'Disclaimer paragraph printed on the investor disclosure statement'),
  ('Compliance', 'regulatory_security_limit_pct', '10', 'decimal', 'Large holdings report: a security above this percent of a portfolio is listed'),
  ('Compliance', 'regulatory_issuer_limit_pct', '15', 'decimal', 'Large holdings report: an issuer above this percent of all assets is listed')
on conflict (key) do nothing;

create table complaint (
  /*id*/,
  received_date date not null,
  account_id bigint references account (id),
  complainant_name text not null,
  category text not null default 'other' check (category in ('service','reporting','fees','performance','transactions','mis_selling','other')),
  description text not null,
  status text not null default 'open' check (status in ('open','resolved')),
  resolved_date date,
  resolution text,
  /*audit*/,
  check (resolved_date is null or resolved_date >= received_date),
  check ((status = 'resolved') = (resolved_date is not null))
);
create index complaint_received_idx on complaint (received_date);

create table related_party (
  /*id*/,
  security_id bigint references security (id),
  issuer_id bigint references issuer (id),
  relationship text not null,
  note text,
  valid_from date not null default '1900-01-01',
  valid_to date,
  /*audit*/,
  check (security_id is not null or issuer_id is not null),
  check (valid_to is null or valid_to >= valid_from)
);

create table regulatory_filing (
  /*id*/,
  kind text not null check (kind in ('portfolio_manager','alternative_fund')),
  period_from date not null,
  period_to date not null,
  strategy_id bigint references strategy (id),
  status text not null default 'draft' check (status in ('draft','reviewed','filed')),
  prepared_by bigint,
  reviewed_by bigint,
  reviewed_at timestamptz,
  filed_on date,
  filed_by bigint,
  -- the figures as they stood when the pack was built: { title, period, sections: [{ key, title, tables, notes }] }
  snapshot jsonb not null default '{}',
  notes text,
  /*audit*/,
  check (period_to >= period_from)
);
create index regulatory_filing_period_idx on regulatory_filing (period_to desc, id desc);
