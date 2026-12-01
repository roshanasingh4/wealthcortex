// Corporate actions are owned by the corporate-actions module. This template only creates draft
// rows in its `corporate_action` table, and only when that table exists in this database.
import { many, one } from '../../../db.js';
import { rule } from '../../../http.js';
import { D } from '../../../lib/money.js';
import { col, registerTemplate, req } from './registry.js';

// The kinds the corporate-actions module accepts (its migration 010).
const KINDS = ['dividend', 'bonus', 'split', 'merger', 'demerger', 'rights', 'name_change', 'fund_dividend', 'capital_reduction', 'cost_reduction', 'redemption', 'coupon'];

/**
 * Is the corporate-actions module's table in this database? Kept on an exported object so that a test can
 * simulate "module not installed" (`vi.spyOn(corporateActionsProbe, 'tableExists')`) whatever the database holds.
 */
export const corporateActionsProbe = {
  async tableExists(db) {
    const r = await one(db, "select to_regclass('public.corporate_action') as t");
    return !!r?.t;
  },
};
const tableExists = (db) => corporateActionsProbe.tableExists(db);

// That module owns the table and may rename columns: each of our values is written to the first
// of these names that the table actually has.
const TARGETS = {
  security_id: ['security_id'],
  kind: ['kind', 'action_type', 'type'],
  ex_date: ['ex_date'],
  record_date: ['record_date'],
  pay_date: ['pay_date', 'payment_date', 'effective_date'],
  ratio_num: ['ratio_num', 'ratio_numerator', 'ratio_new'],
  ratio_den: ['ratio_den', 'ratio_denominator', 'ratio_old'],
  amount: ['amount', 'amount_per_unit', 'rate'],
  new_security_id: ['new_security_id', 'target_security_id', 'result_security_id'],
  narration: ['narration', 'notes', 'description'],
};

registerTemplate({
  code: 'corporate_actions',
  name: 'Corporate actions',
  description: 'Announced corporate actions, created as drafts for review.',
  target: 'corporate_action',
  requiresApproval: true,
  columns: [
    req('security', 'Security code or ISIN', 'code', { lookup: 'security', aliases: ['security', 'security code', 'isin', 'scrip code', 'symbol'], example: 'ALPHAIND' }),
    req('kind', 'Kind', 'select', { options: KINDS, aliases: ['action', 'action type', 'type', 'corporate action'], example: 'bonus' }),
    req('ex_date', 'Ex date', 'date', { aliases: ['ex-date', 'effective date'], example: '2025-07-10' }),
    col('record_date', 'Record date', 'date', { example: '2025-07-11' }),
    col('pay_date', 'Payment date', 'date', { aliases: ['pay date', 'payment date', 'credit date'], example: '' }),
    col('ratio_num', 'Ratio: new', 'number', { aliases: ['ratio new', 'ratio numerator', 'new shares'], example: '1', help: 'For a 1:2 bonus (one new share for every two held) enter 1' }),
    col('ratio_den', 'Ratio: held', 'number', { aliases: ['ratio held', 'ratio old', 'ratio denominator', 'old shares'], example: '2', help: 'For a 1:2 bonus enter 2' }),
    col('amount', 'Amount per unit', 'number', { aliases: ['rate', 'dividend per share', 'amount'], example: '' }),
    col('new_security', 'New security code', 'code', { lookup: 'security', aliases: ['new security', 'resulting security'], example: '' }),
    col('narration', 'Narration', 'text', { aliases: ['remarks', 'notes', 'description'], example: '' }),
  ],

  async available(db) {
    return (await tableExists(db)) ? null : 'Corporate actions are not available: the corporate actions module is not installed in this system.';
  },

  validateRow(ctx, row) {
    const p = row.parsed;
    const out = [];
    for (const key of ['ratio_num', 'ratio_den', 'amount']) {
      if (p[key] !== null && !D(p[key]).gt(0)) out.push({ path: key, message: 'Must be greater than zero' });
    }
    if ((p.ratio_num === null) !== (p.ratio_den === null)) out.push({ path: p.ratio_num === null ? 'ratio_num' : 'ratio_den', message: 'Give both parts of the ratio' });
    if (['bonus', 'split', 'rights', 'merger', 'demerger'].includes(p.kind) && p.ratio_num === null) out.push({ path: 'ratio_num', message: `Required for a ${p.kind}` });
    if (['dividend', 'fund_dividend', 'coupon'].includes(p.kind) && p.amount === null) out.push({ path: 'amount', message: `Required for a ${p.kind.replace('_', ' ')}` });
    return out;
  },

  async preparePost(ctx) {
    if (!(await tableExists(ctx.db))) throw rule('Corporate actions are not available: the corporate actions module is not installed in this system.');
    const cols = await many(ctx.db, "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'corporate_action'");
    ctx.state.columns = new Set(cols.map((c) => c.column_name));
  },

  async postRow(ctx, row) {
    const has = ctx.state.columns;
    const p = row.parsed;
    const data = {};
    for (const [key, names] of Object.entries(TARGETS)) {
      const target = names.find((n) => has.has(n));
      if (target && p[key] !== null && p[key] !== undefined) data[target] = p[key];
    }
    if (has.has('status')) data.status = 'draft';
    // A draft waits for a checker like one entered on the screen (the column's own default is 'approved').
    if (has.has('approval_status')) data.approval_status = 'pending';
    if (has.has('source')) data.source = 'import';
    if (has.has('batch_id')) data.batch_id = ctx.batch.id;
    if (has.has('created_by')) data.created_by = ctx.user?.id ?? null;
    if (has.has('updated_by')) data.updated_by = ctx.user?.id ?? null;
    const keys = Object.keys(data);
    const saved = await one(
      ctx.db,
      `insert into corporate_action (${keys.map((k) => `"${k}"`).join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')}) returning id`,
      keys.map((k) => data[k]),
    );
    return { status: 'posted', created_ref: { entity: 'corporate_action', id: saved.id, action: 'created' } };
  },

  async undoRow(ctx, row) {
    const id = row.created_ref?.id;
    if (!id) return;
    const current = await one(ctx.db, 'select * from corporate_action where id = $1', [id]);
    if (!current) return;
    if (current.status !== undefined && current.status !== 'draft') throw rule(`Corporate action ${id} is no longer a draft (${current.status}), so it cannot be removed`);
    await ctx.db.query('delete from corporate_action where id = $1', [id]);
  },
});
