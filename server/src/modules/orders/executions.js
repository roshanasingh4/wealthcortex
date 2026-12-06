// Executions file: the broker's fills against sent blocks, loaded through the import framework (template
// `executions`). Each row becomes a deal on its block, allocated over the block's orders and posted, exactly as if
// the dealer had entered it (enterDeal + postDeal), so the pre-checks, the limit-price rule and the allocation are
// the same. Deleting the batch cancels the deals (their transactions are reversed and the fills taken back).

import { many } from '../../db.js';
import { D } from '../../lib/money.js';
import { getParam } from '../../lib/params.js';
import { col, registerTemplate, req } from '../imports/templates/registry.js';
import { cancelDeal, enterDeal, postDeal } from './service.js';

const has = (v) => v !== null && v !== undefined && v !== '';
const byTradeDate = (a, b) => (a.parsed.trade_date < b.parsed.trade_date ? -1 : a.parsed.trade_date > b.parsed.trade_date ? 1 : a.row_no - b.row_no);
const plain = (v) => D(v).toDecimalPlaces(6).toFixed().replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');

registerTemplate({
  code: 'executions',
  name: 'Executions',
  description: 'Fills from the broker against sent blocks, one row per fill. Each row is entered as a deal, allocated over the block\'s orders and posted.',
  target: 'deal',
  requiresApproval: true,
  columns: [
    req('block_id', 'Block', 'integer', { aliases: ['block', 'block id', 'block no', 'block number', 'order block'], example: '1042' }),
    col('side', 'Side', 'select', { options: [{ value: 'buy', label: 'Buy' }, { value: 'sell', label: 'Sell' }], aliases: ['buy/sell', 'b/s', 'transaction type'], example: 'BUY', help: 'Checked against the block when given' }),
    col('security_code', 'Security code or ISIN', 'text', { aliases: ['security', 'security code', 'isin', 'scrip', 'symbol'], example: 'ALPHAIND', help: 'Checked against the block when given' }),
    req('trade_date', 'Trade date', 'date', { aliases: ['date', 'execution date', 'deal date'], example: '2025-04-15' }),
    col('settle_date', 'Settlement date', 'date', { aliases: ['settle date', 'value date'], example: '2025-04-16' }),
    req('quantity', 'Executed quantity', 'number', { aliases: ['qty', 'executed qty', 'executed quantity', 'fill quantity', 'filled quantity', 'traded quantity'], example: '100', positive: true }),
    req('price', 'Price', 'number', { aliases: ['rate', 'executed price', 'average price', 'avg price', 'trade price', 'deal price'], example: '251.40', positive: true }),
    col('brokerage', 'Brokerage', 'number', { example: '25.14' }),
    col('taxes', 'Taxes', 'number', { aliases: ['tax', 'total taxes'], example: '30.20' }),
    col('other_charges', 'Other charges', 'number', { aliases: ['charges'], example: '0' }),
    col('accrued_interest', 'Accrued interest', 'number', { aliases: ['interest'], example: '', help: 'Bonds and other interest-bearing securities only' }),
    col('deal_ref', 'Broker reference', 'text', { aliases: ['reference', 'trade id', 'trade no', 'contract note', 'contract note no', 'order no', 'deal ref'], example: 'T-000123' }),
    col('outside_limit_reason', 'Reason for a price outside the limit', 'text', { aliases: ['outside limit reason', 'limit reason'], example: '', help: 'Required when the price is on the costly side of the block\'s limit' }),
  ],

  // The blocks the file names, with what is still open on each and the references already dealt.
  async prepare(ctx, rows) {
    const ids = [...new Set(rows.map((r) => Number(r.parsed.block_id)).filter((n) => Number.isSafeInteger(n) && n > 0))];
    const blocks = ids.length ? await many(ctx.db, `
      select b.id, b.status, b.side, b.basis, b.order_type, b.limit_price, b.total_quantity, b.filled_quantity, b.total_amount, b.filled_amount,
        s.code as security_code, s.isin
      from order_block b join security s on s.id = b.security_id where b.id = any($1)`, [ids]) : [];
    const refs = ids.length ? await many(ctx.db, "select order_block_id, deal_ref from deal where order_block_id = any($1) and status <> 'cancelled' and deal_ref is not null", [ids]) : [];
    ctx.state.blocks = new Map(blocks.map((b) => [b.id, b]));
    ctx.state.limitCheck = (await getParam(ctx.db, 'deal_limit_price_check', true)) !== false;
    ctx.state.refs = new Set(refs.map((r) => `${r.order_block_id}|${String(r.deal_ref).trim().toUpperCase()}`));
  },

  validateRow(ctx, row) {
    const p = row.parsed;
    const out = [];
    const b = ctx.state.blocks.get(Number(p.block_id));
    if (!b) return [{ path: 'block_id', message: `There is no block ${p.block_id}` }];
    if (b.status === 'open') out.push({ path: 'block_id', message: `Block ${b.id} has not been sent to the broker yet` });
    else if (!['sent', 'part_filled'].includes(b.status)) out.push({ path: 'block_id', message: `Block ${b.id} is ${b.status.replace('_', ' ')}; nothing more can be dealt on it` });
    if (has(p.side) && p.side !== b.side) out.push({ path: 'side', message: `Block ${b.id} is a ${b.side}` });
    if (has(p.security_code) && ![b.security_code, b.isin].filter(Boolean).map((c) => c.toUpperCase()).includes(String(p.security_code).trim().toUpperCase())) {
      out.push({ path: 'security_code', message: `Block ${b.id} is for ${b.security_code}` });
    }
    for (const k of ['brokerage', 'taxes', 'other_charges', 'accrued_interest']) if (has(p[k]) && D(p[k]).lt(0)) out.push({ path: k, message: 'Cannot be negative' });
    if (p.settle_date && p.settle_date < p.trade_date) out.push({ path: 'settle_date', message: 'Cannot be before the trade date' });
    // The same rule enterDeal applies, said before the batch is approved rather than when it is posted.
    if (ctx.state.limitCheck && b.order_type === 'limit' && b.limit_price !== null && has(p.price) && !has(p.outside_limit_reason)) {
      const worse = b.side === 'buy' ? D(p.price).gt(D(b.limit_price)) : D(p.price).lt(D(b.limit_price));
      if (worse) out.push({ path: 'outside_limit_reason', message: `The price of ${plain(p.price)} is ${b.side === 'buy' ? 'above' : 'below'} the block's limit of ${plain(b.limit_price)}. Give the reason it was accepted` });
    }
    if (has(p.deal_ref) && ctx.state.refs.has(`${b.id}|${String(p.deal_ref).trim().toUpperCase()}`)) {
      out.push({ path: 'deal_ref', message: `Block ${b.id} already has a deal with this reference. This row will be skipped.`, warning: true });
    }
    return out;
  },

  // Fills of one block in the file may not add up to more than is open on it.
  validateBatch(ctx, rows) {
    const used = new Map();
    for (const row of rows) {
      const b = ctx.state.blocks.get(Number(row.parsed.block_id));
      if (!b || row.errors.some((e) => e.warning)) continue;
      const add = b.basis === 'amount' ? D(row.parsed.quantity).times(D(row.parsed.price)) : D(row.parsed.quantity);
      const open = b.basis === 'amount' ? D(b.total_amount).minus(D(b.filled_amount)) : D(b.total_quantity).minus(D(b.filled_quantity));
      const total = (used.get(b.id) ?? D(0)).plus(add);
      if (total.gt(open)) row.errors.push({ path: 'quantity', message: `Fills on block ${b.id} come to ${plain(total)}, more than the ${plain(open)} still open on it` });
      else used.set(b.id, total);
    }
  },

  // Earlier trade dates first, then file order, so a block's fills post in the order they happened.
  sortRows: (rows) => rows.sort(byTradeDate),

  async preparePost(ctx, rows) {
    const ids = [...new Set(rows.map((r) => Number(r.parsed.block_id)))];
    const refs = ids.length ? await many(ctx.db, "select order_block_id, deal_ref from deal where order_block_id = any($1) and status <> 'cancelled' and deal_ref is not null", [ids]) : [];
    ctx.state.refs = new Set(refs.map((r) => `${r.order_block_id}|${String(r.deal_ref).trim().toUpperCase()}`));
  },

  async postRow(ctx, row) {
    const p = row.parsed;
    if (has(p.deal_ref) && ctx.state.refs?.has(`${Number(p.block_id)}|${String(p.deal_ref).trim().toUpperCase()}`)) {
      return { status: 'skipped', path: 'deal_ref', message: 'This block already has a deal with this reference' };
    }
    const deal = await enterDeal(ctx.db, Number(p.block_id), {
      trade_date: p.trade_date, settle_date: p.settle_date || null, quantity: String(p.quantity), price: String(p.price),
      brokerage: has(p.brokerage) ? String(p.brokerage) : undefined, taxes: has(p.taxes) ? String(p.taxes) : undefined,
      other_charges: has(p.other_charges) ? String(p.other_charges) : undefined, accrued_interest: has(p.accrued_interest) ? String(p.accrued_interest) : undefined,
      deal_ref: has(p.deal_ref) ? String(p.deal_ref) : `Import ${ctx.batch.id} row ${row.row_no}`, outside_limit_reason: has(p.outside_limit_reason) ? p.outside_limit_reason : undefined,
    }, ctx.user);
    await postDeal(ctx.db, deal.id, ctx.user);
    if (has(p.deal_ref)) ctx.state.refs?.add(`${Number(p.block_id)}|${String(p.deal_ref).trim().toUpperCase()}`);
    return { status: 'posted', created_ref: { entity: 'deal', id: deal.id } };
  },

  // The reverse of the posting order: later fills are taken back first.
  undoOrder: (rows) => [...rows].sort(byTradeDate).reverse(),

  async undoRow(ctx, row) {
    const id = row.created_ref?.id;
    if (!id) return;
    const [deal] = await many(ctx.db, 'select status from deal where id = $1', [id]);
    if (!deal || deal.status === 'cancelled') return;
    await cancelDeal(ctx.db, id, `Import batch ${ctx.batch.id} deleted`, ctx.user);
  },
});
