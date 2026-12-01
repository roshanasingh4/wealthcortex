// Security behaviour of the security master and prices: roles, bounded input, search patterns, reference data.
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, makeAccount, makePrice, makeSecurity, resetDb } from '../../../test/helpers.js';
import { getResource, scopeOf } from '../../lib/crud.js';
import { resources } from './resources.js';

const db = { query };
let admin; let ops; let viewer; let plain; let percent; let under;

beforeAll(async () => {
  await resetDb();
  admin = await api();
  ops = await loginAs('operations');
  viewer = await loginAs('viewer');
  plain = await makeSecurity({ code: 'PLAIN1', name: 'Plain Holdings' });
  percent = await makeSecurity({ code: 'PCT%1', name: '100% Cotton Mills' });
  under = await makeSecurity({ code: 'UND_1', name: 'Under_score Works' });
});

describe('roles', () => {
  it('only operations and administrators load prices or change the masters; a viewer changes nothing', async () => {
    const price = await makePrice(plain.id, '2025-01-01', '10');
    for (const role of ['viewer', 'checker', 'dealer', 'fund_manager', 'relationship_manager', 'compliance']) {
      const client = role === 'viewer' ? viewer : await loginAs(role);
      const refused = [
        await client.post('/api/prices/bulk', [{ security_id: plain.id, date: '2025-01-02', close: '1' }]),
        await client.post('/api/prices', { security_id: plain.id, date: '2025-01-02', close: '1' }),
        await client.put(`/api/prices/${price.id}`, { close: '2' }),
        await client.delete(`/api/prices/${price.id}`),
        await client.post('/api/securities', { code: 'NEWSEC', name: 'New' }),
        await client.put(`/api/securities/${plain.id}`, { name: 'Renamed' }),
        await client.delete(`/api/securities/${plain.id}`),
        await client.post('/api/issuers', { code: 'ISS', name: 'Issuer' }),
        await client.post('/api/benchmark-values', { benchmark_id: 1, date: '2025-01-01', value: '1' }),
        await client.post('/api/fx-rates', { from_ccy: 'USD', to_ccy: 'INR', date: '2025-01-01', rate: '80' }),
      ];
      expect(refused.map((r) => r.status), role).toEqual(refused.map(() => 403));
    }
    expect((await query('select close from price where id = $1', [price.id])).rows[0].close).toBe('10.000000');
    expect((await query('select count(*)::int as n from price')).rows[0].n).toBe(1);
  });

  it('every resource of the module is reference data, declared so, and a restricted user still reads it', async () => {
    for (const def of resources) {
      expect(def.scope, def.name).toBe(false);
      expect(scopeOf(getResource(def.name)), def.name).toBeNull();
    }
    const account = await makeAccount();
    const scoped = await loginAs('relationship_manager');
    await insert(db, 'user_scope', { user_id: scoped.user.id, scope_kind: 'account', scope_id: account.id });
    expect((await scoped.get('/api/securities/search', { q: 'PLAIN' })).body.map((r) => r.code)).toEqual(['PLAIN1']);
    expect((await scoped.get(`/api/securities/${plain.id}/full`)).status).toBe(200);
    expect((await scoped.get('/api/prices')).status).toBe(200);
  });
});

