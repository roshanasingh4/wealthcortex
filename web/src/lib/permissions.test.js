import { afterEach, describe, expect, it, vi } from 'vitest';
import { FIRM_WIDE_MESSAGE, isRestricted, learntRestricted, noteForbidden, resetAccess } from './access.js';
import { api, setToken, setUnauthorizedHandler } from './api.js';
import { ACTIONS, can, rolesReason } from './permissions.js';
import { jsonResponse } from '../test/helpers.jsx';

const user = (...roles) => ({ id: 1, login: 'x', roles });

afterEach(() => {
  resetAccess();
  vi.unstubAllGlobals();
});

describe('can', () => {
  it('follows the roles on the server routes', () => {
    expect(can(user('admin'), 'alerts.evaluate').allowed).toBe(true);
    expect(can(user('operations'), 'alerts.evaluate').allowed).toBe(true);
    expect(can(user('compliance'), 'alerts.evaluate')).toEqual({ allowed: false, why: 'role', reason: 'Only operations and administrators can do this.' });
    for (const role of ['viewer', 'dealer']) expect(can(user(role), 'fees.calculate').allowed).toBe(false);
    for (const role of ['operations', 'checker', 'fund_manager', 'relationship_manager', 'compliance']) expect(can(user(role), 'fees.calculate').allowed).toBe(true);
    expect(can(user('relationship_manager'), 'reports.schedules').allowed).toBe(false);
    expect(can(user('viewer'), 'reports.runs.delete').allowed).toBe(false);
    expect(can(user('viewer'), 'reports.packs.run').allowed).toBe(false);
    expect(can(user('dealer'), 'reports.runs.delete').allowed).toBe(true);
    for (const action of ['processing.run', 'valuation.rebuild', 'performance.batch']) {
      expect(can(user('fund_manager'), action).allowed).toBe(false);
      expect(can(user('operations'), action).allowed).toBe(true);
    }
    expect(can(user('viewer'), 'admin.jobs').allowed).toBe(true);
    expect(can(user('operations'), 'admin.users').allowed).toBe(false);
    expect(can(user('viewer'), 'no.such.action').allowed).toBe(true);
  });

  it('refuses firm-wide work to a user limited to some clients, whatever their role', () => {
    for (const action of ['imports.read', 'recon.read', 'regulatory.filings.read', 'admin.auditLog', 'admin.jobs', 'admin.securityEvents', 'processing.run']) {
      expect(ACTIONS[action].firmWide).toBe(true);
      const out = can(user('operations', 'compliance'), action, { restricted: true });
      expect(out.allowed).toBe(false);
      expect(out.why).toBe('coverage');
      expect(out.reason).toBe('This covers every client, and your access is limited to some of them.');
    }
    expect(can(user('operations'), 'fees.calculate', { restricted: true }).allowed).toBe(true);
  });

  it('words the reason from the roles', () => {
    expect(rolesReason([])).toBe('Only administrators can do this.');
    expect(rolesReason(['compliance', 'operations'])).toBe('Only compliance, operations and administrators can do this.');
  });
});

describe('restricted users', () => {
  it('reads a flag from the user when the API sends one', () => {
    expect(isRestricted({ restricted: true })).toBe(true);
    expect(isRestricted({ scopes: [{ scope_kind: 'family_group', scope_id: 1 }] })).toBe(true);
    expect(isRestricted({ scopes: [{ scope_kind: 'firm', scope_id: null }] })).toBe(false);
    expect(isRestricted({ roles: ['viewer'] })).toBe(false);
  });

  it('learns it from the firm-wide refusal, and forgets it when the session ends', async () => {
    const restore = setUnauthorizedHandler(() => {});
    setToken('t');
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: { code: 'forbidden', message: 'You do not have permission to do this' } }, 403)));
    await api.get('/admin/audit-log').catch(() => {});
    expect(learntRestricted()).toBe(false);
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: { code: 'forbidden', message: FIRM_WIDE_MESSAGE } }, 403)));
    await api.get('/imports/batches').catch(() => {});
    expect(learntRestricted()).toBe(true);
    expect(isRestricted({ roles: ['relationship_manager'] })).toBe(true);
    // Kept for this tab's session, so a reload does not need another refusal...
    expect(window.sessionStorage.getItem('wc_restricted')).toBe('1');
    vi.resetModules();
    expect((await import('./access.js')).learntRestricted()).toBe(true);
    // ...and gone with the session.
    setToken(null);
    expect(learntRestricted()).toBe(false);
    expect(window.sessionStorage.getItem('wc_restricted')).toBeNull();
    noteForbidden(undefined);
    expect(learntRestricted()).toBe(false);
    restore();
  });
});
