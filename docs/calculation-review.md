# Calculation review

What each core calculation does, where the rule comes from, how it was checked independently, what
was found and fixed, and what still needs a domain expert or a comparison with real data.

Read this with a sceptical eye. The review was done without real data and without a tax or fund
accounting professional. It establishes that the code does what the cited rule says on the cases
tested; it does not establish that the cited rule is the one your firm, your auditor or the current
Finance Act applies. Every section ends with what is still open.

## How the review was done

- For each calculation an **independent reference implementation** was written in
  `server/test/reference/*.ref.js`, deliberately in a different way from production: exact integer
  or rational arithmetic instead of decimal division, one-day-at-a-time loops instead of closed
  forms, brute-force root search instead of Newton's method.
- **Worked examples** from public sources are asserted against both sides.
- **Differential tests** (`*.diff.test.js`) generate seeded, deterministic random scenarios
  (`rng.js`; the seed is in every failure message) and require production to equal the reference,
  to the last stored decimal unless a tolerance is stated.
- A disagreement was resolved from the cited rule. Where production was wrong it was fixed and a
  regression test added. Where the behaviour is a convention with more than one defensible answer
  it is listed under "needs confirmation" and not changed.

Run them: `WC_TEST_DB=<your test db> npx vitest run test/reference` from `server/` (about 45 s;
`valuation.diff.test.js` needs the database, the others are pure).

Rule set date: the holding-period classification (section 2) follows the Income-tax Act, 2025 as in
force from 1 April 2026 (tax year 2026-27), which carries over the 1961 Act as amended by the Finance
(No. 2) Act, 2024; it was implemented in December 2026. Everything else that cites the 1961 Act is as
understood when first reviewed. **Tax rules change with every budget; re-check before relying on any
tax figure.**

## Findings and fixes

