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
 * Maker-checker: may this user decide on a change last made by `makerId`? Never their own change, unless the
 * `allow_self_approval` parameter (General, boolean, default false) is switched on.
 */
export async function mayDecideOn(db, user, makerId) {
  if (makerId === null || makerId === undefined || makerId !== user?.id) return true;
  return (await getParam(db, 'allow_self_approval', false)) === true;
}
