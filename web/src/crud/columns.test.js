import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_KEY, columnItems, fieldPriority, fieldWidth, fitColumns, moveKey, readColumnPrefs, resolveColumns, writeColumnPrefs } from './columns.js';

const resource = {
  name: 'accounts', labelField: 'name', approval: true,
  fields: [
    { name: 'owner_id', label: 'Owner', type: 'ref', resource: 'owners', required: true },
    { name: 'code', label: 'Code', type: 'text', required: true },
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'status', label: 'Status', type: 'select' },
    { name: 'inception_date', label: 'Inception', type: 'date' },
    { name: 'base_currency', label: 'Currency', type: 'text' },
    { name: 'tax_id', label: 'Tax id', type: 'text', sensitive: true },
    { name: 'discretionary', label: 'Discretionary', type: 'boolean' },
    { name: 'target_return', label: 'Target return', type: 'decimal' },
  ],
};
const items = columnItems(resource, resource.fields);
const keysOf = (set) => items.map((item) => item.key).filter((key) => set.has(key));

afterEach(() => vi.restoreAllMocks());

describe('column priorities', () => {
  it('ranks the label field, then codes, then status, then the rest by kind, masked values last', () => {
    const rank = (name) => fieldPriority(resource.fields.find((f) => f.name === name), resource);
    expect(rank('name')).toBe(10);
    expect(rank('code')).toBe(20);
    expect(rank('status')).toBe(30);
    expect(rank('owner_id')).toBe(40); // required
    expect(rank('inception_date')).toBe(55);
    expect(rank('target_return')).toBe(57);
    expect(rank('base_currency')).toBe(70);
    expect(rank('discretionary')).toBe(80);
    expect(rank('tax_id')).toBe(90);
  });

  it('lets the resource metadata say where a field stands', () => {
    expect(fieldPriority({ name: 'discretionary', type: 'boolean', priority: 5 }, resource)).toBe(5);
    expect(fieldPriority({ name: 'name', type: 'text', priority: 99 }, resource)).toBe(99);
    // Not a number: ignored.
    expect(fieldPriority({ name: 'discretionary', type: 'boolean', priority: 'high' }, resource)).toBe(80);
  });

  it('orders a list with the name and codes first and the approval status last', () => {
    expect(items.map((item) => item.key)).toEqual(['code', 'name', 'owner_id', 'status', 'inception_date', 'base_currency', 'tax_id', 'discretionary', 'target_return', APPROVAL_KEY]);
    expect(columnItems({ ...resource, approval: false }, resource.fields).some((item) => item.key === APPROVAL_KEY)).toBe(false);
    expect(columnItems(null, [])).toEqual([]);
  });
});

describe('fitting columns to the page', () => {
  it('keeps the highest priorities that fit and drops the rest', () => {
    // 56 (row menu) + name 220 + code 120 + status 140 + approval 130 + owner 180 = 846
    expect(keysOf(fitColumns(items, 846))).toEqual(['code', 'name', 'owner_id', 'status', APPROVAL_KEY]);
    expect(keysOf(fitColumns(items, 845))).toEqual(['code', 'name', 'status', APPROVAL_KEY]);
  });

  it('shows everything on a page wide enough, and never fewer than three columns', () => {
    expect(fitColumns(items, 4000).size).toBe(items.length);
    expect(keysOf(fitColumns(items, 200))).toEqual(['code', 'name', 'status']);
    expect(fitColumns(items.slice(0, 2), 100).size).toBe(2);
    // An unknown width does not hide anything.
    expect(fitColumns(items, 0).size).toBe(items.length);
  });

  it('allows for a heading longer than the values under it', () => {
    expect(fieldWidth({ name: 'joint', label: 'Joint', type: 'boolean' }, resource)).toBe(84);
    // 36 letters at 7px and 44 for padding and the sort arrow.
    expect(fieldWidth({ name: 'joint', label: 'Pay accrued interest with redemption', type: 'boolean' }, resource)).toBe(36 * 7 + 44);
    expect(fieldWidth({ name: 'name', label: 'Name', type: 'text' }, resource)).toBe(220);
    expect(fieldWidth({ name: 'code', label: 'Code', type: 'text' }, resource)).toBe(120);
    expect(fieldWidth({ name: 'tax_id', label: 'Tax id', type: 'text', sensitive: true }, resource)).toBe(170);
  });
});