| # | Where | What was wrong | Before | After |
|---|---|---|---|---|
| 1 | `transactions/engine.js` (`isLongTerm`, `longTermFrom`), `accounting/books.js` `openLots` | Long term was "holding days > 365 (or 1095)". A sale exactly 12 months after purchase is short term, but when the 12 months contain a 29 February they are 366 days. | Bought 15 Jan 2024, sold 15 Jan 2025 (366 days): **long** | **short**; long from 16 Jan 2025. Thresholds that are whole years (365, 730, 1095) are counted in calendar months; any other threshold remains a day count |
| 2 | `corporate-actions/plan.js` `planBonus` | Bonus units took the acquisition date of the lot they were issued on. Under s.2(42A) Explanation 1(i)(f) they are held from allotment. This also put them ahead of later purchases in first-in-first-out order. | 100 bought 10 Apr 2024, 1:2 bonus 15 Jan 2025, sold 20 Apr 2025: bonus units 375 days, **long** | bonus units 95 days, **short**, and sold after the December 2024 purchase. Parameter `bonus_units_inherit_acquisition_date` (default false) restores the earlier behaviour for books not kept for Indian tax |
| 3 | `corporate-actions/plan.js` `allocate` | Fractional remainders were compared after a 40-digit division, so two lots with the same exact remainder could compare unequal and the spare whole unit went to the wrong lot. | 2 for 3 on lots of 1 and 10: `[0, 7]` | `[1, 6]` (earliest lot on a tie, as documented). Totals were always right |
| 4 | `valuation/service.js` `valuationAsOf`, `rebuildDaily` | Accrued interest paid when a bond is bought (held in the RECEIVABLE ledger account) was not part of the account's value; daily accruals only start at purchase. A bond bought between coupons lost value on the day it was bought and regained it on the coupon date, distorting NAV and time-weighted return. | 100 bonds bought at par with 1,315.07 accrued, from 200,000 cash: net value **198,684.93** | **200,000.00**; no jump on the coupon date. Counted only while the security is still held |
| 5 | `processing/accruals.js` `dailyInterest` (new), `accrueInterest` | 30/360 is not additive day by day. Accruing one day at a time gave the 31st of a month no interest, where the convention applied from the last coupon date gives it a day (when the coupon day is before the 30th). | 100 bonds of 1,000 at 9%, coupons on the 15th, accrued on 31 Mar 2025: **1,875.00** (75 days) | **1,900.00** (76 days). Unchanged on every other day and for the actual-day conventions |
| 6 | `processing/accruals.js` `accruedInterest` | The year fraction was divided before multiplying, so an amount exactly half way in the fourth decimal could round down. | 33,764.38835 → **33,764.3883** | **33,764.3884** |
| 7 | `performance/returns.js` `xirr` | When Newton's method failed, the bisection bracket stopped at a rate of 1,000,000, so a valid root above it returned null. | flows of seed 12: **null** | **118,935,781** (the only root). Bracket extended to 1e18 |
| 8 | `performance/service.js` `calcPeriod` (xirr method) | The annual rate was compounded to the period end even when the account was emptied earlier. | 1,000 in, 1,100 out after 29 days, 365-day period: period return **231.9%** | **10.0%** (compounded from first to last cash flow) |
| 9 | `fees/calc.js` `performanceFee`, `hwm_reset: 'never'` | The fee already charged against a mark that never resets was kept as an amount. An amount does not follow the units: after a deposit the same gain was billed again on the new units, and after a withdrawal later gains went unbilled. | Mark 100, 10,000 units at 120, 40,000 charged. A deposit at 120 doubles the units, no gain since: **40,000 charged again**. Half withdrawn instead, then 120 to 126 on 5,000 units: **0** (and nothing until 140) | Kept per unit (`high_water_mark.fees_charged_per_unit`, migration 100): **0** after the deposit, then 24,000 on a rise to 126 (20% of the 120,000 gained); **6,000** after the withdrawal (20% of the 30,000 gained) |
| 10 | same, crystallisation on a withdrawal | The crystallised line ignored what the units leaving had already been charged, and the crystallised amount was then counted as charged on the units that stayed. | 4 a unit already charged; 2,000 units leave at 120: **8,000 charged again** | **no line**; at 125 the line is (5 − 4) × 2,000 = 2,000. The per-unit figure of the units that stay is not changed by a crystallised fee |
| 11 | same, `pending_deduction` equal to (or above) the closing value | The unit value after the deduction was 0 and the units 0 / 0. | fee 0.00 with `detail.units` and `detail.excess_value` **`'NaN'`** | fee 0.00, `units` `0.000000`, `excess_value` `0.0000`, and a note that the other fees of the invoice take up the whole closing value |
| 12 | `alerts/conditions.js`, `alerts/evaluate.js`, `reports/definitions/income.js` | "Lots turning long term" added `threshold + 1` days of their own, so it disagreed with the books by a day when the months contain a 29 February (fix 1), and listed securities that are never long term. | Bought 17 May 2022 on a 36-month threshold: alert said **17 May 2025** | **18 May 2025**, from the shared `longTermOn`; a lot that is never long term is left out |
| 13 | `transactions/engine.js` (`holdingRule`, `longTermOn`, `termOf`), `transactions/service.js` `termThresholds`, every caller | Long term was decided from one flag: 12 months for equity-oriented subtypes, 36 months for everything else. The 36-month class no longer exists, listed bonds belong to the 12-month class, and some debt instruments are never long term. | A listed bond sold after 13 months: **short**. A debt fund bought in 2024 and sold after 37 months: **long**. Unlisted shares after 25 months: **short** | **long**, **short**, **long**. See section 2 for the rule set, the classes, the parameters and what remains open |

Fixes 5 and 6 are in the `processing` module and fix 2 changes a behaviour an earlier brief asked
for; both are called out for the coordinator. Fixes 1, 2, 4 and 13 change figures in existing books:
after deploying, rebuild lots (`rebuildLots`) for pairs with closures near a boundary or in a class
whose rule changed (the term of a closure is stored when the sale is posted, so earlier sales keep
the term they were given until then), and rebuild daily values (`POST /api/valuation/rebuild`) for
accounts holding bonds bought with accrued interest. Fixes 9 and 10 change what the next fee run
bills for an account on a template with a mark that never resets; nothing already invoiced is
restated. A mark written before fix 9 has only the amount: the fee run turns it into a per-unit
figure with the units held on the date of the mark.

Reported, not fixed:

- XIRR roots below -99.9999% return null (a 5% loss in one day has no reportable annual rate).
- Performance fee, both reset modes: a deposit made during a performance period is charged at the
  period end for the whole rise of the unit value over the period, including the part before it came
  in (see section 7, "Open").

## 1. Tax lots and realised gains

**Method.** Lots are opened by purchases and consumed by sales in the account's method: FIFO and
LIFO by acquisition date, then opening date, then transaction; highest cost by remaining cost per
unit; average cost by taking from every open lot in proportion. Cost = consideration + brokerage +
taxes + other charges. Proceeds = consideration − charges, shared across the lots sold by quantity,
the last lot taking the rounding remainder. Money is 4 decimals, quantity 6.