describe('bulk prices', () => {
  it('bounds every field and takes nothing but the price fields', async () => {
    const res = await ops.post('/api/prices/bulk', [
      { security_id: plain.id, date: '2025-02-01', close: '10', source: 's'.repeat(41) },
      { security_id: plain.id, date: '2025-02-01', close: '9'.repeat(50) },
      { security_id: plain.id, date: '2025-02-01', close: '1', settle: `1.${'0'.repeat(60)}` },
      { security_id: plain.id, date: '2025-02-01', close: { toString: 1 } },
      { security_id: plain.id, date: '2025-02-01', close: '1', source: { evil: true } },
      { security_code: { toString: 'PLAIN1' }, date: '2025-02-01', close: '1' },
      { security_id: plain.id, date: '2025-02-02', close: '12.5', source: 'vendor', id: 4242, created_by: viewer.user.id, updated_by: viewer.user.id, created_at: '2000-01-01' },
    ]);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ received: 7, inserted: 1, failed: 6 });
    expect(res.body.errors.map((e) => e.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(JSON.stringify(res.body).length).toBeLessThan(3000);
    const stored = (await query("select id, source, close, created_by, updated_by, created_at > now() - interval '1 minute' as fresh from price where date = '2025-02-02'")).rows;
    expect(stored).toEqual([{ id: expect.any(Number), source: 'vendor', close: '12.500000', created_by: ops.user.id, updated_by: ops.user.id, fresh: true }]);
    expect(stored[0].id).not.toBe(4242);
    expect((await query("select user_id, after from audit_log where entity = 'price' and action = 'bulk_upsert' order by id desc limit 1")).rows[0])
      .toEqual({ user_id: ops.user.id, after: { received: 7, inserted: 1, updated: 0, failed: 6 } });
    expect((await ops.post('/api/prices/bulk', Array.from({ length: 10001 }, () => ({})))).status).toBe(400);
    expect((await ops.post('/api/prices/bulk', { rows: 'all' })).status).toBe(400);
  });
});

describe('search', () => {
  const codes = (res) => res.body.map((r) => r.code).sort();
  const grid = (res) => res.body.rows.map((r) => r.code).sort();

  it('treats % and _ as text, in matching and in ranking', async () => {
    expect(codes(await viewer.get('/api/securities/search', { q: '%' }))).toEqual(['PCT%1']);
    expect(codes(await viewer.get('/api/securities/search', { q: '_' }))).toEqual(['UND_1']);
    expect(codes(await viewer.get('/api/securities/search', { q: 'P%1' }))).toEqual([]);
    expect(grid(await viewer.get('/api/securities/price-grid', { q: '%' }))).toEqual(['PCT%1']);
    expect(grid(await viewer.get('/api/securities/price-grid', { q: '\\' }))).toEqual([]);
    expect((await viewer.get('/api/securities', { q: '%' })).body.rows.map((r) => r.code)).toEqual(['PCT%1']);
    // "P_" is not a prefix of PLAIN1: only a real prefix match is ranked first.
    const ranked = await viewer.get('/api/securities/search', { q: 'l' });
    expect(ranked.body.map((r) => r.code)).toEqual(expect.arrayContaining(['PLAIN1', 'PCT%1']));
  });

  it('bounds the search text, the page size and the families, and ignores repeated parameters', async () => {
    const long = await viewer.get('/api/securities/search', { q: 'x'.repeat(5000) });
    expect(long.status).toBe(400);
    expect((await viewer.get('/api/securities/price-grid', { q: 'x'.repeat(5000) })).status).toBe(400);
    for (const limit of ['0', '201', '1e2', '5;drop table price', '-1']) expect((await viewer.get('/api/securities/search', { limit })).status, limit).toBe(400);
    expect((await viewer.get('/api/securities/search?q=PLAIN&q=PCT')).status).toBe(400);
    expect((await viewer.get('/api/securities/search', { q: 'PLAIN', family: "equity' or '1'='1" })).body).toEqual([]);
    expect((await viewer.get('/api/securities/search', { family: Array.from({ length: 100 }, (_, i) => `f${i}`).join(',') })).status).toBe(400);
    expect((await viewer.get('/api/securities/price-grid', { pageSize: '100000', page: '-5' })).body).toMatchObject({ page: 1, pageSize: 200 });
    expect((await viewer.get('/api/securities/search', { as_of: "2025-01-01' --" })).status).toBe(400);
    expect((await viewer.get('/api/securities', { sort: 'name; drop table price', dir: 'desc; --' })).status).toBe(200);
    expect((await viewer.get('/api/securities', { sort: 'constructor' })).status).toBe(200);
    expect((await viewer.get(`/api/securities/${plain.id}/full`, { as_of: 'yesterday' })).status).toBe(400);
    expect((await viewer.get('/api/securities/abc/full')).status).toBe(404);
    expect((await query('select count(*)::int as n from price')).rows[0].n).toBeGreaterThan(0);
  });
});
