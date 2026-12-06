// The breach register: how a breach arose, by when it must be cured, exceptions that lapse or are outgrown, and
// the history of every step.
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query, withTx } from '../../db.js';
import { loginAs, makePrice, makeSecurity, resetDb, seedBasics } from '../../../test/helpers.js';
import { buy, fundedAccount } from '../orders/factories.js';
import { makeRule } from './factories.js';
import { normalizeRule, reviewAll } from './service.js';

const db = { query };
let base; let compliance; let traded; let drifted; let alpha; let beta; let firmRule;
const review = (date) => withTx((tx) => reviewAll(tx, date, compliance.user));
const breachOf = async (account) => (await query("select * from constraint_breach where account_id = $1 and context = 'post_trade' order by id desc limit 1", [account.id])).rows[0];
const events = async (id) => (await query('select date, event, actual, note from constraint_breach_event where breach_id = $1 order by id', [id])).rows;

// Rule: at most 10% in any one security, 30 days to cure.
// "Traded" account: 1,00,000 in, buys 150 Alpha at 100 on 3 Jan -> 15%.
// "Drifted" account: 1,00,000 in, buys 100 Beta at 100 on 3 Jan -> exactly 10%, inside the limit.
beforeAll(async () => {
  await resetDb();
  base = await seedBasics();
  compliance = await loginAs('compliance');
  alpha = base.equity;
  beta = await makeSecurity({ name: 'Beta Finance' });
  await makePrice(alpha.id, '2025-01-01', '100');
  await makePrice(beta.id, '2025-01-01', '100');
  traded = await fundedAccount(100000, { name: 'Traded Account' });
  drifted = await fundedAccount(100000, { name: 'Drifted Account' });
  await buy(traded, alpha, 150, 100);
  await buy(drifted, beta, 100, 100);
  firmRule = await makeRule({ kind: 'max_security_pct', limit_value: '10', cure_days: 30 });
});

