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

Rule set date: Indian income-tax rules as amended up to the Finance (No. 2) Act 2024 as understood
at the time of writing. **Tax rules change with every budget; re-check before relying on any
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

Fixes 5 and 6 are in the `processing` module and fix 2 changes a behaviour an earlier brief asked
for; both are called out for the coordinator. Fixes 1, 2 and 4 change figures in existing books:
after deploying, rebuild lots (`rebuildLots`) for pairs with closures near a boundary, and rebuild
daily values (`POST /api/valuation/rebuild`) for accounts holding bonds bought with accrued interest.
The alert "lots turning long term" (`alerts/conditions.js`) and the report column "Long term on"
(`reports/definitions/income.js`) still add `threshold + 1` days; they should call `longTermFrom`.

Reported, not fixed (judgement calls, in modules being edited by others):

- `fees/calc.js performanceFee`, `hwm_reset: 'never'` with deposits: the fee already charged is
  tracked as an amount, not per unit. Mark 100, 40,000 charged, units doubled by a deposit at 120,
  no gain since: another 40,000 is charged. Track fees charged per unit, or disallow this mode with
  flows.
- Same mode with crystallisation on withdrawal: the crystallised line ignores fees already
  charged (8,000 charged again on 2,000 units leaving).
- `pending_deduction` equal to the closing value: fee 0.00 but `detail.units` and
  `detail.excess_value` are `'NaN'`.
- XIRR roots below -99.9999% return null (a 5% loss in one day has no reportable annual rate).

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

**Method.** A gain is long term when the lot was held for more than 12 months (equity-oriented
subtypes, parameter `equity_long_term_days` = 365) or more than 36 months (everything else,
`debt_long_term_days` = 1095), counted in calendar months from the acquisition date; the day of
sale is not counted.

**Sources.** Income-tax Act s.2(42A) and its Explanation 1.

**Tested.** 18 boundary cases (exactly 12, 24 and 36 months, with and without a leap day, bought on
29 February and on month ends); every acquisition date over nine years on both sides of the boundary
for 1, 2 and 3 years; terms in the 1,600 random books above.

**Findings.** Fix 1.

**Open, and important.**
- **The default thresholds predate the Finance (No. 2) Act 2024.** For transfers on or after
  23 July 2024 the holding period is 12 months for all listed securities and 24 months for
  everything else; 36 months no longer exists. The parameter for non-equity securities should
  probably be 730, and listed bonds need the 12-month class, which the equity-oriented flag does
  not give them. *Not changed: it is a configuration decision with tax consequences.*
- Units of specified (mostly debt) mutual funds acquired on or after 1 April 2023, market linked
  debentures and, from 23 July 2024, unlisted bonds and debentures are always short term (s.50AA).
  **Not implemented.**
- **Grandfathering of 31 January 2018** for listed equity and equity funds (s.55(2)(ac): cost is
  stepped up to the lower of the 31 Jan 2018 fair market value and the sale value, when higher than
  actual cost) is **not implemented and not claimed**. Gains on lots acquired before 1 February
  2018 are overstated for tax. The parallel run flags such lots as a likely cause.
- **Indexation** is not implemented and not claimed. It was withdrawn for transfers on or after
  23 July 2024, with a resident individual/HUF option for land and buildings acquired earlier.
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

**Sources.** CFA Institute, GIPS Guidance Statement on Calculation Methodology (Dietz, Modified
Dietz, linking); Microsoft Excel XIRR documentation example (0.373362535 reproduced); the
Lorie–Savage pump problem for multiple roots (−1,600, +10,000, −10,000 gives 25% and 400%).

**Tested.** `returns.diff.test.js`: 48 tests, 300 seeded scenarios for each of 16 properties;
exact rational reference at 1e-30 for simple, Dietz, Modified Dietz, linking and TWR; brute-force
all-roots search at 1e-7 for XIRR; 1e-9 for annualisation and risk measures.

**Findings.** Fixes 7 and 8.

**Open.**
- Start-of-day flows and XIRR flows dated d−1 are conventions; many systems use end of day.
- With several roots, XIRR returns whichever Newton reaches from 10% (as Excel does).
- 365-day annualisation: 10% over the 366 days of 2024 shows as 9.9714%.
- Excess return is the arithmetic difference of annualised figures; Sortino uses all n
  observations; Sharpe takes the risk-free rate as rf / periods.
- GIPS composite rules (large-flow policy, dispersion, minimum history) were not reviewed.

## 7. Fees

**Method.** Periods include both end days; `'365'` is Actual/365 fixed, `'actual'` divides each day
by its own year's length. Slabs include the lower bound. Lines round half up to 2 decimals; tax is
rounded once on the subtotal. Performance fees work on a time-weighted unit value with hurdle and
high-water mark.

**Sources.** No single governing document: standard tiered schedules and standard hurdle and
high-water-mark practice. Your fee agreements govern.

**Tested.** `fees.diff.test.js`: 37 tests, 300 scenarios for each of 12 properties (600 for the
performance fee); billed amounts and marks identical strings. Distributor share was not verified.

**Findings.** No disagreement on any billed amount. Four judgement calls reported above.

**Open (each changes the amount billed; confirm against agreements).**
- A leap year charges 366/365 on the `'365'` basis.
- A flat schedule drops at a boundary: one crore exactly costs less than one paisa under it.
- `period_end` charges a mid-period inflow for the whole period, `period_start` not at all. One
  quarter with a mid-period inflow: 75,068.49 on average daily, 99,726.03 on period end, 49,863.01
  on period start, 83,105.02 on month-end average.
- `catch_up` is a soft hurdle: the fee jumps from 0 to 16,020 at a unit value of 108.01 on an 8%
  hurdle.
- The hurdle is simple, pro-rated, on the opening unit value, not compounded on the mark; the mark
  resets net of fee and GST.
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

**Tested.** `funds.diff.test.js`: 17 tests, 300 scenarios for each of 8 properties, identical
strings; investor XIRR at 1e-7. Class allocation always sums exactly to net assets.

**Findings.** None.

**Open.**
- **Equalisation is not supported and not claimed.** Performance fees in a pooled fund are
  therefore not fair between investors who entered at different NAVs.
- Half-up unit rounding can allot marginally more than was paid for (14,285.7143 × 7 =
  100,000.0001); `navPerUnit` has no round-down option; the class-fee year is 365 days.
- Fund expense accruals, swing pricing and dilution levies are not modelled.

## What only real data can settle

The parallel run (`server/src/modules/parallel-run/README.md`) exists for this. Expect, in rough
order of likelihood: cost with or without charges, settlement-date cash, the accrued-interest
convention on bonds, prices from a different source or date, the dating of bonus units, the
long-term threshold for non-equity, annualisation of returns under a year, and the fee basis. None
of these is a defect by itself; each is a decision to take once and record.
