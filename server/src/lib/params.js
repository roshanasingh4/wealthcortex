/** Read a system parameter, typed by its data_type. Returns `fallback` when missing or empty. */
export async function getParam(db, key, fallback = null) {
  const { rows } = await db.query('select value, data_type from parameter where key = $1', [key]);
  const row = rows[0];
  if (!row || row.value === null || row.value === '') return fallback;
  switch (row.data_type) {
    case 'integer': return Number.parseInt(row.value, 10);
    case 'boolean': return row.value === 'true';
    default: return row.value;
  }
}

/** Insert a parameter if it does not exist yet (modules call this from migrations or at startup). */
export async function ensureParam(db, { category, key, value, data_type = 'text', description = null, options = null }) {
  await db.query(
    `insert into parameter (category, key, value, data_type, description, options) values ($1, $2, $3, $4, $5, $6)
     on conflict (key) do nothing`,
    [category, key, value, data_type, description, options ? JSON.stringify(options) : null],
  );
}

/**
 * Maker-checker: may this user decide on a change made by `makerId` (one user id, or several when more than one
 * person worked on it)? Never their own change, unless the `allow_self_approval` parameter (General, boolean,
 * default false) is switched on. That parameter can only be changed by an administrator, and the change is audited.
 */
export async function mayDecideOn(db, user, makerId) {
  const makers = (Array.isArray(makerId) ? makerId : [makerId]).filter((m) => m !== null && m !== undefined);
  if (!user?.id || !makers.some((m) => Number(m) === Number(user.id))) return true;
  return (await getParam(db, 'allow_self_approval', false)) === true;
}

/** True when the audit log shows this record was approved at some point. */
export async function everApproved(db, entity, entityId) {
  const { rows } = await db.query("select 1 from audit_log where entity = $1 and entity_id = $2 and action = 'approve' limit 1", [entity, entityId]);
  return rows.length > 0;
}

/**
 * Users who created or edited a record since it was last approved, from the audit log. Used so that an earlier
 * maker cannot approve their own content after somebody else touched the record.
 */
export async function makersSinceApproval(db, entity, entityId) {
  const { rows } = await db.query(
    `select distinct user_id from audit_log
     where entity = $1 and entity_id = $2 and action in ('create', 'update') and user_id is not null
       and id > coalesce((select max(id) from audit_log where entity = $1 and entity_id = $2 and action = 'approve'), 0)`,
    [entity, entityId],
  );
  return rows.map((r) => r.user_id);
}