**Sources.** Income-tax Act 1961 s.48 (cost of acquisition and expenses of transfer); s.45(2A) and
CBDT Circular 768 of 24 June 1998 (first in, first out for dematerialised holdings); weighted
average cost as in Ind AS 2 para 25. LIFO and highest cost are management-reporting methods with no
standing for Indian tax.

**Tested.** `lots.diff.test.js`: hand-checked two-buys-one-sale under all four methods; 400 seeded
books per method (3 to 40 transactions, fractional units, same-day trades) compared closure by
closure and lot by lot; conservation of quantity, cost and proceeds on 400 more.

**Findings.** None in matching or gains.

**Open.**
- Securities transaction tax is included in cost and deducted from proceeds here. For capital
  gains tax STT is not deductible (s.48, proviso). The books are right as accounts; a tax
  computation would need STT kept apart. *Needs a tax professional.*
- Fraction cash on a corporate action is booked as other income and does not reduce cost.
- One currency only; `fx_rate` is stored and not applied.

## 2. Holding period (short and long term)

**Rule set implemented.** Income-tax Act, 2025, in force from 1 April 2026 (tax year 2026-27):
s.2(101) (short-term capital asset) and s.76 (gains always treated as short term). These carry over
s.2(42A) and s.50AA of the Income-tax Act, 1961 as amended by the Finance (No. 2) Act, 2024 for
transfers on or after 23 July 2024. Implemented in December 2026. **Only the short or long
classification is modelled: no tax rates, no indexation, no grandfathering, no exemptions.**

| Kind of asset | Long term when held for more than | Class here |
|---|---|---|
| Equity shares listed on a recognised stock exchange in India, units of equity-oriented funds, equity ETFs | 12 months | `equity` |
| Other securities listed on a recognised stock exchange in India: listed bonds and debentures, government securities, listed preference shares, gold ETFs, sovereign gold bonds; zero coupon bonds | 12 months | `debt` or `by_listing`, when the security has an exchange |
| Every other capital asset: unlisted shares, unlisted preference shares, physical gold, units of funds that are neither equity oriented nor specified (hybrid funds, alternative fund units), anything else | 24 months | `other`, or `by_listing` without an exchange |
| Units of a specified mutual fund (more than 65% in debt and money market instruments, or a fund of such funds) acquired on or after 1 April 2023 | never: always short term | `specified_fund` |
| Market linked debentures | never | `always_short` |
| Unlisted bonds and unlisted debentures, transferred, redeemed or matured on or after 23 July 2024 | never | `debt`, when the security has no exchange |

**Method.** Each detailed security type (`security_subtype.holding_period_class`, editable under
Reference data) names a class; migration 100 sets the classes of the types that ship, and a type
without a class falls back to `equity` when flagged equity oriented, else `other`. The periods and
switches are parameters (category Accounting), so a firm that books by other rules changes data,
not code:

| Parameter | Default | Meaning |
|---|---|---|
| `equity_long_term_days` | 365 | the `equity` class |
| `listed_long_term_days` | 365 | other listed securities |
| `debt_long_term_days` | 730 (was 1095; migration 100 moves only an untouched 1095) | every other asset. The key keeps its old name |
| `specified_fund_short_term_from` | 2023-04-01 | debt fund units acquired from this date are always short term; empty = treat them as any other fund unit |
| `unlisted_debt_always_short_term` | true | off = unlisted bonds are long term after the period for other assets |

"Listed" is read from the security itself: a security with an exchange is listed. A period that is
a whole number of years is counted in calendar months from the acquisition date (fix 1); the day of
sale is not counted. `engine.js` exports `holdingRule(security, thresholds)`, `longTermOn(acquired,
rule)` and `termOf(acquired, date, rule)`; the books (`applyTxn`), unrealised gains (`openLots`), the
alert and report "lots turning long term" and the parallel run all go through them.

**Sources.** Income-tax Act, 2025, s.2(101) and s.76, and the corresponding s.2(42A) and s.50AA of
the 1961 Act; Finance (No. 2) Act, 2024 (the 12 and 24 month periods, withdrawal of the 36-month
class, unlisted bonds and debentures brought under s.50AA, the 65% definition of a specified mutual
fund). Those are the texts the rules come from, and the ones to check against. **They were not read
directly:** the Income Tax Department's pages for these sections (incometaxindia.gov.in) refused the
request from the build environment (HTTP 403), so the table above was put together from published
reproductions of s.76 and from several professional summaries of s.2(101) that agree with each
other. In particular the exact wording of the 12-month list in s.2(101) was not seen. Check the
table against the Act before relying on it.

