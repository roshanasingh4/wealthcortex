# WealthCortex data model

A first-cut relational model for PostgreSQL. Names are ours. It covers phase 1 in detail
and sketches later phases so the early tables do not need reshaping.

## Conventions
- Primary keys are `id bigint generated always as identity`.
- Money is `numeric(20,4)`, quantity `numeric(24,6)`, price `numeric(20,6)`,
  rates and percentages `numeric(12,6)`.
- Every table has `created_at`, `created_by`, `updated_at`, `updated_by`.
- Records under maker-checker have `approval_status` (`pending`, `approved`, `rejected`),
  `approved_by`, `approved_at`. Only approved rows are visible to processing.
- Effective-dated tables have `valid_from` and nullable `valid_to`.
- Financial rows are never deleted; they are reversed by a linked row.
- `ext_refs jsonb` holds external identifiers (custodian, broker, registrar codes).

## 1. Organisation

```
firm 1─* branch 1─* staff
firm 1─* strategy *─1 staff (fund manager)
firm 1─* distributor
```

| Table | Key columns |
|---|---|
| `firm` | name, registration numbers, base_currency, processing_date |
| `branch` | firm_id, code, name, address |
| `staff` | branch_id, code, name, role (`fund_manager`, `relationship_manager`, `advisor`, `operations`), start_date, end_date |
| `distributor` | code, name, registration_code, tax_id, bank details, active |
| `strategy` | code, name, fund_manager_id, approach, start_date, close_date, min_investment, min_additional, min_redemption |
| `pool` | code, name, strategy_id (omnibus account for block trades) |

## 2. Counterparties and calendars

| Table | Key columns |
|---|---|
| `exchange` | code, name |
| `broker` | code, name, tax_id, active |
| `broker_exchange` | broker_id, exchange_id, registration_no, clearing_id |
| `custodian` | code, name, depository, participant_id |
| `bank` | code, name |
| `counterparty` | code, name |
| `holiday` | exchange_id (nullable = all), date, description |
| `settlement_calendar` | exchange_id, trade_date, settlement_date |

## 3. Clients

```
family_group 1─* owner 1─* account
account *─1 strategy
account 1─* account_holder      (joint holders)
account 1─* account_nominee
account 1─* account_bank / account_custody / account_broker
account 1─* account_benchmark
account 1─* account_status_history
```

| Table | Key columns |
|---|---|
| `family_group` | code, name, relationship_manager_id, advisor_id, branch_id, contact, share_reports flags |
| `owner` | family_group_id, name, tax_id, kind (`individual`, `huf`, `company`, `trust`, ...) |
| `account` | owner_id, code, strategy_id, service_type, account_kind (`separate`, `pool`), holding_mode, inception_date, performance_start_date, status, taxable, lot_method, fee_template_id, distributor_id, default_capital_treatment |
| `account_holder` | account_id, seq, name, tax_id, dob, relationship |
| `account_nominee` | account_id, name, share_pct, guardian |
| `account_kyc` | account_id, identity numbers (encrypted), occupation, income band, net worth, risk class, investor class, FATCA/UBO flags |
| `account_address` | account_id, kind (`permanent`, `mailing`), lines, city, state, postal_code, country, phone, email |
| `account_bank` | account_id, bank_id, account_no (encrypted), kind, is_default |
| `account_custody` | account_id, custodian_id, client_id, is_default |
| `account_broker` | account_id, broker_id, client_code |
| `account_benchmark` | account_id, benchmark_id, asset_class_id (nullable), valid_from |
| `account_status_history` | account_id, status, effective_date, reason |
| `account_document` | account_id, kind, file_ref |
| `client_list` / `client_list_member` | user-defined lists used as report coverage |
| `commitment` | account_id, amount, date |
| `drawdown` | scope (account or strategy), date, notice_date, pct, purpose |
| `drawdown_payment` | drawdown_id, account_id, amount_due, amount_paid, paid_date |
| `held_away_asset` | owner_id, description, asset_class_id, value, as_of |

`service_type`: `discretionary`, `non_discretionary`, `advisory`, `execution_only`,
`held_away`, `fund_account`, `fund_investor`, `co_investment`.

## 4. Securities

