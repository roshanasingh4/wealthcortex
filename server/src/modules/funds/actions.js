// The fund actions that need a second approver (lib/secondApproval.js): superseding a published NAV and paying a
// declared distribution. One user asks with a reason; a different checker or administrator approves, and the
// service function runs inside the approval's transaction.
import { one } from '../../db.js';
import { forbidden, notFound, rule } from '../../http.js';
import { D, formatInr, ZERO } from '../../lib/money.js';
import { registerActionKind } from '../../lib/secondApproval.js';
import { checkSupersede, fundAccountIds, getFund, mayPublish, payablePayouts, payDistribution, supersedeNav } from './service.js';

export const NAV_SUPERSEDE = 'nav_supersede';
export const DISTRIBUTION_PAY = 'distribution_pay';

export function registerFundActions() {
  registerActionKind({
    kind: NAV_SUPERSEDE,
    label: 'Supersede a published NAV',
    targetTable: 'fund_nav',
    async target(db, id) {
      const nav = await one(db, 'select n.id, n.date, n.fund_id, c.code as class_code from fund_nav n left join fund_class c on c.id = n.fund_class_id where n.id = $1', [id]);
      if (!nav) throw notFound('NAV');
      const fund = await getFund(db, nav.fund_id);
      // A NAV is about every investor of the fund: a user limited to some clients sees it only when all of them are theirs.
      return { label: `${fund.name}: NAV of ${nav.date}${nav.class_code ? `, class ${nav.class_code}` : ''}`, accountIds: await fundAccountIds(db, fund), what: 'NAV', path: `/funds/${fund.id}?tab=nav` };
    },
    async check(db, { targetId, payload, reason }, user) {
      const override = checkSupersede({ reason, nav_per_unit: payload.nav_per_unit });
      const nav = await one(db, 'select status, nav_per_unit from fund_nav where id = $1', [targetId]);
      if (nav.status !== 'published') throw rule('Only a published NAV can be superseded');
      if (!mayPublish(user)) throw forbidden('Only a checker or a fund manager can supersede a NAV');
      return {
        payload: override ? { nav_per_unit: override } : {},
        summary: override ? `Replace the published NAV per unit of ${nav.nav_per_unit} with ${override}` : `Replace the published NAV per unit of ${nav.nav_per_unit} with one recomputed from the books`,
      };
    },
    execute: (tx, request, user) => supersedeNav(tx, request.target_id, { reason: request.reason, nav_per_unit: request.payload.nav_per_unit ?? null }, user),
  });

  registerActionKind({
    kind: DISTRIBUTION_PAY,
    label: 'Pay a fund distribution',
    targetTable: 'fund_distribution',
    async target(db, id) {
      const dist = await one(db, 'select id, fund_id, record_date from fund_distribution where id = $1', [id]);
      if (!dist) throw notFound('Distribution');
      const fund = await getFund(db, dist.fund_id);
      return { label: `${fund.name}: distribution with record date ${dist.record_date}`, accountIds: await fundAccountIds(db, fund), what: 'Distribution', path: `/funds/${fund.id}?tab=distributions` };
    },
    async check(db, { targetId }) {
      const dist = await one(db, 'select * from fund_distribution where id = $1', [targetId]);
      const payouts = await payablePayouts(db, await getFund(db, dist.fund_id), dist);
      const gross = payouts.reduce((sum, p) => sum.plus(D(p.gross)), ZERO);
      return { payload: {}, summary: `Pay ${formatInr(gross)} from the fund account to ${payouts.length} investor${payouts.length === 1 ? '' : 's'} on ${dist.payment_date}, tax included` };
    },
    execute: (tx, request, user) => payDistribution(tx, request.target_id, user),
  });
}
