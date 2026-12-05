// Master data templates: securities, family groups, owners, accounts and their bank and custody
// details. Each one validates with the same resource definition the CRUD screens use
// (parseBody + the resource's beforeSave), then inserts or updates by its natural key.
import { insert, many, one, update } from '../../../db.js';
import { HttpError, rule } from '../../../http.js';
import { audit } from '../../../lib/audit.js';
import { parseBody } from '../../../lib/crud.js';
import { bidxColumn, encryptedColumns, revealRow, revealRows, searchKeys } from '../../../lib/sensitive.js';
import { activateOnApproval } from '../../clients/accounts.js';
import { resources as clientResources } from '../../clients/resources.js';
import { resources as securityResources } from '../../securities/resources.js';
import { describeError } from '../service.js';
import { col, registerTemplate, req } from './registry.js';

const up = (v) => String(v ?? '').trim().toUpperCase();
const resource = (list, name) => {
  const def = list.find((r) => r.name === name);
  if (!def) throw new Error(`Resource "${name}" is not defined`);
  return def;
};

/** Identify records by their `code`. */
const byCode = (table) => ({
  keyOf: (p) => up(p.code),
  describe: (p) => `Code ${p.code}`,
  async loadExisting(ctx, rows) {
    const found = revealRows(table, await many(ctx.db, `select * from ${table} where upper(code) = any($1::text[])`, [[...new Set(rows.map((r) => up(r.parsed.code)).filter(Boolean))]]));
    return new Map(found.map((r) => [up(r.code), r]));
  },
  findOne: async (db, p) => revealRow(table, await one(db, `select * from ${table} where upper(code) = $1 for update`, [up(p.code)])),
});

/** Identify child records of an account by the account and one text column. */
const byAccountAnd = (table, column, label) => ({
  keyOf: (p) => `${p.account_id}|${up(p[column])}`,
  describe: (p) => `${label} ${p[column]} of account ${p.account}`,
  async loadExisting(ctx, rows) {
    const ids = [...new Set(rows.map((r) => r.parsed.account_id).filter(Boolean))];
    const found = revealRows(table, await many(ctx.db, `select * from ${table} where account_id = any($1::bigint[])`, [ids]));
    return new Map(found.map((r) => [`${r.account_id}|${up(r[column])}`, r]));
  },
  // An encrypted column is matched through its blind index; rows not encrypted yet are still compared as text.
  findOne: async (db, p) => revealRow(table, encryptedColumns(table).includes(column)
    ? await one(db, `select * from ${table} where account_id = $1 and (${bidxColumn(column)} = any($3::text[]) or (${bidxColumn(column)} is null and upper(${column}) = $2)) for update`,
      [p.account_id, up(p[column]), searchKeys(table, column, p[column])])
    : await one(db, `select * from ${table} where account_id = $1 and upper(${column}) = $2 for update`, [p.account_id, up(p[column])])),
});

/**
 * Build a master template over a CRUD resource definition.
 * Columns map to resource fields through `field` (default: the column key; `<key>_id` for codes).
 * A blank cell leaves the field alone: defaults apply on a new record, the stored value stays on an update.
 */
