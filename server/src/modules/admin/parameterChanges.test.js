import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query } from '../../db.js';
import { api, loginAs, resetDb } from '../../../test/helpers.js';

// Parameter changes with a second approver (parameterChanges.js).
describe('parameter changes with a second approver', () => {
  let admin; let otherAdmin; let checker; let ops;
  const idOf = async (key) => (await query('select id from parameter where key = $1', [key])).rows[0].id;
  const valueOf = async (key) => (await query('select value from parameter where key = $1', [key])).rows[0].value;

  beforeAll(async () => {
    await resetDb();
    admin = await api();
    otherAdmin = await api();
    checker = await loginAs('checker');
    ops = await loginAs('operations');
  });
  afterAll(async () => {
    await query("update parameter set value = 'false' where key in ('parameter_changes_need_approval', 'order_verify_four_eyes')");
  });

  it('is off by default: an administrator saves a parameter at once', async () => {
    const id = await idOf('order_stale_price_days');
    expect((await admin.put(`/api/parameters/${id}`, { value: '5' })).status).toBe(200);
    expect(await valueOf('order_stale_price_days')).toBe('5');
    await query("update parameter set value = '7' where key = 'order_stale_price_days'");
  });

  it('once switched on, a change waits for a checker or another administrator, and the history shows it', async () => {
    // Switching it on takes effect at once.
    expect((await admin.put(`/api/parameters/${await idOf('parameter_changes_need_approval')}`, { value: 'true' })).status).toBe(200);

    const id = await idOf('order_verify_four_eyes');
    const direct = await admin.put(`/api/parameters/${id}`, { value: 'true' });
    expect(direct.status).toBe(422);
    expect(direct.body.error.code).toBe('needs_second_approval');
    expect(await valueOf('order_verify_four_eyes')).toBe('false');

    expect((await ops.post(`/api/admin/parameters/${id}/change-request`, { value: 'true', reason: 'x' })).status).toBe(403);
    expect((await admin.post(`/api/admin/parameters/${id}/change-request`, { value: 'true' })).status).toBe(400); // no reason
    expect((await admin.post(`/api/admin/parameters/${id}/change-request`, { value: 'maybe', reason: 'x' })).status).toBe(400); // not a boolean
    expect((await admin.post(`/api/admin/parameters/${id}/change-request`, { value: 'false', reason: 'x' })).status).toBe(422); // no change

    const asked = await admin.post(`/api/admin/parameters/${id}/change-request`, { value: 'true', reason: 'Dealers must not verify their own orders' });
    expect(asked.status).toBe(202);
    expect(asked.body.action_request).toMatchObject({ kind: 'parameter_change', status: 'pending', summary: 'order_verify_four_eyes: false to true' });
    expect(await valueOf('order_verify_four_eyes')).toBe('false');
    // One request at a time per parameter.
    expect((await otherAdmin.post(`/api/admin/parameters/${id}/change-request`, { value: 'true', reason: 'Again' })).status).toBe(409);

    // Not by the one who asked; by a checker.
    expect((await admin.post(`/api/action-requests/${asked.body.action_request.id}/approve`)).status).toBe(403);
    const approved = await checker.post(`/api/action-requests/${asked.body.action_request.id}/approve`);
    expect(approved.status).toBe(200);
    expect(await valueOf('order_verify_four_eyes')).toBe('true');

    const history = (await admin.get('/api/admin/parameter-history', { key: 'order_verify_four_eyes' })).body.rows;
    expect(history[0]).toMatchObject({ key: 'order_verify_four_eyes', old_value: 'false', new_value: 'true', user_id: checker.user.id });
  });

  it('closes a request as out of date when the parameter changed after it was made', async () => {
    const id = await idOf('order_limit_price_band_pct');
    const asked = await admin.post(`/api/admin/parameters/${id}/change-request`, { value: '15', reason: 'Tighter band' });
    expect(asked.status).toBe(202);
    await query("update parameter set value = '25' where key = 'order_limit_price_band_pct'");
    const decided = await otherAdmin.post(`/api/action-requests/${asked.body.action_request.id}/approve`);
    expect(decided.status).toBe(422);
    expect(await valueOf('order_limit_price_band_pct')).toBe('25');
    await query("update parameter set value = '20' where key = 'order_limit_price_band_pct'");
  });

  it('switching the approval off needs approval too', async () => {
    const id = await idOf('parameter_changes_need_approval');
    expect((await admin.put(`/api/parameters/${id}`, { value: 'false' })).status).toBe(422);
    const asked = await admin.post(`/api/admin/parameters/${id}/change-request`, { value: 'false', reason: 'Trial over' });
    expect((await otherAdmin.post(`/api/action-requests/${asked.body.action_request.id}/approve`)).status).toBe(200);
    expect(await valueOf('parameter_changes_need_approval')).toBe('false');
  });
});