```
asset_class 1─* security_type 1─* security_subtype
security *─1 security_subtype, *─1 issuer
security 1─1 debt_terms | derivative_terms | fund_terms
security 1─* security_dimension_value *─1 dimension_value *─1 dimension
security 1─* price
benchmark 1─* benchmark_component, 1─* benchmark_value
```

| Table | Key columns |
|---|---|
| `asset_class` | code, name, sort_order |
| `security_type` | asset_class_id, code, name, family (`equity`, `fund`, `debt`, `deposit`, `discounted`, `future`, `option`, `cash`, `other`) |
| `security_subtype` | security_type_id, code, name, equity_oriented, holding_period_class (`equity`, `by_listing`, `debt`, `specified_fund`, `always_short`, `other`: when a gain is long term; the periods are parameters) |
| `issuer` | code, name, kind (company, fund house, government) |
| `registrar` | code, name |
| `security` | code, name, isin, security_subtype_id, issuer_id, face_value, lot_size, currency, active, ext_refs |
| `debt_terms` | security_id, coupon_rate, coupon_frequency, day_count, issue_date, maturity_date, redemption_value |
| `debt_schedule` | security_id, date, kind (`coupon`, `call`, `put`, `principal`), amount_or_rate |
| `derivative_terms` | security_id, underlying_id, kind (`future`, `call`, `put`), expiry_date, strike, multiplier |
| `fund_terms` | security_id, plan, option (`growth`, `payout`, `reinvest`), registrar_id |
| `dimension` | code, name (user-defined classification axes) |
| `dimension_value` | dimension_id, code, name, parent_id |
| `security_dimension_value` | security_id, dimension_value_id, valid_from |
| `rating_agency`, `rating_scale` | agency and ordered grades |
| `security_rating` | security_id, agency_id, grade_id, valid_from |
| `security_lock_in` | security_id, account_id (nullable), until_date, quantity |
| `price` | security_id, date, source, close, settle (nullable), unique (security, date, source) |
| `fx_rate` | from_ccy, to_ccy, date, rate |
| `benchmark` | code, name, kind (`index`, `blend`) |
| `benchmark_component` | benchmark_id, component_id, weight, valid_from |
| `benchmark_value` | benchmark_id, date, value |

## 5. Transactions and ledger

The transaction is the single source of truth. Holdings, lots, cash and the ledger are
derived from it.

| Table | Key columns |
|---|---|
| `txn_type` | code, name, family, direction (`in`, `out`), capital_treatment (`cash`, `capital`), affects (`quantity`, `cash`, `both`) |
| `txn` | account_id, txn_type_id, security_id (nullable for pure cash), trade_date, settle_date, quantity, price, gross_amount, brokerage, taxes, other_charges, accrued_interest, net_amount, fx_rate, broker_id, bank account, custody account, exchange_id, counterparty_id, external_ref, narration, source (`manual`, `import`, `corporate_action`, `order`, `system`), batch_id, reverses_txn_id, status |
| `txn_charge` | txn_id, charge_kind, amount (when charges need itemising) |
| `ledger_account` | code, name, kind (`asset`, `liability`, `income`, `expense`, `capital`) |
| `ledger_entry` | txn_id, account_id, ledger_account_id, date, debit, credit, security_id |
| `tax_lot` | account_id, security_id, open_txn_id, open_date, quantity_open, quantity_remaining, cost_per_unit, cost_total, adjusted fields for corporate actions |
| `lot_closure` | tax_lot_id, close_txn_id, quantity, proceeds, cost, gain, holding_days, term (`short`, `long`) |
| `income_accrual` | account_id, security_id, date, kind (`interest`, `dividend`, `expense`), amount, settled_txn_id |

`txn_type` seeds cover, for each family: buy, sell, security in, security out, deposit,
withdrawal, dividend, interest, expense, tax deducted, switch in/out, open/close for
long and short derivatives, exercise, expiry, margin, application, allotment, refund.

Indexes: `txn (account_id, trade_date)`, `txn (security_id, trade_date)`,
`tax_lot (account_id, security_id) where quantity_remaining > 0`.

## 6. Positions and valuation (derived, rebuildable)

| Table | Key columns |
|---|---|
| `position_daily` | account_id, security_id, date, quantity, saleable_quantity, cost, price, market_value, accrued_income, unrealized_gain |
| `cash_daily` | account_id, bank account, date, balance |
| `account_value_daily` | account_id, date, market_value, cash, accrued, payables, net_value, units (for unitized), nav |
| `capital_flow` | account_id, date, amount, kind (`in`, `out`), txn_id — the external flows used by return calculations |