function masterTemplate({ code, name, description, def, columns, identify, derive, afterCreate }) {
  const fieldOf = (c) => c.field || (c.type === 'code' ? `${c.key}_id` : c.key);
  const keyOfField = new Map(columns.map((c) => [fieldOf(c), c.key]));

  function bodyOf(ctx, row) {
    const body = {};
    for (const c of columns) {
      const value = c.type === 'code' ? row.parsed[`${c.key}_id`] ?? null : row.parsed[c.key];
      if (value !== null && value !== undefined) body[fieldOf(c)] = value;
    }
    return body;
  }

  const toColumnErrors = (err) => describeError(err).map((e) => ({ path: keyOfField.get(e.path) ?? e.path, message: e.message }));

  return registerTemplate({
    code, name, description, target: 'master', columns, requiresApproval: true,

    async prepare(ctx, rows) {
      const ok = rows.filter((r) => !r.errors.length);
      // Values worked out from other columns go into row.parsed, which is what posting reads later.
      if (derive) for (const row of ok) derive(ctx, row);
      ctx.state.existing = await identify.loadExisting(ctx, ok);
      const first = new Map();
      for (const row of ok) {
        const key = identify.keyOf(row.parsed);
        if (first.has(key)) row.errors.push({ path: columns[0].key, message: `${identify.describe(row.parsed)} is already on row ${first.get(key)} of this file` });
        else first.set(key, row.row_no);
      }
    },

    async validateRow(ctx, row) {
      const existing = ctx.state.existing.get(identify.keyOf(row.parsed)) || null;
      try {
        const data = parseBody(def, bodyOf(ctx, row), { partial: !!existing });
        if (def.beforeSave) {
          // beforeSave may write (clearing another row's default flag), so it runs in a savepoint that is always undone.
          await ctx.db.query('savepoint imp_val');
          try {
            await def.beforeSave(ctx.db, data, { user: ctx.user, existing });
          } finally {
            await ctx.db.query('rollback to savepoint imp_val');
          }
        }
        return [];
      } catch (err) {
        if (err instanceof HttpError || err?.code) return toColumnErrors(err);
        throw err;
      }
    },

    async postRow(ctx, row) {
      const { db, user } = ctx;
      const existing = await identify.findOne(db, row.parsed);
      let data;
      try {
        data = parseBody(def, bodyOf(ctx, row), { partial: !!existing });
        if (def.beforeSave) await def.beforeSave(db, data, { user, existing });
      } catch (err) {
        if (err instanceof HttpError) throw new HttpError(err.status, err.code, err.message, toColumnErrors(err).filter((e) => e.path));
        throw err;
      }
      const before = existing ? Object.fromEntries(Object.keys(data).map((k) => [k, existing[k]])) : null;
      data.updated_by = user?.id ?? null;
      if (def.approval) {
        // A record loaded by an approved batch is approved with it; otherwise it waits for a checker like any other change.
        data.approval_status = ctx.approved ? 'approved' : 'pending';
        data.approved_by = ctx.approved ? ctx.batch.approved_by : null;
        data.approved_at = ctx.approved ? new Date() : null;
        data.rejection_reason = null;
      }
      let saved;
      if (existing) saved = await update(db, def.table, existing.id, data);
      else {
        data.created_by = user?.id ?? null;
        saved = await insert(db, def.table, data);
      }
      if (def.afterSave) await def.afterSave(db, saved, { user, existing });
      await audit(db, user, def.table, saved.id, existing ? 'update' : 'create', existing, saved);
      if (!existing && afterCreate) await afterCreate(ctx, saved);
      return { status: 'posted', created_ref: { entity: def.table, id: saved.id, action: existing ? 'updated' : 'created', ...(before ? { before } : {}) } };
    },

    async undoRow(ctx, row) {
      const ref = row.created_ref;
      if (!ref?.id) return;
      const current = revealRow(def.table, await one(ctx.db, `select * from ${def.table} where id = $1 for update`, [ref.id]));
      if (!current) return; // already removed by hand
      if (ref.action === 'updated') {
        const before = Object.fromEntries(Object.entries(ref.before || {}).map(([k, v]) => [k, v !== null && typeof v === 'object' ? JSON.stringify(v) : v]));
        const restored = await update(ctx.db, def.table, ref.id, { ...before, updated_by: ctx.user?.id ?? null });
        await audit(ctx.db, ctx.user, def.table, ref.id, 'update', current, restored);
        return;
      }
      try {
        await ctx.db.query('savepoint imp_del');
        await ctx.db.query(`delete from ${def.table} where id = $1`, [ref.id]);
        await ctx.db.query('release savepoint imp_del');
      } catch (err) {
        await ctx.db.query('rollback to savepoint imp_del');
        if (err.code === '23503') throw rule(`${def.label} ${current.code ?? current.account_no ?? current.client_id ?? ref.id} is already used by other records`);
        throw err;
      }
      await audit(ctx.db, ctx.user, def.table, ref.id, 'delete', current, null);
    },
  });
}

const text = (key, label, extra = {}) => col(key, label, 'text', extra);
const code = req('code', 'Code', 'text', { example: 'CODE01' });
const name = req('name', 'Name', 'text', { example: 'Sample name' });
const accountCode = req('account', 'Account code', 'code', { lookup: 'account', aliases: ['account', 'client code', 'portfolio code'], example: 'AC0001' });
const choices = (def, field) => def.fields.find((f) => f.name === field).options.map((o) => o.value);

// ---- securities

const securityDef = resource(securityResources, 'securities');