**Tested.** `transactions.test.js`: boundaries through the posting service for a listed bond (365
days short, 366 long), unlisted shares (730 short, 731 long), an unlisted bond (short after seven
years; long when the switch is off), debt fund units bought the day before and on 1 April 2023, a
listed market linked debenture, a changed parameter; every class, listed and unlisted, as pure
cases. `lots.diff.test.js`: 18 boundary cases (exactly 12, 24 and 36 months, with and without a
leap day, bought on 29 February and on month ends); every acquisition date over nine years on both
sides of the boundary for 1, 2 and 3 years; terms in the 1,600 random books of section 1.

**Findings.** Fixes 1, 12 and 13.

**Not sure of, and open.**
- **The rules are not date-versioned.** One rule set applies to every sale whatever its date. A sale
  before 23 July 2024 posted or rebuilt now is classified by today's rules (a bond sold in 2023
  after 30 months shows as long term when listed, where the law then said 36 months). Books that
  must reproduce old years need the old parameters for that rebuild, or the stored terms left alone.
- **Which funds are "specified".** The class is set per detailed security type: the debt and liquid
  fund types that ship are `specified_fund`, hybrid funds are `other`. The 65% test is on the fund's
  actual portfolio, which the system does not hold; a conservative hybrid fund above 65% debt, or a
  fund of funds, has to be given the right type by the firm. The definition itself changed (until
  31 March 2025 it was "not more than 35% in domestic equity", which also caught gold and
  international funds); only the current one is modelled. *Needs a tax professional.*
- **Listed means "has an exchange" here.** The law says listed on a recognised stock exchange in
  India; a security listed only abroad, or one whose exchange was not filled in, is classed wrongly.
  Whether government securities and treasury bills count as listed is taken as yes when they carry
  an exchange. Treasury bills, commercial paper and certificates of deposit are `by_listing`; whether
  an unlisted one is a "bond or debenture" under s.76 was not settled (they rarely run past a year).
- **Zero coupon bonds** are in the 12-month class by name in the Act whether listed or not. An
  unlisted notified zero coupon bond is therefore wrong here (always short term); give such a type
  the class `equity` or a type of its own.
- **Sovereign gold bonds, REIT and InvIT units** are treated by listing only; their exemptions and
  special treatments are not modelled. Futures and options are classed `other`, which is moot:
  their results are normally business income, not capital gains.
- **Grandfathering of 31 January 2018** for listed equity and equity funds (cost stepped up to the
  lower of the 31 January 2018 fair market value and the sale value, when higher than actual cost) is
  **not implemented and not claimed**. Gains on lots acquired before 1 February 2018 are overstated
  for tax. The parallel run flags such lots as a likely cause.
- **Indexation** is not implemented and not claimed. It was withdrawn for transfers on or after
  23 July 2024, with a resident individual/HUF option for land and buildings acquired earlier.
- Holding periods carried over from a previous owner (gift, inheritance), from the shares of an
  amalgamating or demerged company, or on conversion, beyond what corporate actions do (section 3).
- Whether the day of sale counts, and the treatment of a purchase and sale exactly n months apart,
  follow common practice, not a ruling. *Needs a tax professional.*

## 3. Corporate actions

**Method.** See `server/src/modules/corporate-actions/README.md`. Entitlements are worked out on
the account's total holding and rounded down; whole units are shared between lots by largest
remainder.

**Sources.** s.55(2)(aa)(iiia) (bonus at nil cost); s.2(42A) Explanation 1(i)(c), (d), (f), (g)
(holding period on amalgamation, rights, bonus, demerger); s.49(2), 49(2C), 49(2D) (cost on
amalgamation and demerger); the exchange adjustment factors for corporate actions on derivatives,
(A + B) / B for a bonus A:B and the split ratio for a split, used here only as a check on the
quantity effect.

**Tested.** `corporate-actions.diff.test.js`: worked examples for bonus, split, consolidation,
merger, demerger with a cost split, rights entitlement, dividend with tax deducted, coupon and
redemption; 400 seeded holdings per kind (1 to 8 lots, whole and fractional units, eleven ratios)
compared lot by lot on quantity, cost and acquisition date; cost conservation.