These are caches. A rebuild job regenerates any date range from `txn` and `price`.

## 7. Performance

| Table | Key columns |
|---|---|
| `return_series` | scope_kind, scope_id, level (`portfolio`, `asset_class`, `security_type`, `sector`, `security`), level_id, method, date, period_return, linked_index, before_expenses |
| `composite` / `composite_member` | group of accounts in a strategy with entry and exit dates |

`method`: `simple`, `dietz`, `modified_dietz`, `twr_daily`, `xirr`, `nav`.
Period figures (1M, 3M, 1Y, since inception, annualized) are computed from the series at
report time, so annualization rules stay configurable.

## 8. Corporate actions (phase 2)

| Table | Key columns |
|---|---|
| `corporate_action` | security_id, kind, ex_date, record_date, effective_date, payment_date, ratio_old, ratio_new, rate, new_security_id, cost_split_pct, taxable, fraction_handling, fraction_rate, status |
| `corporate_action_application` | corporate_action_id, account_id, entitled_quantity, result (jsonb), status, applied_at |

`kind`: `dividend`, `bonus`, `split`, `merger`, `demerger`, `rights`, `name_change`,
`fund_dividend`, `capital_distribution`, `cost_reduction`, `cost_adjustment`,
`redemption`, `coupon`. Applying an action creates `txn` rows with
`source = 'corporate_action'`, so reversal is the ordinary transaction reversal.

## 9. Fees (phase 2)

| Table | Key columns |
|---|---|
| `fee_template` | name, valid_from, valuation_basis, rate_level, frequency, charge_at (`begin`, `end`), slab_mode (`stepped`, `flat`), min_annual, fixed_annual, tax_applicable |
| `fee_slab` | fee_template_id, component (`management`, `performance`, `entry_load`, `exit_load`), from_value, to_value, rate, distributor_share_pct |
| `performance_fee_terms` | fee_template_id, return_method, hurdle_rate, benchmark_id, high_water_mark_reset, charge_frequency, first_charge_after_months, annualization rules, partial_withdrawal_rule |
| `account_fee_assignment` | account_id, fee_template_id, valid_from |
| `fee_accrual` | account_id, date, component, amount |
| `invoice` | account_id, period_from, period_to, number, status, subtotal, tax, total, posted_txn_id |
| `invoice_line` | invoice_id, component, basis_amount, rate, amount |
| `credit_note` | invoice_id, amount, reason |
| `high_water_mark` | account_id, date, value_per_unit, fees_charged, fees_charged_per_unit (the performance fee already charged against a mark that never resets, per unit so that it follows deposits and withdrawals), invoice_id |

## 10. Imports and reconciliation (phase 2)

| Table | Key columns |
|---|---|
| `import_template` | code, name, target, column mapping (jsonb) |
| `import_batch` | template_id, file_name, file_hash (unique, for idempotency), uploaded_by, status, row counts |
| `import_row` | batch_id, row_no, raw (jsonb), parsed (jsonb), status, errors (jsonb), created_ref |
| `recon_run` | kind (`holdings`, `cash`, `transactions`, `ledger`), as_of, source_batch_id |
| `recon_break` | recon_run_id, account_id, security_id, ours, theirs, difference, resolved |
| `feed_run` / `feed_run_item` | one uploaded or downloaded feed file: feed_code, layout, file hash, counts, status (`preview`, `committed`, `discarded`), batch_id (the import batch it became); its items are what was unmatched, set aside or left out |
| `feed_alias` / `feed_txn_type_map` | how a code in a published file maps to a security, account or transaction type here, remembered for later files |
| `feed_profile` / `feed_source` | a firm's own file layout (custodian, bank); where a published file can be downloaded from (all disabled until switched on) |
| `parallel_run` / `parallel_run_profile` / `parallel_run_file` / `parallel_run_result` / `parallel_run_signoff` | a comparison with another system: settings, the other system's files as loaded, each compared figure with its difference and likely cause, and the sign-offs. The book itself lives in a schema of its own (`prw_<run id>`), never in these tables |

## 11. Models, orders, constraints (phase 3)