masterTemplate({
  code: 'securities',
  name: 'Securities',
  description: 'Security master records. Existing codes are updated.',
  def: securityDef,
  identify: byCode('security'),
  columns: [
    { ...code, aliases: ['security code', 'scrip code', 'symbol'], example: 'ALPHAIND' },
    { ...name, aliases: ['security name', 'scrip name', 'description'], example: 'Alpha Industries' },
    text('isin', 'ISIN', { example: 'INE000A01010' }),
    col('security_type', 'Security type', 'code', { lookup: 'security_type', aliases: ['type', 'type code', 'instrument type'], example: 'EQUITY', help: 'May be left blank when the detailed type is given' }),
    col('security_subtype', 'Detailed type', 'code', { lookup: 'security_subtype', aliases: ['subtype', 'sub type', 'subtype code', 'detailed security type'], example: 'EQ_LISTED' }),
    col('issuer', 'Issuer code', 'code', { lookup: 'issuer', aliases: ['issuer'] }),
    col('registrar', 'Registrar code', 'code', { lookup: 'registrar', aliases: ['registrar'] }),
    col('exchange', 'Exchange code', 'code', { lookup: 'exchange', aliases: ['exchange'] }),
    col('face_value', 'Face value', 'number', { example: '10' }),
    col('lot_size', 'Lot size', 'number', { aliases: ['market lot'], example: '1' }),
    text('currency', 'Currency', { example: 'INR', upper: true }),
    text('sector', 'Sector', { aliases: ['industry'], example: 'Industrials' }),
    text('market_cap_bucket', 'Market-cap bucket', { aliases: ['market cap', 'cap'], example: 'Large cap' }),
    col('active', 'Active', 'boolean', { example: 'yes' }),
    col('coupon_rate', 'Coupon rate (%)', 'number', { aliases: ['coupon', 'coupon rate', 'interest rate'] }),
    col('coupon_frequency', 'Coupon frequency', 'integer', { aliases: ['frequency', 'coupons per year'], help: '0 = at maturity, 1, 2, 4 or 12 a year' }),
    col('day_count', 'Day count', 'select', { options: choices(securityDef, 'day_count') }),
    col('issue_date', 'Issue date', 'date'),
    col('maturity_date', 'Maturity date', 'date', { aliases: ['maturity', 'redemption date'] }),
    col('redemption_value', 'Redemption value', 'number'),
    col('underlying', 'Underlying security code', 'code', { lookup: 'security', aliases: ['underlying', 'underlying code'] }),
    col('derivative_kind', 'Derivative kind', 'select', { options: choices(securityDef, 'derivative_kind'), aliases: ['option type'] }),
    col('expiry_date', 'Expiry date', 'date', { aliases: ['expiry'] }),
    col('strike', 'Strike', 'number', { aliases: ['strike price'] }),
    col('multiplier', 'Multiplier', 'number', { aliases: ['contract size', 'contract multiplier'] }),
    text('fund_plan', 'Fund plan', { aliases: ['plan'] }),
    col('fund_option', 'Fund option', 'select', { options: choices(securityDef, 'fund_option'), aliases: ['option'] }),
  ],
  derive(ctx, row) {
    // The detailed type knows its own type, so the file need not repeat it.
    if (row.parsed.security_type_id === undefined && row.parsed.security_subtype) {
      const sub = ctx.record('security_subtype', row.parsed.security_subtype);
      if (sub) row.parsed.security_type_id = sub.security_type_id;
    }
  },
});

// ---- clients

const groupDef = resource(clientResources, 'family-groups');
const ownerDef = resource(clientResources, 'owners');
const accountDef = resource(clientResources, 'accounts');
const bankDef = resource(clientResources, 'account-banks');
const custodyDef = resource(clientResources, 'account-custody');

masterTemplate({
  code: 'family_groups',
  name: 'Family groups',
  description: 'Client family groups. Existing codes are updated.',
  def: groupDef,
  identify: byCode('family_group'),
  columns: [
    { ...code, aliases: ['family code', 'group code', 'family group code'], example: 'FG001' },
    { ...name, aliases: ['family name', 'group name', 'family group'], example: 'Meridian Family' },
    text('contact_name', 'Contact name', { aliases: ['contact', 'contact person'] }),
    col('relationship_manager', 'Relationship manager code', 'code', { lookup: 'staff', aliases: ['relationship manager', 'rm', 'rm code'] }),
    col('advisor', 'Advisor code', 'code', { lookup: 'staff', aliases: ['advisor'] }),
    col('branch', 'Branch code', 'code', { lookup: 'branch', aliases: ['branch'] }),
    text('email', 'Email', { example: 'family@example.com' }),
    text('phone', 'Phone', { aliases: ['mobile'] }),
    text('address', 'Address'),
    text('city', 'City'),
    text('state', 'State'),
    text('postal_code', 'Postal code', { aliases: ['pin', 'pin code', 'pincode', 'zip'] }),
    col('contact_preference', 'Contact preference', 'select', { options: choices(groupDef, 'contact_preference') }),
  ],
});

masterTemplate({
  code: 'owners',
  name: 'Owners',
  description: 'Owners within a family group. Existing codes are updated.',
  def: ownerDef,
  identify: byCode('owner'),
  columns: [
    { ...code, aliases: ['owner code', 'client code', 'investor code'], example: 'OW001' },
    { ...name, aliases: ['owner name', 'client name', 'investor name'], example: 'Sample Owner' },
    col('family_group', 'Family group code', 'code', { lookup: 'family_group', aliases: ['family group', 'family code', 'group code'], example: 'FG001', help: 'Required for a new owner' }),
    col('kind', 'Kind', 'select', { options: choices(ownerDef, 'kind'), aliases: ['type', 'owner type', 'status'], example: 'individual' }),
    text('tax_id', 'Tax ID', { aliases: ['pan', 'tax number'], example: '' }),
    col('date_of_birth', 'Date of birth', 'date', { aliases: ['dob', 'date of incorporation'] }),
    text('email', 'Email'),
    text('phone', 'Phone', { aliases: ['mobile'] }),
    col('is_head_of_family', 'Head of family', 'boolean', { aliases: ['head', 'head of family'], example: 'no' }),
  ],
});