**Findings.** Fixes 2 and 3.

**Open.**
- The demerger cost split is whatever percentage is entered; the company's announced ratio must be
  used. Not validated.
- A lot too small to receive a unit in a split or merger passes its cost to another lot, and its
  acquisition date is lost.
- Capital reduction was checked by worked example only, not differentially.
- Rights are an entitlement only; renunciation and the value of rights entitlements are not modelled.
- No historical price adjustment for corporate actions.

## 4. Accrued interest and day counts

**Method.** Interest = quantity × face value × coupon % × year fraction, accrued daily from the
day after purchase. ACT/365 (fixed), ACT/360, 30/360 (Bond Basis) and ACT/ACT (ISDA).

**Sources.** 2006 ISDA Definitions s.4.16 (b), (d), (e), (f); the ISDA Actual/Actual example
1 Nov 2003 to 1 May 2004 = 61/365 + 121/366 = 0.497724380567.

**Tested.** `accruals.diff.test.js`: the published example; seven 30/360 day counts from the rule;
600 random periods per convention against exact fractions (1e-15); 600 accrued-interest cases with
issue and maturity clipping to four decimals; daily rows summed since the last coupon against the
direct figure for 300 bonds per convention.

**Findings.** Fixes 5 and 6.

**Open.**
- **ACT/ACT is the ISDA variant.** Bond markets generally quote ACT/ACT ICMA (days in the coupon
  period), which gives a different figure within a coupon period that spans a year end. Indian
  government securities use 30/360; corporate bonds use actual/actual under SEBI's day-count
  circular. **ICMA is not implemented.** *Confirm which your instruments need.*
- 30E/360 and the US end-of-February rule are not implemented.
- The last coupon date is counted back from maturity in whole months; odd first or last coupons
  and business-day adjustment are not modelled.
- Discounted instruments (T-bills, CP, CD) carry no accrual: they are valued at price, or at cost
  when unpriced. There is no straight-line or yield amortisation of the discount. *Needs
  confirmation; most systems accrete.*
- Deposits accrue simple interest; cumulative (compounding) deposits are not modelled.

## 5. Valuation as of a date

**Method.** Quantity and cost from lots opened and closures dated on or before the date; price =
latest close on or before the date from any source; without any price a holding is carried at cost;
market value = quantity × price (× multiplier for derivatives); net value = market value + cash +
accrued income + margin and application money − payables.

**Tested.** `valuation.diff.test.js`: 40 seeded books of three securities, each valued on six
dates (240 valuations) against an independent replay, covering price fallback to an earlier date,
no price at all, and cash; the bond regression of fix 4, including agreement of the daily tables
with the as-of valuation.

**Findings.** Fix 4.

**Open.**
- A stale price is used without limit; staleness is reported elsewhere (`findStalePrices`), not
  reflected in value.
- Cash is by trade date. A custodian statement by settlement date differs by unsettled trades.
- Futures are carried at full notional with margin tracked apart; there is no daily settlement.
- No foreign exchange.

## 6. Returns

**Method.** Flows count from the start of their day. Daily TWR = (close + add-back) / (previous
close + flow) − 1, linked geometrically; a day with no capital counts as zero and is flagged.
Modified Dietz weight (to − d + 1) / (to − from). XIRR on Actual/365, Newton from 10% then
bisection, flows dated the previous close. Annualised only beyond `annualize_after_days`, compound,
on a 365-day year.

Added in the depth pass (all stated in `server/src/modules/performance/README.md`):
- The day an account is emptied (opening value above zero, a net withdrawal, closing value exactly
  zero) the payout counts at the end of the day: (add-back − flow) / previous close − 1.
- Leading and trailing days with no capital are left out of a period before it is calculated; the
  day count for annualisation and the benchmark run over the same days.
- A benchmark that changed is cut at the close before the new `valid_from` and chain-linked. A blend
  is not rebalanced inside a measured period unless `benchmark_blend_rebalancing` is `monthly`.
- Risk: sample standard deviation by default (population on request); annualised by √252 for daily
  and √12 for monthly returns of full calendar months; risk-free rate divided by the periods a year;
  statistics are withheld below 20 daily or 12 monthly observations (parameters). Capture ratios
  are geometric means over the benchmark's up or down periods; Jensen's alpha and Treynor use the
  sample beta and arithmetic annualisation.
