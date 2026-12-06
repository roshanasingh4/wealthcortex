# admin: users, parameters, audit trail, approvals inbox, reviews

Files: `index.js` (users and their access rules, parameters as a CRUD resource, the audit log and
security events, the job list, the approvals inbox), `userSecurity.js` (a user's sessions and two-step
sign-in), `reviews.js` (the routes below). Migration 111 adds the parameters `dormant_user_days`
(Security, default 90) and the five `retention_*_days` (Data retention).

## Reviews and bulk work (`reviews.js`)

| Route | Roles | Result |
|---|---|---|
| `GET /api/admin/access-review?q=&active=` | admin, compliance | `{ as_of, dormant_days, totals, rows }`: every user with `roles`, `active`, `locked`, `two_step`, `last_login_at`, `days_since_login`, `dormant`, `rules: [{ scope_kind, scope_id, label }]`, `all_clients` and the `accounts` / `owners` / `family_groups` their rules resolve to today (`visibility` in `lib/coverage.js`, the resolution every request of that user goes through) |
| `GET /api/admin/access-review.csv` | admin, compliance | the same as a file; audited (`app_user` / `export_access_review`) |
| `GET /api/admin/dormant-users?days=` | admin | `{ days, rows }`: active users with no sign-in (or, never having signed in, created) for `days` days; default the parameter `dormant_user_days` |
| `POST /api/admin/users/deactivate` `{ user_ids, reason }` | admin | `{ deactivated, skipped: [{ id, login, reason }] }`, at most 200 users |
| `POST /api/admin/users/scopes/bulk` `{ user_ids, action: 'add' \| 'remove', scope_kind, scope_id?, allow_unrestricted? }` | admin | `{ changed, unchanged, skipped, newly_limited, now_unrestricted }` |
| `GET /api/admin/parameter-history?key=&q=&user_id=&from=&to=&page=&pageSize=` | admin, compliance | changes of parameter values from the audit log: `key`, `category`, `old_value`, `new_value`, who, when |
| `GET /api/admin/audit-log.csv?entity=&entity_id=&user_id=&action=&from=&to=` | admin, compliance | the audit log with the screen's filters, newest first, at most 10,000 entries (a last line says when there were more); audited (`audit_log` / `export`) |
| `GET /api/admin/retention` | admin, compliance | `{ as_of, rows: [{ key, label, days, keep_forever, cutoff, total, older, oldest }] }` |

All of them are refused (403) to a user limited to some clients.

- **Bulk deactivation** runs in one transaction. Skipped with the reason: the caller, a user who is
  inactive already, the last active administrator, an unknown id. Each deactivation ends the user's
  sessions (`revokeTokens`) and writes an `app_user` / `update` audit row with the reason.
- **Access rules in bulk.** A user without rules sees every client, so two cases are not done silently.
  Removing a user's only rule is skipped ("would let them see every client") unless `allow_unrestricted`
  is true, and is then reported under `now_unrestricted`. Adding a rule to a user who has none narrows
  them to that rule; it is done and reported under `newly_limited`. Each changed user gets an
  `app_user` / `set_scopes` audit row with the rules before and after.
- **Data retention is a report.** The parameters say how long each kind of record is to be kept (0 = for
  good); the route counts what is older. Nothing is deleted by the application, and its database role
  cannot change or delete audit log entries or security events.
- Exports go through `safeRows` (`lib/safeCell.js`) and are sent as attachments.

Exported: `accessReview`, `dormantUsers`, `dormantDays`, `deactivateUsers(tx, ids, reason, actor)`,
`bulkScopes(tx, body, actor)`, `parameterHistory`, `retentionReport`, `registerReviewRoutes`.

## Parameter changes with a second approver (`parameterChanges.js`)

Migration 114 adds the parameter `parameter_changes_need_approval` (Security, boolean, default false). While it
is true:

- `PUT /api/parameters/:id` that changes a value answers 422 `needs_second_approval`, except switching that
  parameter itself on (saving the value it already has is allowed too).
- `POST /api/admin/parameters/:id/change-request` `{ value, reason }` (admin, not for users limited to some
  clients) records an `action_request` of kind `parameter_change` (202 `{ pending_approval, action_request }`;
  201 with the parameter when `second_approval_required` is off). 400 for a value that does not suit the type or
  no reason, 422 when the value is already the parameter's, 409 when a request for the parameter is waiting.
- A checker or another administrator approves it under `/api/action-requests`. The value is checked again, the
  request is closed as out of date when the parameter changed since it was made, and the change is audited as
  `parameter` / `update` by the approver (with `requested_by` and `action_request_id`), so the parameter history
  lists it.

The Parameters screen opens a dialog for the reason when a save is refused this way and shows the value that is
waiting for approval.

Exported: `parameterChangesNeedApproval(db)`, `assertDirectChangeAllowed(db, existing, value)`,
`registerParameterChange(checkValue)`, `registerParameterChangeRoutes(router)`.

## Tests

```
WC_TEST_DB=wealthcortex_test_admin npx vitest run src/modules/admin
```