masterTemplate({
  code: 'accounts',
  name: 'Accounts',
  description: 'Client accounts. Existing codes are updated; new accounts become active when the batch is approved.',
  def: accountDef,
  identify: byCode('account'),
  columns: [
    { ...code, aliases: ['account code', 'portfolio code'], example: 'AC0001' },
    { ...name, aliases: ['account name', 'portfolio name'], example: 'Sample Owner - Core Equity' },
    col('owner', 'Owner code', 'code', { lookup: 'owner', aliases: ['owner', 'client code', 'investor code'], example: 'OW001', help: 'Required for a new account' }),
    col('strategy', 'Strategy code', 'code', { lookup: 'strategy', aliases: ['strategy', 'product', 'scheme'], example: '' }),
    col('pool', 'Pool code', 'code', { lookup: 'pool', aliases: ['pool'] }),
    col('service_type', 'Service type', 'select', { options: choices(accountDef, 'service_type'), example: 'discretionary' }),
    col('account_kind', 'Account kind', 'select', { options: choices(accountDef, 'account_kind') }),
    col('holding_mode', 'Holding mode', 'select', { options: choices(accountDef, 'holding_mode'), aliases: ['mode of holding'] }),
    col('inception_date', 'Inception date', 'date', { aliases: ['inception', 'start date', 'activation date'], example: '2025-04-01', help: 'A new account with an inception date becomes active on that date' }),
    col('performance_start_date', 'Performance start date', 'date'),
    col('taxable', 'Taxable', 'boolean'),
    col('residency', 'Residency', 'select', { options: choices(accountDef, 'residency') }),
    col('lot_method', 'Tax-lot method', 'select', { options: choices(accountDef, 'lot_method'), aliases: ['lot method', 'costing method'] }),
    col('default_capital_treatment', 'Default treatment of inflows', 'select', { options: choices(accountDef, 'default_capital_treatment') }),
    col('distributor', 'Distributor code', 'code', { lookup: 'distributor', aliases: ['distributor'] }),
    col('distributor_share_pct', 'Distributor share of fees (%)', 'number', { aliases: ['distributor share'] }),
    col('risk_profile', 'Risk profile', 'select', { options: choices(accountDef, 'risk_profile') }),
    col('kyc_status', 'KYC status', 'select', { options: choices(accountDef, 'kyc_status') }),
    text('kyc_ref', 'KYC reference'),
    text('email', 'Email'),
    text('phone', 'Phone', { aliases: ['mobile'] }),
    text('notes', 'Notes', { aliases: ['remarks'] }),
  ],
  // Same step the approve button takes: a pending account with an inception date becomes active, with a status history row.
  async afterCreate(ctx, account) {
    if (ctx.approved) await activateOnApproval(ctx.db, account, { user: ctx.user });
  },
});

masterTemplate({
  code: 'account_banks',
  name: 'Account bank details',
  description: 'Bank accounts linked to client accounts.',
  def: bankDef,
  identify: byAccountAnd('account_bank', 'account_no', 'Bank account'),
  columns: [
    accountCode,
    req('bank', 'Bank code', 'code', { lookup: 'bank', aliases: ['bank'], example: 'BNK01' }),
    req('account_no', 'Bank account number', 'text', { aliases: ['account number', 'bank account', 'bank account no', 'account no'], example: '000123456789' }),
    col('kind', 'Kind', 'select', { options: choices(bankDef, 'kind'), aliases: ['account type', 'type'], example: 'savings' }),
    col('is_default', 'Default', 'boolean', { aliases: ['default', 'primary'], example: 'yes' }),
  ],
});

masterTemplate({
  code: 'account_custody',
  name: 'Account custody details',
  description: 'Custody (demat) accounts linked to client accounts.',
  def: custodyDef,
  identify: byAccountAnd('account_custody', 'client_id', 'Custody account'),
  columns: [
    accountCode,
    req('custodian', 'Custodian code', 'code', { lookup: 'custodian', aliases: ['custodian', 'dp', 'depository participant'], example: 'CUS01' }),
    req('client_id', 'Client / demat ID', 'text', { aliases: ['client id', 'demat id', 'demat account', 'dp client id', 'custody account'], example: '1200000000012345' }),
    col('is_default', 'Default', 'boolean', { aliases: ['default', 'primary'], example: 'yes' }),
  ],
});