- Composites: membership by day or by full calendar months, a minimum size tested at the start of
  each month, asset or equal weighting (equal weights reset daily), internal dispersion of full-year
  account returns before expenses (population, and weighted by assets at the start of the year;
  withheld below the composite's minimum number of accounts, default 6), three-year sample standard
  deviation of 36 monthly returns × √12.

**Sources.** CFA Institute, GIPS Guidance Statement on Calculation Methodology (Dietz, Modified
Dietz, linking); Microsoft Excel XIRR documentation example (0.373362535 reproduced); the
Lorie–Savage pump problem for multiple roots (−1,600, +10,000, −10,000 gives 25% and 400%).

**Tested.** `returns.diff.test.js`: 54 tests, 300 seeded scenarios for each of 18 properties;
exact rational reference at 1e-30 for simple, Dietz, Modified Dietz, linking and TWR; brute-force
all-roots search at 1e-7 for XIRR; 1e-9 for annualisation and risk measures.

**Findings.** Fixes 7 and 8.

Found and fixed in the depth pass (`depth.test.js`, `composites.depth.test.js` and new worked
examples and seeded scenarios in `returns.diff.test.js`, with `activeSpan`, the emptied-day rule
and the new risk measures added to the reference):
- `performance/returns.js` `twrDaily`: a fee charged on the day the rest of an account was paid out
  left the fee as the only capital of the day and showed a loss of all of it. 100,000, fee 1,000,
  99,000 paid out: daily and period return **−100%** → **−1%** after expenses, **0%** before.
- `performance/service.js` period table: a period was annualised, and its benchmark measured, over
  every calendar day, including days after the account was emptied or before it was funded. −1%
  earned in 71 days and looked at 548 days after inception showed as **−0.667% a year** → **−1%,
  not annualised**; an account funded on 1 July against an inception date of 1 April was compared
  with the benchmark since 31 March (**10%**) → since 30 June (**4.76%**).
- `performance/service.js` `computeReturns`, modified Dietz: the same idle days diluted the day
  weights. 110,000 in on 1 July, 121,000 on 30 September, measured from 31 March: **19.89%** → **10%**.
- `performance/service.js` benchmark: the benchmark in force on the as-of date was used for the
  whole of every period, so a change of benchmark rewrote history. Index One +5% to 30 June, Index
  Two +15% after: **no figure** (Index Two had no value at the start) → **20.75%**.

**Open.**
- The emptied-day rule needs a closing value of exactly zero; a withdrawal that leaves a small
  balance on a day a fee is charged is still a start-of-day flow.
- Internal dispersion uses returns before expenses and the population formula; the three-year figure
  uses the sample formula. Both are choices a firm claiming compliance must disclose.
- Start-of-day flows and XIRR flows dated d−1 are conventions; many systems use end of day.
- With several roots, XIRR returns whichever Newton reaches from 10% (as Excel does).
- 365-day annualisation: 10% over the 366 days of 2024 shows as 9.9714%.
- Excess return is the arithmetic difference of annualised figures; Sortino uses all n
  observations; Sharpe takes the risk-free rate as rf / periods.
- GIPS composite rules (large-flow policy, dispersion, minimum history) were not reviewed.
  Dispersion and three-year risk are now computed as stated above; a large-flow policy, a benchmark
  history for composites and the full set of required disclosures are still not there.

## 7. Fees

**Method.** Periods include both end days; `'365'` is Actual/365 fixed, `'actual'` divides each day
by its own year's length. Slabs include the lower bound. Lines round half up to 2 decimals; tax is
rounded once on the subtotal. Performance fees work on a time-weighted unit value with hurdle and
high-water mark.

*The mark and capital flows.* The mark is a level per unit, and the money it stands for is that
level × the units held, so a deposit raises it and a withdrawal lowers it in proportion without any
adjustment. The same has to hold for whatever is set against the mark. With `hwm_reset: 'on_charge'`
the mark itself moves to the unit value after the fee, so nothing else is carried. With
`hwm_reset: 'never'` the mark stays and each charge is the fee on the whole gain above it less the
fee already charged; that "already charged" is now carried per unit as well:

    fee = max(0, fee per unit on the whole gain − fee per unit already charged) × units
    afterwards: fee per unit already charged = the larger of the two (when something was billed)

Hand-checked, 20% above a mark of 100: year 1, 10,000 units, 100 → 120: fee 4 a unit = 40,000.
A deposit at 120 doubles the units; year 2 ends at 120: (4 − 4) × 20,000 = 0. Year 3 ends at 126:
(5.2 − 4) × 20,000 = 24,000, which is 20% of the 120,000 gained on 20,000 units. Had half the units
been withdrawn instead: (5.2 − 4) × 5,000 = 6,000 = 20% of 30,000. A crystallised fee on a
withdrawal is (fee accrued per unit that day − fee per unit already charged) × units leaving; those
units take it with them, so it does not change the figure for the units that stay.

*Management fee options.* Four options sit on top of the slab fee, each off unless set.
A **maximum** is pro-rated like the minimum and compared with the slab fee only; the excess is a
negative line and the fixed charge is added after it. A **fee holiday** takes its days out of the
days charged, out of the year fraction and out of an average of daily values; a period-end,
period-start or month-end value is read as without the holiday. **Values left out of the basis**
(cash, margin and application money when the template says so, and holdings excluded for the
account) come off each day's value before the basis is taken. **Slabs on family assets**: B = the
sum of the accounts' own bases, A = slabs(B) for a year, account i pays A × basis i / B × its own
year fraction, rounded; the rounded fees are made to add up to the rounded total, the difference
going on the account with the largest basis.

Hand-checked, quarter of 91 days: 2% on 1 crore = 49,863.01; a maximum of 150,000 a year is
37,397.26, so the reduction is −12,465.75. A holiday over May leaves 60 days: 200,000 × 60 / 365 =
32,876.71. Accounts of 3, 1 and 2 crore on 2% / 1.5% / 1% slabs at 1 and 5 crore: 900,000 a year
on 6 crore, shared 112,191.78 + 37,397.26 + 74,794.52 = 224,383.56; the 3 crore account alone would
pay 124,657.53. Three accounts of 1 crore at 1%: 24,931.51 each is a paisa more than the whole
(74,794.52), so the first pays 24,931.50.

`fees.depth.diff.test.js` (reference `fees.depth.ref.js`, which asks of every calendar day whether
it is charged): 28 tests; 300 scenarios each for one account with holidays, minimum, maximum and
fixed charge, for values left out of the basis, and for families of one to five accounts with
inception, closure and holidays; billed lines identical strings. Proration edges on both sides: an
account that starts on the last day or closes on the first (one day), closes before the period
(nothing), February of a leap year (15,890.41 on `'365'`, 15,846.99 on `'actual'`), inception on
29 February.

**Sources.** No single governing document: standard tiered schedules and standard hurdle and
high-water-mark practice. Your fee agreements govern.

**Tested.** `fees.diff.test.js`: 42 tests, 300 scenarios for each of 12 properties (600 for the
performance fee, now with a per-unit fee already charged and, in some, a pending deduction equal to
the closing value); billed amounts, marks and per-unit figures identical strings. The reference
(`fees.ref.js`) works the same rule in money. Worked examples for the deposit, the withdrawal, the
crystallisation and the pending deduction; `fees.test.js` runs the deposit case through the fee
service, including a mark stored before the per-unit figure existed. Distributor share was not
verified.

**Findings.** Fixes 9, 10 and 11. No other disagreement on a billed amount.

**Open (each changes the amount billed; confirm against agreements).**
- A leap year charges 366/365 on the `'365'` basis.
- Minimum and maximum are compared with the slab fee, not with the fee including the fixed charge.
- With a fee holiday a period-end (or period-start, month-end) basis still uses the value on that
  date even when the date is inside the holiday; only an average of daily values leaves the days out.
- "Excluding cash" adds an overdrawn balance back, so the basis is the investments alone.
- Family slabs count the accounts in the run only, and apportion by basis with each account on its
  own days: the fees add up to the fee on the whole only when every account is charged for the
  same days. The daily accrual applies the family slab and the maximum day by day, so it can differ
  slightly from the invoice until the invoice settles it. The performance fee ignores all four options.
- A flat schedule drops at a boundary: one crore exactly costs less than one paisa under it.
- `period_end` charges a mid-period inflow for the whole period, `period_start` not at all. One
  quarter with a mid-period inflow: 75,068.49 on average daily, 99,726.03 on period end, 49,863.01
  on period start, 83,105.02 on month-end average.
- `catch_up` is a soft hurdle: the fee jumps from 0 to 16,020 at a unit value of 108.01 on an 8%
  hurdle.
- The hurdle is simple, pro-rated, on the opening unit value, not compounded on the mark; the mark
  resets net of fee and GST.
- **A deposit during the period is charged for the whole period's rise.** The fee is on the units
  held at the period end, and a unit bought mid-period is treated like one held from the start.
  Mark 100, 10,000 units; at a unit value of 120 a deposit adds 10,000 units; the period ends at 120:
  fee 20% × 20 × 20,000 = 80,000, where the money gained is 200,000 (fee 40,000). The opposite holds
  for a deposit made below the mark, which rides free up to it. This is how a unitised mark behaves
  in both reset modes; an account whose agreement measures profit in money (the mark raised by each
  deposit) needs per-deposit marks, which are not implemented. Billing more often narrows it.
  *Confirm against agreements.*
- A mark that never resets, with a hurdle: the fee per unit on the whole gain is measured against the
  current period's hurdle, the fee already charged was measured against earlier ones. The difference
  is floored at zero, never refunded.
- **The performance-fee return is not the reported TWR.** The fee's unit value takes outflows at
  the end of the day, the performance module at the start. 1,000 deposited, next day 500 withdrawn,
  closing 550: fee unit value 105 (+5%), reported TWR +10%; a 20% fee over a mark of 100 is 5.24
  against 10.00.
- SEBI's rules for portfolio managers (high-water mark, no catch-up, fee frequency) were not
  checked against the options offered.

## 8. Fund units and NAV

**Method.** NAV = net assets / units, half up to 4 decimals, face value when no units exist. Units
round half up or down by fund policy; money 2 decimals; average cost 4 decimals.

**Sources.** SEBI (Mutual Funds) Regulations 1996 for the definition of NAV only; decimals and
rounding direction are fund policy.

*Fund expenses* (migration 112, `funds/expenses.js`). Accrued = Σ over calendar days from the first day to
the earlier of the last day and the NAV date, both included, of annual amount / 365 (fixed) or rate % x base
/ 365, the base of a day being NAV per unit x units after the dealing of the latest NAV published before
it. Worked as a segment sum with one division and rounded half up to 2 places once; owed = accrued − paid
on or before the date, deducted from net assets. Hand-checked: 36,50,000 in at 10.0000 on 1 April; audit
36,500 a year and trustee 0.73% from 2 April. On 11 April: 1,000.00 + 730.00, NAV (36,50,000 − 1,730) /
3,65,000 = 9.9953. On 21 April, 1,500 paid on 15 April: trustee (36,50,000 x 10 + 9.9953 x 3,65,000 x 10)
x 0.00002 = 1,459.66, owed 3,459.66 − 1,500 = 1,959.66, NAV 9.9905 with or without the payment.

**Tested.** `funds.diff.test.js`: 19 tests, 300 scenarios for each of 9 properties, identical
strings; investor XIRR at 1e-7. Class allocation always sums exactly to net assets. The expense accrual is
compared with a day-by-day exact sum (`refExpenseAccrued`) with and without end dates, bases before the
start and days without a base.

**Findings.** None.

**Open.**
- **Equalisation is not supported and not claimed.** Performance fees in a pooled fund are
  therefore not fair between investors who entered at different NAVs.
- Half-up unit rounding can allot marginally more than was paid for (14,285.7143 × 7 =
  100,000.0001); `navPerUnit` has no round-down option; the class-fee year is 365 days.
- Swing pricing and dilution levies are not modelled. Fund expenses (audit, trustee, administration) are
  now accrued into the NAV (below); a percentage expense works from the latest published NAV before each
  day, so a fund that publishes rarely accrues on an older base, and the year is 365 days.
- Dealing cut-off: an instruction received after the fund's cut-off time is dealt from the next
  calendar day's NAV (at the cut-off time is in time); there is no dealing-day calendar. Hand-checked:
  20,00,000 received late on a day at NAV 10.0000 is dealt next day at 10.5000 for 1,90,476.1905
  units instead of 2,00,000.
- Realised gain on a redemption is the amount paid out (after the exit load) less the average cost
  of the units; minimum redemption and minimum holding are tested at the latest published NAV when
  the instruction is recorded, not at the NAV it is finally dealt at.

## What only real data can settle

The parallel run (`server/src/modules/parallel-run/README.md`) exists for this. Expect, in rough
order of likelihood: cost with or without charges, settlement-date cash, the accrued-interest
convention on bonds, prices from a different source or date, the dating of bonus units, the
long-term threshold for non-equity, annualisation of returns under a year, and the fee basis. None
of these is a defect by itself; each is a decision to take once and record.
