-- Performance: how a composite is built. The defaults keep every existing composite as it was.

-- daily: an account counts on every day from entry_date to exit_date.
-- full_months: it joins at the start of its first full calendar month and leaves at the end of its last full month.
alter table composite add column membership_rule text not null default 'daily' check (membership_rule in ('daily', 'full_months'));

-- An account worth less than this at the start of a month is left out of the composite for that month. Empty = no minimum.
alter table composite add column minimum_assets numeric(20, 4) check (minimum_assets is null or minimum_assets >= 0);

-- Internal dispersion is shown for a year only when at least this many accounts were in the composite all year.
alter table composite add column dispersion_min_accounts integer not null default 6 check (dispersion_min_accounts >= 2);
