import { describe, expect, it } from 'vitest';
import { ACTIONS } from '../lib/permissions.js';
import { getModuleNav, getModuleRoutes, NAV_GROUPS } from './modules.js';
import { activePath, buildNav } from './nav.js';
import { hasNavIcon } from './navIcons.js';

const flat = (groups) => groups.map((g) => [g.group, g.links.map((l) => l.label)]);

describe('buildNav', () => {
  it('orders links by `order`, then module links as declared, then resources alphabetically', () => {
    const groups = buildNav(
      [
        { group: 'Transactions', label: 'Transactions', path: '/transactions', order: 2 },
        { group: 'Transactions', label: 'Unordered second', path: '/transactions/b' },
        { group: 'Transactions', label: 'New transaction', path: '/transactions/new', order: 1 },
        { group: 'Transactions', label: 'Unordered first', path: '/transactions/a' },
        { group: 'Overview', label: 'Tasks', path: '/tasks', order: 4 },
        { group: 'Overview', label: 'Home', path: '/', order: 1 },
      ],
      [
        { name: 'txn-tags', labelPlural: 'Transaction tags', group: 'Transactions' },
        { name: 'brokers', labelPlural: 'Brokers', group: 'Reference' },
        { name: 'banks', labelPlural: 'Banks', group: 'Reference' },
      ],
    );
    expect(flat(groups)).toEqual([
      ['Overview', ['Home', 'Tasks']],
      ['Transactions', ['New transaction', 'Transactions', 'Unordered second', 'Unordered first', 'Transaction tags']],
      ['Reference', ['Banks', 'Brokers']],
    ]);
  });

  it('leaves out resources the server marks hidden, and never lists a path twice', () => {
    const groups = buildNav(
      [{ group: 'Securities', label: 'Securities', path: '/securities', order: 1 }, { group: 'Securities', label: 'Again', path: '/securities' }],
      [{ name: 'securities', labelPlural: 'Securities', group: 'Securities', hidden: true }, { name: 'prices', labelPlural: 'Price history', group: 'Securities' }],
    );
    expect(groups).toEqual([{ group: 'Securities', links: [{ label: 'Securities', path: '/securities' }, { label: 'Price history', path: '/r/prices' }] }]);
  });
});

describe('activePath', () => {
  const groups = buildNav(
    [
      { group: 'Overview', label: 'Home', path: '/' },
      { group: 'Transactions', label: 'Transactions', path: '/transactions' },
      { group: 'Transactions', label: 'New transaction', path: '/transactions/new' },
      { group: 'Operations', label: 'Fee runs', path: '/fees/runs' },
    ],
    [{ name: 'brokers', labelPlural: 'Brokers', group: 'Reference' }],
  );

  it('picks only the longest matching link', () => {
    expect(activePath(groups, '/transactions/new')).toBe('/transactions/new');
    expect(activePath(groups, '/transactions')).toBe('/transactions');
    expect(activePath(groups, '/transactions/41')).toBe('/transactions');
    expect(activePath(groups, '/transactions/41/amend')).toBe('/transactions');
    expect(activePath(groups, '/fees/runs/7')).toBe('/fees/runs');
    expect(activePath(groups, '/r/brokers/12')).toBe('/r/brokers');
  });

  it('matches whole path segments, and Home only on the home page', () => {
    expect(activePath(groups, '/')).toBe('/');
    expect(activePath(groups, '/transactions-archive')).toBeNull();
    expect(activePath(groups, '/fees')).toBeNull();
    expect(activePath(groups, '/nowhere')).toBeNull();
  });
});