describe('breach register', () => {
  it('records how a breach arose and by when it must be cured', async () => {
    const first = await review('2025-01-03');
    expect(first).toMatchObject({ opened: 1, updated: 0, reopened: 0, overdue: 0 });
    const b = await breachOf(traded);
    // The account bought on the review date, so trading caused it; 3 Jan + 30 days = 2 Feb.
    expect(b).toMatchObject({ status: 'open', cause: 'trade', first_date: '2025-01-03', cure_by: '2025-02-02', actual: '15.000000', worst_actual: '15.000000' });
    expect(await events(b.id)).toEqual([{ date: '2025-01-03', event: 'opened', actual: '15.000000', note: 'Alpha Industries is 15% of the portfolio; the limit is 10%' }]);
    expect(await breachOf(drifted)).toBeUndefined();

    // Beta rises to 120: 12,000 of 1,02,000 = 11.7647%. Nothing was traded since the last review, so prices did it.
    await makePrice(beta.id, '2025-01-06', '120');
    expect(await review('2025-01-06')).toMatchObject({ opened: 1, updated: 1 });
    expect(await breachOf(drifted)).toMatchObject({ cause: 'market', first_date: '2025-01-06', cure_by: '2025-02-05', actual: '11.764706' });
    expect((await events(b.id)).map((e) => [e.date, e.event])).toEqual([['2025-01-03', 'opened'], ['2025-01-06', 'measured']]);
  });

  it('runs an exception only until its date and only up to the figure that was approved', async () => {
    const b = await breachOf(traded);
    const url = `/api/constraints/breaches/${b.id}`;
    expect((await compliance.post(`${url}/approve`, { note: 'ok', reason_code: 'because' })).body.error.details).toEqual([{ path: 'reason_code', message: 'Unknown reason' }]);
    expect((await compliance.post(`${url}/approve`, { note: 'ok', approved_until: '2025-01-05' })).body.error.details).toEqual([{ path: 'approved_until', message: 'On or after 2025-01-06' }]);
    expect((await compliance.post(`${url}/resolve`, { note: 'ok', approved_until: '2025-03-01' })).status).toBe(400);
    const ok = await compliance.post(`${url}/approve`, { note: 'Client asked to keep the holding', reason_code: 'client_instruction', approved_until: '2025-01-10' });
    expect(ok.body).toMatchObject({ status: 'approved', reason_code: 'client_instruction', approved_until: '2025-01-10', approved_actual: '15.000000' });

    // Unchanged the next day: still approved.
    expect(await review('2025-01-07')).toMatchObject({ reopened: 0, updated: 2 });
    expect((await breachOf(traded)).status).toBe('approved');

    // Alpha rises to 110: 16,500 of 1,01,500 = 16.2562%, further out than the 15% that was approved.
    await makePrice(alpha.id, '2025-01-08', '110');
    expect(await review('2025-01-08')).toMatchObject({ reopened: 1 });
    const outgrown = await breachOf(traded);
    expect(outgrown).toMatchObject({ status: 'open', actual: '16.256158', worst_actual: '16.256158', cause: 'trade', cure_by: '2025-02-02' });
    expect(outgrown.note).toBe('Client asked to keep the holding | Now 16.26, further out than the 15 that was approved');

    // Approved again at the new figure until 9 Jan; the review of 10 Jan finds the approval has run out.
    await compliance.post(`${url}/approve`, { note: 'Approved at the higher weight', approved_until: '2025-01-09' });
    expect(await review('2025-01-09')).toMatchObject({ reopened: 0 });
    expect(await review('2025-01-10')).toMatchObject({ reopened: 1 });
    expect(await breachOf(traded)).toMatchObject({ status: 'open', note: 'Approved at the higher weight | The exception ran until 2025-01-09' });
    // The same day again writes nothing more to the history.
    const before = await events(b.id);
    expect(await review('2025-01-10')).toMatchObject({ reopened: 0, updated: 2 });
    expect(await events(b.id)).toEqual(before);
    expect(before.map((e) => [e.date, e.event])).toEqual([
      ['2025-01-03', 'opened'], ['2025-01-06', 'measured'], ['2025-01-06', 'approved'], ['2025-01-07', 'measured'], ['2025-01-08', 'reopened'],
      ['2025-01-08', 'approved'], ['2025-01-09', 'measured'], ['2025-01-10', 'reopened'],
    ]);
  });

  it('shows what is overdue, the ageing and the history, and clears a breach that is cured', async () => {
    const b = await breachOf(traded);
    // On 2 Feb the cure date has not passed; on 3 Feb it has (the drifted account has until 5 Feb).
    await query("update firm set processing_date = '2025-02-02'");
    expect((await compliance.get('/api/constraints/breaches', { overdue: 1 })).body.total).toBe(0);
    await query("update firm set processing_date = '2025-02-03'");
    const overdue = await compliance.get('/api/constraints/breaches', { overdue: 1 });
    expect(overdue.body.rows).toMatchObject([{ id: b.id, overdue: true, days_open: 31, cause: 'trade', cure_days: 30 }]);
    expect((await compliance.get('/api/constraints/breaches', { cause: 'market' })).body.rows).toMatchObject([{ account_id: drifted.id, overdue: false, days_open: 28 }]);
    expect((await compliance.get('/api/constraints/breaches/ageing')).body).toEqual({
      open: 2, approved: 0, overdue: 1, due_soon: 1, by_cause: { trade: 1, market: 1 }, by_age: { '0-7': 0, '8-30': 1, '31-90': 1, '90+': 0 },
    });
    expect(await review('2025-02-03')).toMatchObject({ overdue: 1 });

    const history = await compliance.get(`/api/constraints/breaches/${b.id}/history`);
    expect(history.body.breach).toMatchObject({ id: b.id, account_code: traded.code, sentence: 'Every account may hold at most 10% in any one security' });
    expect(history.body.events.at(-1)).toMatchObject({ date: '2025-02-03', event: 'measured', actual: '16.256158' });
    expect(history.body.events.find((e) => e.event === 'approved')).toMatchObject({ by_name: compliance.user.name, note: 'Client asked to keep the holding' });
    expect((await compliance.get('/api/constraints/breaches/reasons')).body).toContainEqual({ code: 'market_movement', name: 'Market movement' });

    // Beta falls back to 100: 10% again, so the drifted account is cured and its breach is closed by the review.
    await makePrice(beta.id, '2025-02-04', '100');
    expect(await review('2025-02-04')).toMatchObject({ resolved: 1 });
    const cured = await breachOf(drifted);
    expect(cured.status).toBe('resolved');
    expect((await events(cured.id)).at(-1)).toMatchObject({ date: '2025-02-04', event: 'cleared' });
  });

  it('keeps the history of another client from a user limited to some clients', async () => {
    const limited = await loginAs('compliance');
    await insert(db, 'user_scope', { user_id: limited.user.id, scope_kind: 'account', scope_id: drifted.id });
    const mine = await breachOf(drifted);
    const theirs = await breachOf(traded);
    expect((await limited.get(`/api/constraints/breaches/${mine.id}/history`)).status).toBe(200);
    expect((await limited.get(`/api/constraints/breaches/${theirs.id}/history`)).status).toBe(404);
    expect((await limited.get('/api/constraints/breaches/999999/history')).status).toBe(404);
    expect((await limited.get('/api/constraints/breaches/ageing')).body).toMatchObject({ open: 0, overdue: 0 });
  });

  it('accepts days to cure only on a rule that can stay in breach', async () => {
    expect((await normalizeRule(db, { kind: 'max_cash_pct', limit_value: '10', cure_days: '45' })).cure_days).toBe(45);
    await expect(normalizeRule(db, { kind: 'max_order_pct', limit_value: '5', cure_days: 5 })).rejects.toMatchObject({ details: [{ path: 'cure_days', message: 'A rule that only stops trades has nothing to cure; leave this empty' }] });
    await expect(normalizeRule(db, { kind: 'max_cash_pct', limit_value: '10', cure_days: '4000' })).rejects.toMatchObject({ details: [{ path: 'cure_days' }] });
    await expect(normalizeRule(db, { kind: 'min_positions', limit_value: '2.5' })).rejects.toMatchObject({ details: [{ path: 'limit_value', message: 'Must be a whole number' }] });
    expect(firmRule.cure_days).toBe(30);
  });
});
