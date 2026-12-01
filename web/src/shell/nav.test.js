import { describe, expect, it } from 'vitest';
import { getModuleNav, NAV_GROUPS } from './modules.js';
import { activePath, buildNav } from './nav.js';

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

  it('puts the everyday pages first in their groups', () => {
    const groups = Object.fromEntries(buildNav(nav, []).map((g) => [g.group, g.links.map((l) => l.label)]));
    expect(groups.Overview[0]).toBe('Home');
    expect(groups.Transactions).toEqual(['New transaction', 'Transactions', 'Quick batch entry']);
    expect(groups.Clients[0]).toBe('Client directory');
    expect(groups.Securities.slice(0, 2)).toEqual(['Securities', 'Price entry']);
    expect(groups.Portfolio[0]).toBe('Holdings');
    expect(groups.Operations[0]).toBe('Daily processing');
    expect(groups.Reports[0]).toBe('Report catalogue');
  });
});