| Table | Key columns |
|---|---|
| `allocation_preference` / `_line` | target asset-class weights with tolerances |
| `model` / `model_version` / `model_line` | name, strategy_id, kind (`static`, `dynamic`); versions by date; lines by security or dimension value with weight |
| `model_assignment` | model_id, scope (account, strategy, group), valid_from |
| `rebalance_run` / `rebalance_proposal` | parameters; proposed trades per account |
| `order_reason` | code, description |
| `order` | account_id, security_id, side, quantity or amount, limit_price, reason_id, batch_id, status, check_result (jsonb) |
| `order_block` | broker_id, security_id, side, total_quantity, sent_at |
| `deal` | order_block_id, executed_quantity, price, charges, trade_time, deal_kind |
| `deal_allocation` | deal_id, account_id, quantity, txn_id |
| `systematic_plan` | account_id, kind (`sip`, `swp`, `stp`), security ids, amount, frequency, start_date, end_date |
| `constraint_rule` | scope, kind, target (security, sector, subtype), limit_value, valid_from, valid_to, note |
| `constraint_breach` | rule_id, account_id, date, actual, status, approved_by |

## 12. Alerts, reports, platform

| Table | Key columns |
|---|---|
| `alert_rule` | name, kind (`portfolio`, `market`, `account`), coverage, condition (jsonb), frequency, email |
| `alert_event` | alert_rule_id, account_id, triggered_at, detail (jsonb), acknowledged |
| `report_definition` | code, name, category, parameters schema (jsonb), layouts |
| `report_run` | definition_id, parameters (jsonb), requested_by, status, output files |
| `report_pack` / `report_pack_item` | merged per-client packs |
| `schedule` | target (report or job), cron, parameters, last_run |
| `app_user` | login, password_hash, staff_id, active, locked_until |
| `role` / `permission` / `user_role` | role-based access |
| `user_scope` | user_id, scope_kind, scope_id — which clients a user can see |
| `user_session` | id (the `sid` of the session token), user_id, created_at, last_seen_at, expires_at, ip, user_agent, method, mfa_pending, revoked_at — one row per sign-in; signing out revokes it |
| `user_mfa` | user_id, secret (encrypted), enabled_at, last_step, pending_secret (encrypted) — two-step sign-in |
| `user_recovery_code` | user_id, code_hash, used_at — single-use recovery codes, hashed |
| `sso_login` | state_hash, nonce, code_verifier (encrypted), browser_hash, code_hash, expires_at — a single sign-on attempt in flight |
| `parameter` | category, key, value, data_type, description |
| `approval_request` | entity, entity_id, action, payload (jsonb), requested_by, decided_by, decision, reason |
| `audit_log` | entity, entity_id, action, before (jsonb), after (jsonb), user_id, at |
| `action_request` | a request for a second approver: kind, target_table, target_id, target_label, target_path, summary, payload (jsonb), reason, status (`pending`, `approved`, `rejected`, `withdrawn`, `stale`), requested_by, requested_at, decided_by, decided_at, decision_reason, result (jsonb). One pending row per kind and target; never decided by its requester |
| `job_run` | job, business_date, status, started_at, finished_at, log |
| `regulatory_account_class` / `regulatory_strategy_class` / `regulatory_security_class` | how accounts, strategies and securities are classed for the regulators' layouts |
| `regulatory_format_filing` | the filing register of the regulatory formats: format, period, the figures as filed, who prepared and reviewed them |
| `note` / `task` | user notes and calendar tasks linked to a client |

## 13. Coverage resolution

Reports and jobs take `(scope_kind, scope_id)` and resolve it to a set of accounts through
one function:

| scope_kind | resolves via |
|---|---|
| `account` | the account itself |
| `owner` | `account.owner_id` |
| `family_group` | `owner.family_group_id` |
| `list` | `client_list_member` |
| `advisor`, `relationship_manager` | `family_group` staff links |
| `strategy` | `account.strategy_id` |
| `fund_manager` | `strategy.fund_manager_id` |
| `pool` | pool membership |
| `firm` | all accounts the user may see |

The result is always intersected with `user_scope`, so access control is enforced in the
same place for every report.

## 14. Open questions
- Unitized accounting for pooled funds: separate `unit_ledger`, or reuse `txn`?
- Owner-level vs account-level tax lots: support both, or pick one per firm?
- How much of the ledger to expose in phase 1 beyond the bank book and capital register.
