/** Record who changed what. `before`/`after` are plain objects or null. */
export async function audit(db, user, entity, entityId, action, before = null, after = null) {
  await db.query(
    'insert into audit_log (entity, entity_id, action, before, after, user_id) values ($1, $2, $3, $4, $5, $6)',
    [entity, entityId, action, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, user?.id ?? null],
  );
}
