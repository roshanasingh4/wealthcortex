import { redact } from './sensitive.js';

/**
 * Record who changed what. `before`/`after` are plain objects or null. Secrets (password hashes, file bytes)
 * are dropped and identifiers (tax ids, bank account numbers...) masked before anything is stored.
 */
export async function audit(db, user, entity, entityId, action, before = null, after = null) {
  await db.query(
    'insert into audit_log (entity, entity_id, action, before, after, user_id) values ($1, $2, $3, $4, $5, $6)',
    [entity, entityId, action, before ? JSON.stringify(redact(before)) : null, after ? JSON.stringify(redact(after)) : null, user?.id ?? null],
  );
}
