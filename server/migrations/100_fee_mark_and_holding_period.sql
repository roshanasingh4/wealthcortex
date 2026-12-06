-- 1. Performance fee already charged against a high-water mark that never resets, kept per unit.
-- An amount cannot follow deposits and withdrawals; a per-unit figure does, like the mark itself.
-- Null on rows written before this column existed: the fee run works it out from fees_charged and
-- the units held on the date of the mark.
alter table high_water_mark add column fees_charged_per_unit numeric(24,10);

-- 2. Holding period (short or long term) by kind of security.
-- Rule set: Income-tax Act, 2025 s.2(101) and s.76 (in force from 1 April 2026, tax year 2026-27), which
-- carry over s.2(42A) and s.50AA of the 1961 Act as amended by the Finance (No. 2) Act, 2024:
--   more than 12 months: securities listed on a recognised stock exchange in India, units of
--                        equity-oriented funds, zero coupon bonds;
--   more than 24 months: every other capital asset (unlisted shares, gold, fund units that are
--                        neither equity oriented nor "specified");
--   always short term:   units of specified (debt-oriented) mutual funds acquired on or after
--                        1 April 2023, market linked debentures, unlisted bonds and debentures.
-- Only the short/long classification is modelled, not rates, indexation or grandfathering.
-- A firm that books by other rules changes the class of a detailed security type (Reference data)
-- and the parameters below. See docs/calculation-review.md section 2.
alter table security_subtype add column holding_period_class text
  check (holding_period_class in ('equity', 'by_listing', 'debt', 'specified_fund', 'always_short', 'other'));
comment on column security_subtype.holding_period_class is
  'equity: equity threshold. by_listing: listed threshold when the security has an exchange, else the other threshold. debt: listed threshold when listed, always short term when not. specified_fund: always short term when acquired on or after the parameter date, older units as by_listing. always_short: never long term. other: the other threshold. Null: equity when equity_oriented, else other.';

update security_subtype set holding_period_class = v.cls
from (values
  ('EQ_LISTED', 'equity'), ('EQ_ETF', 'equity'), ('MF_EQ_OPEN', 'equity'),
  ('EQ_PREF', 'by_listing'), ('GOLD_SGB', 'by_listing'), ('GOLD_ETF', 'by_listing'),
  ('MMD_TBILL', 'by_listing'), ('MMD_CP', 'by_listing'), ('MMD_CD', 'by_listing'),
  ('BOND_CORP', 'debt'), ('BOND_GSEC', 'debt'), ('BOND_TAXFREE', 'debt'),
  ('MF_DEBT_OPEN', 'specified_fund'), ('MF_LIQUID', 'specified_fund'),
  ('MLD_STD', 'always_short'),
  ('EQ_UNLISTED', 'other'), ('MF_HYB_OPEN', 'other'), ('AIF_UNIT', 'other')
) as v(code, cls)
where security_subtype.code = v.code and security_subtype.holding_period_class is null;

-- The 36-month class was withdrawn for transfers on or after 23 July 2024. Only an untouched default is moved.
update parameter set value = '730' where key = 'debt_long_term_days' and value = '1095';
update parameter set description = 'Holding days after which gains on unlisted and other assets (unlisted shares, gold, fund units that are neither equity oriented nor debt oriented) are long term. 730 = more than 24 months'
  where key = 'debt_long_term_days';
update parameter set description = 'Holding days after which gains on equity shares and equity-oriented fund units are long term. 365 = more than 12 months'
  where key = 'equity_long_term_days';
insert into parameter (category, key, value, data_type, description) values
  ('Accounting', 'listed_long_term_days', '365', 'integer',
   'Holding days after which gains on other listed securities (listed bonds and debentures, government securities, listed gold and preference instruments) are long term. 365 = more than 12 months'),
  ('Accounting', 'specified_fund_short_term_from', '2023-04-01', 'date',
   'Units of debt-oriented (specified) mutual funds acquired on or after this date are always short term. Empty = treat them like any other fund unit'),
  ('Accounting', 'unlisted_debt_always_short_term', 'true', 'boolean',
   'Unlisted bonds and debentures (a debt security with no exchange) are always short term. Off = long term after the period for other assets')
on conflict (key) do nothing;
