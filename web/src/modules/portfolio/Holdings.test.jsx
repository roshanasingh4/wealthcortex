import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { Holdings } from './Holdings.jsx';
import { gainPct, holdingsSummary, priceFlag, sortRows, withShare } from './holdingsMath.js';

// As the server sends them: gain % of cost (null for cash lines and unpriced holdings) and the weight in the whole coverage.
const NET = 1588844;
const served = (row) => ({
  ...row,
  gain_pct: row.synthetic || row.priced === false || !(Number(row.cost) > 0) ? null : ((Number(row.unrealized_gain) * 100) / Number(row.cost)).toFixed(4),
  weight_of_total_pct: ((Number(row.market_value) * 100) / NET).toFixed(4),
});
const holding = (over) => served({
  account_id: 1, account_code: 'AC001', account_name: 'Sample Growth Account', security_id: 1, security_code: 'ALPHA', security_name: 'Alpha Industries', isin: 'INE000A01011',
  asset_class: 'Equity', quantity: '300.000000', avg_cost: '240.240000', cost: '72072.0000', price: '260.000000', price_date: '2026-11-28', priced: true,
  market_value: '78000.0000', unrealized_gain: '5928.0000', accrued_income: '0.0000', weight_pct: '7.2976', group: 'EQ', ...over,
});
const group = (g, heldCost) => ({ ...g, gain_pct: heldCost ? ((Number(g.unrealized_gain) * 100) / heldCost).toFixed(4) : null });
const cash = (over) => holding({ security_id: null, security_code: 'CASH', security_name: 'Cash', quantity: null, avg_cost: null, price: null, price_date: null, unrealized_gain: '0.0000', synthetic: true, group: 'CASH', ...over });

const PER_ACCOUNT = {
  as_of: '2026-12-01',
  rows: [
    holding(),
    holding({ security_id: 2, security_code: 'BETA', security_name: 'Beta Finance', quantity: '200.000000', avg_cost: '480', cost: '96000.0000', price: '510.000000', price_date: '2026-10-01', market_value: '102000.0000', unrealized_gain: '6000.0000', weight_pct: '9.5430' }),
    holding({ security_id: 3, security_code: 'BOND30', security_name: 'Sample Bond 8% 2030', quantity: '100.000000', avg_cost: '1010', cost: '101000.0000', price: null, price_date: null, priced: false, market_value: '101000.0000', unrealized_gain: '0.0000', weight_pct: '9.4495', group: 'FI' }),
    cash({ cost: '787844.0000', market_value: '787844.0000', weight_pct: '73.7099' }),
    holding({ account_id: 2, account_code: 'AC002', quantity: '300.000000', avg_cost: '230', cost: '69000.0000', market_value: '78000.0000', unrealized_gain: '9000.0000', weight_pct: '15.0000' }),
    cash({ account_id: 2, account_code: 'AC002', cost: '442000.0000', market_value: '442000.0000', weight_pct: '85.0000' }),
  ],
  groups: [
    group({ key: 'EQ', label: 'Equity', count: 3, cost: '237072.0000', market_value: '258000.0000', unrealized_gain: '20928.0000', weight_pct: '16.2375' }, 237072),
    group({ key: 'FI', label: 'Fixed income', count: 1, cost: '101000.0000', market_value: '101000.0000', unrealized_gain: '0.0000', weight_pct: '6.3565' }, 101000),
    group({ key: 'CASH', label: 'Cash and equivalents', count: 2, cost: '1229844.0000', market_value: '1229844.0000', unrealized_gain: '0.0000', weight_pct: '77.4060' }, 0),
  ],
  totals: { cost: '338072.0000', market_value: '359000.0000', unrealized_gain: '20928.0000', gain_pct: '6.1904', cash: '1229844.0000', net_value: '1588844.0000' },
};

const COMBINED = {
  ...PER_ACCOUNT,
  rows: [
    holding({ account_id: null, account_code: null, accounts: 2, quantity: '600.000000', avg_cost: '235.12', cost: '141072.0000', market_value: '156000.0000', unrealized_gain: '14928.0000', weight_pct: '9.8185' }),
    cash({ account_id: null, account_code: null, cost: '1229844.0000', market_value: '1229844.0000', weight_pct: '77.4060' }),
  ],
  groups: [PER_ACCOUNT.groups[0], PER_ACCOUNT.groups[2]],
};

const SUMMARY = { as_of: '2026-12-01', rows: PER_ACCOUNT.groups, totals: PER_ACCOUNT.totals };

// A family's coverage: the whole firm starts combined by security (see the last test).
function setup({ coverage = { scope_kind: 'family_group', scope_id: 7, scope_label: 'Iyer family' } } = {}) {
  if (coverage) window.localStorage.setItem('wc_coverage', JSON.stringify(coverage));
  const fetchMock = mockFetch({
    'GET /api/valuation/holdings': (url) => (url.includes('consolidate=true') ? COMBINED : url.includes('group_by=none') ? { ...PER_ACCOUNT, groups: [{ key: 'ALL', label: 'All holdings' }], rows: PER_ACCOUNT.rows.map((r) => ({ ...r, group: 'ALL' })) } : PER_ACCOUNT),
    'GET /api/valuation/summary': SUMMARY,
  });
  render(
    <Providers route="/portfolio/holdings">
      <Holdings />
    </Providers>,
  );
  return fetchMock;
}

