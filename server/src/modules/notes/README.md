# notes: notes and tasks

Free-text notes attached to a client record or a security, and a to-do list. Tables `note` and
`task` are in migration `050_alerts_notes_tasks.sql`. Everything is in `index.js`.

A note or task links to a record with `entity_kind` (`account`, `owner`, `family_group`,
`security` or `none`) and `entity_id` (null exactly when the kind is `none`). The record must
exist. These are working notes, not financial rows: they can be edited and deleted.

## Routes

Reads: any signed-in user. Writes: every role except `viewer`.

| Route | Result |
|---|---|
| `GET /api/notes?entity_kind=&entity_id=&q=&pinned=&page=&pageSize=` | `{ rows, total, page, pageSize }`, pinned first, then newest. Rows carry `created_by_name` and `entity_label` |
| `GET /api/notes/:id` | the note |
| `POST /api/notes` `{ entity_kind?, entity_id?, body, pinned? }` | 201 |
| `PUT /api/notes/:id` | partial update (`body`, `pinned`, link) |
| `DELETE /api/notes/:id` | 204 |
| `GET /api/tasks?mine=1&assigned_to=&status=open\|done&due_before=&due_after=&entity_kind=&entity_id=&q=&page=&pageSize=` | `{ rows, total, page, pageSize }`: open before done, then by due date (no due date last). Rows carry `assigned_to_name`, `created_by_name`, `entity_label`, `overdue` |
| `GET /api/tasks/assignees?q=` | `[{ id, label }]` of active users (at most 50), for the assignee picker. `label` is the display name and `q` matches the name only: sign-in names are never returned or searched |
| `GET /api/tasks/:id` | the task |
| `POST /api/tasks` `{ title, detail?, due_date?, assigned_to?, entity_kind?, entity_id?, status? }` | 201. `assigned_to` defaults to the creator |
| `PUT /api/tasks/:id` | partial update; changing `status` sets or clears `completed_at` / `completed_by`. `due_date: ''` clears the date |
| `POST /api/tasks/:id/complete`, `/reopen` | the task; repeating either is harmless |
| `DELETE /api/tasks/:id` | 204 |

- `mine=1` means assigned to the caller. `due_before` and `due_after` are inclusive; a task
  without a due date never matches a due filter. `overdue` compares with the database's current
  date and is null without a due date.
- **Scope**: a user limited by `user_scope` sees notes and tasks linked to their accounts, owners
  and family groups (as worked out by `lib/access.js`), notes linked to a security or to nothing
  (firm-level), and an unlinked task only when they created it or it is assigned to them. Anything
  else returns 404, and such a user cannot link a note or task to a client outside their scope:
  that is a 404 too, whether or not the record exists.

## Exported

```js
ENTITY_KINDS                 // ['account', 'owner', 'family_group', 'security', 'none']
visibleClients(db, user)     // null for an unrestricted user, else { account: [ids], owner: [ids], family_group: [ids] }
```

The dashboard reads `task` directly (the user's open and overdue tasks) after checking the table
exists.

## Tests

```
WC_TEST_DB=wealthcortex_test_alerts WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,dashboard,alerts,notes WC_MIGRATION_PREFIXES=00,05 npx vitest run src/modules/notes
```

## Security

| Route | Roles | Coverage rule |
|---|---|---|
| `GET /api/notes`, `GET /api/notes/:id` | any signed-in user | list filtered to visible clients; 404 by id outside them |
| `POST /api/notes` | every role except `viewer` | the linked client must be visible |
| `PUT /api/notes/:id`, `DELETE /api/notes/:id` | every role except `viewer`, and only the note's author or an administrator (403 otherwise) | 404 outside coverage; the new link must be visible |
| `GET /api/tasks`, `GET /api/tasks/:id` | any signed-in user | as notes; unlinked tasks only for their creator and assignee when the user is limited |
| `GET /api/tasks/assignees` | any signed-in user | names only, at most 50 |
| `POST /api/tasks`, `PUT /api/tasks/:id`, `POST /api/tasks/:id/complete`, `/reopen` | every role except `viewer` | 404 outside coverage |
| `DELETE /api/tasks/:id` | every role except `viewer`, and only the creator, the assignee or an administrator | 404 outside coverage |

- A body sets `entity_kind`, `entity_id`, `body`, `pinned` (notes) or `entity_kind`, `entity_id`,
  `title`, `detail`, `due_date`, `assigned_to`, `status` (tasks). Ids, `created_by`, `completed_by`
  and timestamps are never read from a request.
- Every create, update, complete, reopen and delete writes an `audit_log` row (`note` / `task`) in
  the same transaction as the change.
- Text is capped (note 10,000, title 300, detail 10,000, search text 200). Search text is matched
  literally (`%` and `_` are not wildcards). `page` and `pageSize` are clamped (page size at most 500).
