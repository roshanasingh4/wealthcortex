import { describe, expect, it } from 'vitest';
import { auditRoute, entityLabel } from './auditRoutes.js';

const resources = [{ name: 'owners' }, { name: 'family-groups' }, { name: 'account-custody' }, { name: 'brokers' }, { name: 'counterparties' }, { name: 'staff' }];

describe('auditRoute', () => {
  it('links records that have a page of their own', () => {
    expect(auditRoute({ entity: 'txn', entity_id: 41, action: 'update' })).toBe('/transactions/41');
    expect(auditRoute({ entity: 'account', entity_id: 7, action: 'create' })).toBe('/clients/accounts/7');
    expect(auditRoute({ entity: 'fee_run', entity_id: 3, action: 'approve' })).toBe('/fees/runs/3');
    expect(auditRoute({ entity: 'import_batch', entity_id: 12, action: 'post' })).toBe('/imports/batches/12');
    expect(auditRoute({ entity: 'recon_run', entity_id: 2, action: 'create' })).toBe('/reconciliation/2');
    expect(auditRoute({ entity: 'app_user', entity_id: 5, action: 'change_password' })).toBe('/admin/users/5');
  });

  it('links a row on a list page to that page', () => {
    expect(auditRoute({ entity: 'trade_order', entity_id: 9, action: 'update' })).toBe('/orders');
    expect(auditRoute({ entity: 'report_schedule', entity_id: 1, action: 'delete' })).toBe('/reports/schedules');
    expect(auditRoute({ entity: 'firm', entity_id: 1, action: 'update' })).toBe('/admin/parameters');
  });

  it('falls back to the generic page of a resource the server lists', () => {
    expect(auditRoute({ entity: 'owner', entity_id: 3, action: 'update' }, resources)).toBe('/r/owners/3');
    expect(auditRoute({ entity: 'family_group', entity_id: 4, action: 'approve' }, resources)).toBe('/r/family-groups/4');
    expect(auditRoute({ entity: 'account_custody', entity_id: 8, action: 'update' }, resources)).toBe('/r/account-custody/8');
    expect(auditRoute({ entity: 'counterparty', entity_id: 2, action: 'create' }, resources)).toBe('/r/counterparties/2');
    expect(auditRoute({ entity: 'staff', entity_id: 2, action: 'create' }, resources)).toBe('/r/staff/2');
  });

  it('has no link for a deleted record, a record without an id, or a table with no page', () => {
    expect(auditRoute({ entity: 'txn', entity_id: 41, action: 'delete' })).toBeNull();
    expect(auditRoute({ entity: 'owner', entity_id: 3, action: 'delete' }, resources)).toBeNull();
    expect(auditRoute({ entity: 'txn', entity_id: null, action: 'update' })).toBeNull();
    expect(auditRoute({ entity: 'deal', entity_id: 9, action: 'create' }, resources)).toBeNull();
    expect(auditRoute({ entity: 'owner', entity_id: 3, action: 'update' })).toBeNull();
    expect(auditRoute(null)).toBeNull();
  });

  it('names record types in plain words', () => {
    expect(entityLabel('txn')).toBe('Transaction');
    expect(entityLabel('app_user')).toBe('User');
    expect(entityLabel('fee_run')).toBe('Fee run');
    expect(entityLabel('broker')).toBe('Broker');
  });
});