describe('the columns to draw', () => {
  it('is the fitted default until the user chooses', () => {
    const layout = resolveColumns(items, null, 846);
    expect(layout.custom).toBe(false);
    expect(layout.overflowing).toBe(false);
    expect(layout.order).toEqual(items.map((item) => item.key));
    expect(keysOf(layout.visible)).toEqual(['code', 'name', 'owner_id', 'status', APPROVAL_KEY]);
  });

  it('is exactly the user\'s choice once there is one, however wide', () => {
    const prefs = { order: ['name', 'code', 'tax_id', 'status'], visible: ['name', 'tax_id', 'target_return', 'inception_date', 'owner_id', 'discretionary'] };
    const layout = resolveColumns(items, prefs, 600);
    expect(layout.custom).toBe(true);
    expect(layout.overflowing).toBe(true);
    // Saved order first; fields the saved order does not know follow in the default order.
    expect(layout.order).toEqual(['name', 'code', 'tax_id', 'status', 'owner_id', 'inception_date', 'base_currency', 'discretionary', 'target_return', APPROVAL_KEY]);
    expect([...layout.visible].sort()).toEqual([...prefs.visible].sort());
    expect(resolveColumns(items, { order: ['name'], visible: ['name', 'code'] }, 2000).overflowing).toBe(false);
  });

  it('drops fields that no longer exist and falls back to the default when none is left', () => {
    const layout = resolveColumns(items, { order: ['gone', 'name'], visible: ['gone', 'name'] }, 2000);
    expect(layout.order[0]).toBe('name');
    expect(layout.order).not.toContain('gone');
    expect([...layout.visible]).toEqual(['name']);
    expect(resolveColumns(items, { order: ['gone'], visible: ['gone'] }, 2000).custom).toBe(false);
  });

  it('moves a key one place and stops at the ends', () => {
    expect(moveKey(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c']);
    expect(moveKey(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b']);
    const order = ['a', 'b', 'c'];
    expect(moveKey(order, 'a', -1)).toBe(order);
    expect(moveKey(order, 'c', 1)).toBe(order);
    expect(moveKey(order, 'x', 1)).toBe(order);
  });
});

describe('remembering the choice', () => {
  it('keeps one choice per resource and per user', () => {
    writeColumnPrefs('accounts', 7, { order: ['name', 'code'], visible: ['name'] });
    expect(readColumnPrefs('accounts', 7)).toEqual({ order: ['name', 'code'], visible: ['name'] });
    expect(readColumnPrefs('accounts', 8)).toBeNull();
    expect(readColumnPrefs('owners', 7)).toBeNull();
    writeColumnPrefs('accounts', 7, null);
    expect(readColumnPrefs('accounts', 7)).toBeNull();
  });

  it('ignores stored data it does not understand', () => {
    window.localStorage.setItem('wc_columns:7:accounts', '{not json');
    expect(readColumnPrefs('accounts', 7)).toBeNull();
    window.localStorage.setItem('wc_columns:7:accounts', JSON.stringify({ visible: 'name' }));
    expect(readColumnPrefs('accounts', 7)).toBeNull();
    window.localStorage.setItem('wc_columns:7:accounts', JSON.stringify({ order: ['name', 4], visible: ['name', null] }));
    expect(readColumnPrefs('accounts', 7)).toEqual({ order: ['name'], visible: ['name'] });
  });

  it('does not throw when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => writeColumnPrefs('accounts', 7, { order: ['name'], visible: ['name'] })).not.toThrow();
    expect(readColumnPrefs('accounts', 7)).toBeNull();
  });
});
