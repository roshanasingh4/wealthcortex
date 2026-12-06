# Roadmap

What is not built yet, by area. Each section is kept by the people working on that area: add to your own.

## Client and security masters, transactions and corporate actions

What a mature back office does in this area that WealthCortex does not do yet, most valuable first.

**Transactions**

- Second approval for manual transactions: a posted transaction takes effect at once; capital movements and back-dated entries deserve a checker.
- Charges worked out from a schedule: brokerage, transaction tax, stamp duty and GST are typed in; a per-broker and per-exchange rate card would compute and check them.
- Brokerage and accrued interest entered per unit as well as in total.
- Settlement-date positions and cash: holdings and bank balance are by trade date; unsettled trades are listed but not netted out of a "settled" view.
- Bank-to-bank transfer inside one account, with cheque or reference details, and a cash balance per bank account.
- Option exercise and assignment as one entry (close the option, open or deliver the underlying at strike), and daily mark-to-market settlement for futures.
- Choosing the lots a sale closes (specific identification) and changing the lot method for one security of an account.
- Whole-unit and lot-size checks on quantity by instrument (equity in whole shares, derivatives in multiples of the lot).
- Transfer of a whole account, or of every holding at once, to another account; today it is one security per transfer.
- Other assets and liabilities, and expense accruals settled later, as their own entry screens.
- Account-level period lock (for example after a performance fee is billed) in addition to the firm-wide closing date.
- Multi-currency: the exchange rate is stored and not applied.

**Corporate actions**

- Rights issues end to end: tradable entitlements, partial acceptance, renunciation for cash, and the allotment linked back to the entitlement.
- Buybacks and tender offers as an action with an acceptance quantity per account, holdings blocked while the offer is open.
- Mergers and demergers with a cash component, and demergers into more than one new security in a single action.
- Capital gain distributions and cost-basis adjustments for funds and trusts (return of capital split from income).
- Holdings traded between the entitlement date and the posting date: splits, mergers and cost reductions fail for that account instead of following the units.
- Tax deducted against an annual threshold per investor (it is per action today) and by whether a tax ID is on record.
- Scheme mergers and plan or option changes for mutual funds, with folio-level detail.
- Bond put and call schedules driving redemptions automatically, and partial redemption by face-value reduction.
- Actions on pledged or frozen holdings: the benefit follows the pledge terms.
- Reading a data vendor's corporate action file directly.

**Client masters**

- Account freeze (no debits, credits allowed) and dormancy as lifecycle states, separate from suspension.
- Changes of holder, nominee, bank and address with an effective date and a maker-checker step of their own; today they take effect when saved.
- Personal details the regulator asks for on the first holder: gender, marital status, parents' names, nationality, politically exposed status, tax-residency declarations and beneficial owners for non-individuals.
- KYC expiry run from daily processing with an alert, and a block on new investments for an expired account.
- More than one default bank account by purpose (pay-out, pay-in, fees) and bank details verified by a test credit.
- Drawdown notices and reminders as documents, penalty interest on late payment, and receipts posted to the ledger.
- Bulk edit of accounts (relationship manager, strategy, fee template) and bulk upload of nominees and holders.
- Minor accounts: guardian as operator until majority, with the change of status on the eighteenth birthday.

**Security masters**

- Check digit of the ISIN, and a report of securities sharing one ISIN.
- A second approver for a manual price that overrides a vendor price or moves beyond the alert percentage (it is flagged, and can be held back, but not approved).
- Lock-in periods per security or lot that reduce the saleable quantity until a date.
- Maturity and expiry handled as a lifecycle: matured instruments made inactive automatically once nothing is held.
- Issuer-level data (group, share capital, free float) for exposure limits and regulatory reports.
- Derivative contracts generated from the underlying and the exchange's expiry calendar.
- Holiday calendar upload and a year-ahead settlement calendar built from it.
- Rating history upload and rating-watch flags.