const cells = (row) => within(row).getAllByRole('cell').map((c) => c.textContent);
const urls = (fetchMock) => fetchMock.mock.calls.map(([url]) => String(url)).filter((u) => u.includes('/valuation/holdings'));

describe('Holdings', () => {
  afterEach(() => window.localStorage.removeItem('wc_coverage'));

  it('starts combined by security for the whole firm, and a line per account can still be asked for', async () => {
    const user = userEvent.setup();
    const fetchMock = setup({ coverage: null });
    await screen.findByRole('row', { name: /2 accounts/ });
    expect(urls(fetchMock)[0]).toContain('consolidate=true');
    await user.click(screen.getByRole('button', { name: 'View' }));
    await user.click(screen.getByRole('switch', { name: 'Combine accounts' }));
    await waitFor(() => expect(urls(fetchMock).at(-1)).not.toContain('consolidate'));
  });

  it('shows the summary strip, with invested cost and gain % worked out from the security rows', async () => {
    setup();
    // Headline cards show whole rupees and keep the exact figure in the title.
    const card = (label) => screen.getByText(label, { selector: 'dt' }).parentElement;
    await screen.findByRole('table', { name: 'Holdings' });
    expect(within(card('Net value')).getByText('15,88,844')).toHaveAttribute('title', '15,88,844.00');
    // 72,072 + 96,000 + 1,01,000 + 69,000: cash lines are left out.
    expect(within(card('Invested cost')).getByText('3,38,072')).toHaveAttribute('title', '3,38,072.00');
    expect(within(card('Unrealized gain')).getByText('+20,928')).toHaveAttribute('title', '+20,928.00');
    // 20,928 / 3,38,072
    expect(within(card('Unrealized gain')).getByText('6.19%')).toHaveTextContent('Up 6.19%');
    expect(within(card('Unrealized gain')).getByText('on cost')).toBeInTheDocument();
    expect(screen.getByText('As of 1 Dec 2026')).toBeInTheDocument();
    const count = screen.getByText('Holdings', { selector: 'dt' }).parentElement;
    expect(within(count).getByText('4')).toBeInTheDocument();
  });

  it('groups rows under subtotals with weights, and flags stale and missing prices', async () => {
    setup();
    const table = await screen.findByRole('table', { name: 'Holdings' });
    expect(within(table).getByRole('columnheader', { name: 'Equity' })).toBeInTheDocument();
    expect(cells(within(table).getByRole('row', { name: /^Subtotal: Equity/ }))).toEqual(['Subtotal: Equity', '', '', '2,37,072.00', '', '2,58,000.00', '20,928.00', '8.83%', '', '16.24%']);
    expect(cells(within(table).getByRole('row', { name: /^Subtotal: Fixed income/ }))).toEqual(['Subtotal: Fixed income', '', '', '1,01,000.00', '', '1,01,000.00', '0.00', '0.00%', '', '6.36%']);
    expect(cells(within(table).getByRole('row', { name: /^Total/ }))).toEqual(['Total', '', '', '15,67,916.00', '', '15,88,844.00', '20,928.00', '', '', '']);

    const alpha = within(table).getAllByRole('row', { name: /Alpha Industries/ })[0];
    expect(cells(alpha)).toEqual(['Alpha Industries ALPHA · AC001', '300', '240.24', '72,072.00', '260.00 28 Nov 2026', '78,000.00', '+5,928.00', '+8.23%', '7.30%', '4.91%']);
    expect(within(table).getByRole('row', { name: /Beta Finance/ })).toHaveTextContent('Stale510.00 1 Oct 2026');
    expect(within(table).getByRole('row', { name: /Sample Bond/ })).toHaveTextContent('No price, at cost');
    expect(within(table).getByRole('columnheader', { name: 'Weight of total %' })).toBeInTheDocument();
    expect(screen.getByText(/Weight in account is of that account's net value/)).toBeInTheDocument();
  });

  it('draws the allocation as a legend table, not a pie', async () => {
    setup();
    const figure = await screen.findByRole('figure', { name: 'Allocation by asset class' });
    expect(within(figure).getByRole('row', { name: /Cash and equivalents/ })).toHaveTextContent('12,29,844.0077.41%');
    expect(within(figure).getByRole('row', { name: /Equity/ })).toHaveTextContent('16.24%');
  });

  it('asks the server to regroup and to combine the same security across accounts', async () => {
    const user = userEvent.setup();
    const fetchMock = setup();
    await screen.findByRole('table', { name: 'Holdings' });
    expect(urls(fetchMock)[0]).toContain('group_by=asset_class');
    expect(urls(fetchMock)[0]).not.toContain('consolidate');

    // Grouping and combining live in the View popover of the filter bar.
    await user.click(screen.getByRole('button', { name: 'View' }));
    await user.click(screen.getByRole('switch', { name: 'Combine accounts' }));
    const row = await screen.findByRole('row', { name: /2 accounts/ });
    expect(cells(row)).toEqual(['Alpha Industries ALPHA · 2 accounts', '600', '235.12', '1,41,072.00', '260.00 28 Nov 2026', '1,56,000.00', '+14,928.00', '+10.58%', '9.82%']);
    expect(urls(fetchMock).at(-1)).toContain('consolidate=true');
    expect(screen.queryByText(/Each line's weight is of its own account/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('switch', { name: 'Combine accounts' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Group holdings by' }), 'No grouping');
    await waitFor(() => expect(urls(fetchMock).at(-1)).toContain('group_by=none'));
    await waitFor(() => expect(screen.queryByRole('row', { name: /^Subtotal/ })).not.toBeInTheDocument());
    expect(screen.getAllByRole('row', { name: /Alpha Industries/ })).toHaveLength(2);
  });

  it('opens a position with its lots, recent transactions and entry shortcuts', async () => {
    const user = userEvent.setup();
    mockFetch({
      'GET /api/valuation/holdings': PER_ACCOUNT,
      'GET /api/valuation/summary': SUMMARY,
      // The server filters by security_id, as the real route does.
      'GET /api/accounting/open-lots': (url) => {
        const wanted = Number(new URL(url, 'http://test').searchParams.get('security_id'));
        const rows = [
          { lot_id: 2, security_id: 1, account_code: 'AC001', acquired_date: '2026-06-10', quantity: '300.000000', cost: '72072.0000', holding_days: 174, term: 'short', unrealized_gain: '5928.0000' },
          { lot_id: 5, security_id: 2, account_code: 'AC001', acquired_date: '2026-05-02', quantity: '200.000000', cost: '96000.0000', holding_days: 213, term: 'short', unrealized_gain: '6000.0000' },
        ];
        return { as_of: '2026-12-01', rows: rows.filter((lot) => lot.security_id === wanted), totals: {} };
      },
      'GET /api/transactions': { rows: [{ id: 4, trade_date: '2026-06-10', type_name: 'Buy', quantity: '500.000000', price: '240.000000', net_amount: '-120120.0000' }], total: 1, page: 1, pageSize: 10 },
    });
    render(
      <Providers route="/portfolio/holdings">
        <Holdings />
      </Providers>,
    );
    const table = await screen.findByRole('table', { name: 'Holdings' });
    await user.click(within(table).getAllByRole('row', { name: /Alpha Industries/ })[0]);
    const dialog = await screen.findByRole('dialog');
    const lots = within(dialog).getByRole('table', { name: 'Open lots' });
    expect(await within(lots).findByText('Short term')).toBeInTheDocument();
    expect(within(lots).getByText('174')).toBeInTheDocument();
    // The lot of the other security is left out.
    expect(within(lots).queryByText('213')).not.toBeInTheDocument();
    expect(await within(dialog).findByText('-1,20,120.00')).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Buy more' })).toHaveAttribute('href', '/transactions/new?account_id=1&security_id=1&type=BUY');
    expect(within(dialog).getByRole('link', { name: 'Sell' })).toHaveAttribute('href', '/transactions/new?account_id=1&security_id=1&type=SELL');
  });
});

describe('holdings arithmetic', () => {
  it('shows the server totals (cost and gain of holdings only) and counts holdings without cash lines', () => {
    const s = holdingsSummary(PER_ACCOUNT);
    expect(s).toMatchObject({ invested_cost: '338072.0000', unrealized_gain: '20928.0000', unrealized_gain_pct: '6.1904', cash: '1229844.0000', holdings: 4, accounts: 2 });
  });

  it('gives gain % only where there is a cost', () => {
    expect(gainPct('5928', '72072')).toBe('8.23');
    expect(gainPct('-500', '10000')).toBe('-5.00');
    expect(gainPct('10', '0')).toBeNull();
  });

  it('flags prices by age against the as-of date', () => {
    expect(priceFlag({ priced: true, price_date: '2026-11-28' }, '2026-12-01')).toBeNull();
    expect(priceFlag({ priced: true, price_date: '2026-11-25' }, '2026-12-01')).toBe('stale');
    expect(priceFlag({ priced: false, price_date: null }, '2026-12-01')).toBe('missing');
    expect(priceFlag({ synthetic: true, price_date: null }, '2026-12-01')).toBeNull();
  });

  it('works out each account share and sorts decimals as numbers', () => {
    const rows = withShare([{ account_code: 'A', net_value: '1066444.0000' }, { account_code: 'B', net_value: '520000.0000' }], '1586444.0000');
    expect(rows.map((r) => r.share_pct)).toEqual(['67.22', '32.78']);
    expect(sortRows([{ v: '9' }, { v: '100' }, { v: '-5' }], 'v', 'desc', true).map((r) => r.v)).toEqual(['100', '9', '-5']);
    expect(withShare([{ net_value: '5' }], '0')[0].share_pct).toBeNull();
  });
});
