// Encrypts sensitive values that are still stored in clear, and re-encrypts values written with an older key.
//
//   npm run db:encrypt -w server                 encrypt what is not encrypted, move everything to the current key
//   npm run db:encrypt -w server -- --dry-run    only count what would change
//
// Safe to run more than once, and while the server is running: a value that is already encrypted with the
// current key and has the right blind index is left alone. Key rotation: start the server with the new
// WC_DATA_KEY and the old one in WC_DATA_KEYS_OLD, run this, then remove the old key (see docs/security.md).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blindIndex, currentKeyId, decrypt, encrypt, isEncrypted, keyIdOf } from '../lib/datakey.js';
import { ENCRYPTED_COLUMNS, bidxColumn } from '../lib/sensitive.js';

const BATCH = 500;
// Encrypted values without a blind index (nothing searches for them).
const SECRET_COLUMNS = { user_mfa: { key: 'user_id', columns: ['secret', 'pending_secret'] } };

/**
 * Bring every encrypted column up to date. `db` is anything with .query(). Returns one line per column:
 * { table, column, rows, encrypted (were in clear), rekeyed (were under an old key), reindexed (blind index fixed) }.
 */
export async function encryptExisting(db, { dryRun = false } = {}) {
  const current = currentKeyId();
  const report = [];
  for (const [table, columns] of Object.entries(ENCRYPTED_COLUMNS)) {
    for (const column of columns) {
      const context = `${table}.${column}`;
      const bidx = bidxColumn(column);
      const line = { table, column, rows: 0, encrypted: 0, rekeyed: 0, reindexed: 0 };
      let last = 0;
      for (;;) {
        const { rows } = await db.query(
          `select id, "${column}" as value, "${bidx}" as bidx from ${table} where id > $1 and "${column}" is not null and "${column}" <> '' order by id limit ${BATCH}`, [last]);
        if (!rows.length) break;
        for (const row of rows) {
          last = row.id;
          line.rows += 1;
          const wasPlain = !isEncrypted(row.value);
          const oldKey = !wasPlain && keyIdOf(row.value) !== current;
          const plain = decrypt(row.value, context);
          const index = blindIndex(plain, context);
          if (!wasPlain && !oldKey && row.bidx === index) continue;
          if (wasPlain) line.encrypted += 1;
          else if (oldKey) line.rekeyed += 1;
          else line.reindexed += 1;
          if (dryRun) continue;
          const value = wasPlain || oldKey ? encrypt(plain, context) : row.value;
          // Only when the row still holds what was read: a change made meanwhile by the application is already encrypted.
          await db.query(`update ${table} set "${column}" = $2, "${bidx}" = $3 where id = $1 and "${column}" = $4`, [row.id, value, index, row.value]);
        }
      }
      report.push(line);
    }
  }
  for (const [table, { key, columns }] of Object.entries(SECRET_COLUMNS)) {
    for (const column of columns) {
      const context = `${table}.${column}`;
      const line = { table, column, rows: 0, encrypted: 0, rekeyed: 0, reindexed: 0 };
      const { rows } = await db.query(`select "${key}" as id, "${column}" as value from ${table} where "${column}" is not null`);
      for (const row of rows) {
        line.rows += 1;
        if (isEncrypted(row.value) && keyIdOf(row.value) === current) continue;
        if (isEncrypted(row.value)) line.rekeyed += 1;
        else line.encrypted += 1;
        if (!dryRun) await db.query(`update ${table} set "${column}" = $2 where "${key}" = $1 and "${column}" = $3`, [row.id, encrypt(decrypt(row.value, context), context), row.value]);
      }
      report.push(line);
    }
  }
  return report;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const dryRun = process.argv.includes('--dry-run');
  const { checkConfig, config } = await import('../config.js');
  const { pool } = await import('../db.js');
  try {
    for (const warning of checkConfig()) if (/WC_DATA_KEY/.test(warning)) console.warn(`[security] ${warning}`);
    const report = await encryptExisting(pool, { dryRun });
    for (const r of report) {
      console.log(`${`${r.table}.${r.column}`.padEnd(28)} ${String(r.rows).padStart(7)} values: ${r.encrypted} encrypted, ${r.rekeyed} moved to the current key, ${r.reindexed} re-indexed`);
    }
    const changed = report.reduce((n, r) => n + r.encrypted + r.rekeyed + r.reindexed, 0);
    console.log(dryRun ? `${changed} values would change (dry run; nothing was written)` : `done: ${changed} values changed in database "${config.db.database}", current key ${currentKeyId()}`);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