describe('the navigation the modules declare', () => {
  const nav = getModuleNav();

  it('uses only the documented groups, sentence case labels, and no path or label twice', () => {
    expect(nav.length).toBeGreaterThan(40);
    for (const item of nav) {
      expect(NAV_GROUPS).toContain(item.group);
      expect(item.label).toMatch(/^[A-Z][a-z]/); // starts with a capital, then lower case
      expect(item.label.split(' ').slice(1).every((word) => word === word.toLowerCase())).toBe(true); // no Title Case
      expect(item.path.startsWith('/r/')).toBe(false);
    }
    expect(new Set(nav.map((n) => n.path)).size).toBe(nav.length);
    expect(new Set(nav.map((n) => n.label)).size).toBe(nav.length);
  });

  it('gives every link an icon of its own and names only permissions that exist', () => {
    // A page added without an icon gets its group's; add its path to PATH_ICONS in navIcons.js.
    expect(nav.filter((item) => !hasNavIcon(item.path)).map((item) => item.path)).toEqual([]);
    const named = [...nav, ...getModuleRoutes()].map((item) => item.permission).filter((permission) => typeof permission === 'string');
    expect([...new Set(named)].filter((permission) => !ACTIONS[permission])).toEqual([]);
    expect(ACTIONS['parallelRun.read']).toEqual({ roles: ['operations', 'checker', 'compliance'], firmWide: true });
  });

  it('puts the everyday pages first in their groups', () => {
    const groups = Object.fromEntries(buildNav(nav, []).map((g) => [g.group, g.links.map((l) => l.label)]));
    expect(groups.Overview[0]).toBe('Home');
    expect(groups.Transactions).toEqual(['New transaction', 'Transactions', 'Quick batch entry', 'Transfer between accounts', 'Unsettled trades']);
    expect(groups.Clients[0]).toBe('Client directory');
    expect(groups.Securities.slice(0, 2)).toEqual(['Securities', 'Price entry']);
    expect(groups.Portfolio[0]).toBe('Holdings');
    expect(groups.Operations[0]).toBe('Daily processing');
    expect(groups.Reports[0]).toBe('Report catalogue');
  });
});

describe('links that need a permission', () => {
  const moduleNav = [
    { group: 'Reports', label: 'Report catalogue', path: '/reports' },
    { group: 'Reports', label: 'Report schedules', path: '/reports/schedules', permission: 'reports.schedules' },
    { group: 'Administration', label: 'Audit log', path: '/admin/audit-log', permission: 'admin.auditLog' },
    { group: 'Administration', label: 'Security events', path: '/admin/security-events', permission: 'admin.securityEvents' },
    { group: 'Administration', label: 'Jobs', path: '/admin/jobs', permission: 'admin.jobs' },
  ];
  const labels = (user) => buildNav(moduleNav, [], user).flatMap((g) => g.links.map((l) => l.label));

  it('are left out for roles the server would refuse, and kept for the rest', () => {
    expect(labels({ roles: ['viewer'] })).toEqual(['Report catalogue', 'Jobs']);
    expect(labels({ roles: ['relationship_manager'] })).toEqual(['Report catalogue', 'Jobs']);
    expect(labels({ roles: ['compliance'] })).toEqual(['Report catalogue', 'Audit log', 'Security events', 'Jobs']);
    expect(labels({ roles: ['operations'] })).toEqual(['Report catalogue', 'Report schedules', 'Jobs']);
    expect(labels({ roles: ['admin'] })).toHaveLength(5);
    // Without a user (the tests above, the style guide) nothing is filtered.
    expect(labels(undefined)).toHaveLength(5);
  });

  it('every permission named by a module link or route exists', async () => {
    const { ACTIONS } = await import('../lib/permissions.js');
    const { getModuleRoutes } = await import('./modules.js');
    const named = [...getModuleNav(), ...getModuleRoutes()].map((item) => item.permission).filter(Boolean);
    expect(named.length).toBeGreaterThan(5);
    for (const permission of named) expect(ACTIONS, permission).toHaveProperty(permission);
    // The new screen is registered, with its guard.
    expect(getModuleRoutes().find((route) => route.path === '/admin/security-events')).toMatchObject({ permission: 'admin.securityEvents' });
  });
});
