import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { AccountPerformance } from './AccountPerformance.jsx';
import { Composites } from './Composites.jsx';
import { Performance } from './Performance.jsx';

const METHODS = [
  { value: 'simple', label: 'Simple return' }, { value: 'dietz', label: 'Dietz' }, { value: 'modified_dietz', label: 'Modified Dietz' },
  { value: 'twr_daily', label: 'Time-weighted, daily valuation' }, { value: 'xirr', label: 'Money-weighted (XIRR)' },
];
const period = (key, label, o = {}) => ({
  key, label, from: '2025-08-30', to: '2025-09-30', days: 31, available: true, annualized: false, return_pct: '1.2917', benchmark_return_pct: '0.5000',
  excess_return_pct: '0.7917', flagged_days: 0, ...o,
});
const summary = (o = {}) => ({
  as_of: '2025-09-30', method: 'twr_daily', default_method: 'twr_daily', before_expenses: false, annualize_after_days: 365, inception_date: '2024-04-01',
  accounts: 1, methods: METHODS, benchmark: { id: 3, code: 'IDX', name: 'Sample Index', mixed: false },
  periods: [
    period('1m', '1 month'),
    period('1y', '1 year', { from: '2024-09-30', return_pct: '5.2381', benchmark_return_pct: '10.0000', excess_return_pct: '-4.7619' }),
    period('3y', '3 years', { from: '2022-09-30', available: false, return_pct: null, benchmark_return_pct: null, excess_return_pct: null }),
    period('si', 'Since inception', { from: '2024-03-31', annualized: true, return_pct: '13.8811', benchmark_return_pct: '13.5376', excess_return_pct: '0.3435' }),
  ],
  notes: ['Returns for periods longer than 365 days are annualized.'],
  chart: { from: '2024-09-30', to: '2025-09-30', rows: [{ date: '2024-09-30', portfolio_index: '100.0000', benchmark_index: '100.0000' }, { date: '2025-09-30', portfolio_index: '105.2381', benchmark_index: '110.0000' }] },
  ...o,
});
const segments = {
  from: '2024-09-30', to: '2025-09-30',
  rows: [{ key: 'EQ', label: 'Equity', code: 'EQ', begin_value: '121000.0000', end_value: '133100.0000', net_flow: '0.0000', gain: '12100.0000', return_pct: '10.0000', avg_weight_pct: '52.3810', contribution_pct: '5.2381' }],
  totals: { begin_value: '231000.0000', end_value: '243100.0000', net_flow: '0.0000', gain: '12100.0000', return_pct: '5.2381', contribution_pct: '5.2381' },
};

const show = (user) => render(<Providers route="/performance" user={user}><Performance /></Providers>);
const urlsFor = (fetchMock, path) => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.split('?')[0] === path);

afterEach(() => vi.unstubAllGlobals());

describe('Performance', () => {
  it('shows the period table with benchmark and excess', async () => {
    mockFetch({ 'GET /api/performance/summary': summary(), 'GET /api/performance/by-asset-class': segments });
    show();

    const table = (await screen.findByText('Since inception')).closest('table');
    expect(within(table).getByText('Benchmark (Sample Index)')).toBeInTheDocument();
    const year = within(table).getByText('1 year').closest('tr');
    expect(within(year).getByText('5.24%')).toHaveClass('num-pos');
    expect(within(year).getByText('10.00%')).toBeInTheDocument();
    // Excess is a chip: the arrow and the hidden word carry the sign.
    expect(within(year).getByText('4.76%')).toHaveTextContent('Down 4.76%');
    expect(within(year).getByText('30 Sep 2024')).toBeInTheDocument();
    expect(within(year).getByText('Period return')).toBeInTheDocument();
    const inception = within(table).getByText('Since inception').closest('tr');
    expect(within(inception).getByText('13.88%')).toBeInTheDocument();
    expect(within(inception).getByText('Annualized')).toBeInTheDocument();
    expect(within(within(table).getByText('3 years').closest('tr')).getByText('Not available')).toBeInTheDocument();

    expect(screen.getByText('Returns for periods longer than 365 days are annualized.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Performance' })).toBeInTheDocument();
    expect(screen.getByText(/as of 30 Sep 2025/)).toBeInTheDocument();
    expect(screen.getByLabelText('Return method')).toHaveValue('twr_daily');

    // The first tab loads for the chart period.
    expect(await screen.findByText('Equity')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'By asset class' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['By asset class', 'By security', 'Contribution', 'Attribution', 'Risk', 'Daily audit']);
  });

  it('refetches when the method or the expenses switch changes', async () => {
    const fetchMock = mockFetch({
      'GET /api/performance/summary': (url) => summary(url.includes('method=modified_dietz') ? { method: 'modified_dietz', periods: [period('1m', '1 month', { return_pct: '9.9900' })] } : {}),
      'GET /api/performance/by-asset-class': segments,
    });
    show();
    await screen.findByText('Since inception');
    expect(urlsFor(fetchMock, '/api/performance/summary')).toHaveLength(1);
    expect(urlsFor(fetchMock, '/api/performance/summary')[0]).not.toMatch(/method=|before_expenses=/);

    await userEvent.selectOptions(screen.getByLabelText('Return method'), 'modified_dietz');
    expect(await screen.findByText('9.99%')).toBeInTheDocument();
    expect(urlsFor(fetchMock, '/api/performance/summary').at(-1)).toMatch(/method=modified_dietz/);
    await waitFor(() => expect(urlsFor(fetchMock, '/api/performance/by-asset-class').at(-1)).toMatch(/method=modified_dietz/));
    expect(urlsFor(fetchMock, '/api/performance/by-asset-class').at(-1)).toMatch(/from=2024-09-30&to=2025-09-30/);

    await userEvent.click(screen.getByLabelText('Before expenses'));
    await waitFor(() => expect(urlsFor(fetchMock, '/api/performance/summary').at(-1)).toMatch(/before_expenses=true/));
    expect(urlsFor(fetchMock, '/api/performance/summary').at(-1)).toMatch(/method=modified_dietz/);
  });

  it('switches tabs and loads the daily audit', async () => {
    const fetchMock = mockFetch({
      'GET /api/performance/summary': summary(),
      'GET /api/performance/by-asset-class': segments,
      'GET /api/performance/audit': {
        from: '2024-09-30', to: '2024-10-01',
        rows: [
          { date: '2024-09-30', opening_value: null, flow: null, expenses: null, closing_value: '231000.0000', daily_return_pct: null, linked_index: '100.000000', flagged: false },
          { date: '2024-10-01', opening_value: '231000.0000', flow: '0.0000', expenses: '0.0000', closing_value: '233310.0000', daily_return_pct: '1.000000', linked_index: '101.000000', flagged: false },
        ],
        totals: { net_flow: '0.0000', expenses: '0.0000', return_pct: '1.0000', linked_index: '101.000000', flagged_days: 0 },
      },
    });
    show();
    await screen.findByText('Since inception');
    await userEvent.click(screen.getByRole('tab', { name: 'Daily audit' }));
    const row = (await screen.findByText('1 Oct 2024')).closest('tr');
    expect(within(row).getByText('2,33,310.00')).toBeInTheDocument();
    expect(within(row).getByText('1.0000%')).toBeInTheDocument();
    expect(within(row).getByText('101.0000')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeEnabled();
    expect(urlsFor(fetchMock, '/api/performance/audit')[0]).toMatch(/from=2024-09-30&to=2025-09-30/);
  });

  it('says what to do when there is nothing to measure', async () => {
    mockFetch({
      'GET /api/performance/summary': summary({
        accounts: 0, inception_date: null, benchmark: null, notes: ['No accounts in this coverage.'],
        periods: [period('1m', '1 month', { available: false, return_pct: null }), period('si', 'Since inception', { from: null, available: false, return_pct: null })],
      }),
    });
    show();
    expect(await screen.findByText('No performance to show for All clients')).toBeInTheDocument();
    expect(screen.getByText('No accounts in this coverage.')).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Recalculate valuations' })).not.toBeInTheDocument();
  });

  it('shows an error with a way to retry', async () => {
    let fail = true;
    mockFetch({
      'GET /api/performance/summary': () => (fail ? [500, { error: { code: 'internal', message: 'Something went wrong on the server' } }] : summary()),
      'GET /api/performance/by-asset-class': segments,
    });
    show();
    expect(await screen.findByText('Performance could not be loaded')).toBeInTheDocument();
    expect(screen.getByText('Something went wrong on the server')).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByText('Since inception')).toBeInTheDocument();
  });

  it('offers recalculation to operations only', async () => {
    mockFetch({ 'GET /api/performance/summary': summary(), 'GET /api/performance/by-asset-class': segments });
    const { unmount } = show({ id: 9, login: 'view', name: 'Test viewer', roles: ['viewer'] });
    await screen.findByText('Since inception');
    expect(screen.queryByRole('button', { name: 'Recalculate valuations' })).not.toBeInTheDocument();
    unmount();
    show();
    await screen.findByText('Since inception');
    expect(screen.getByRole('button', { name: 'Recalculate valuations' })).toBeInTheDocument();
  });
});

describe('AccountPerformance', () => {
  it('shows the period table for the account', async () => {
    const fetchMock = mockFetch({ 'GET /api/performance/summary': summary() });
    render(<Providers><AccountPerformance accountId={42} /></Providers>);
    expect(await screen.findByText('Since inception')).toBeInTheDocument();
    expect(urlsFor(fetchMock, '/api/performance/summary')[0]).toMatch(/scope_kind=account&scope_id=42/);
    expect(screen.getByText('Time-weighted, daily valuation, after expenses.')).toBeInTheDocument();
  });
});

describe('Composites', () => {
  it('lists composites and hides the create action from viewers', async () => {
    mockFetch({ 'GET /api/composites': { rows: [{ id: 1, code: 'CORE', name: 'Core equity composite', strategy_id_label: 'Core Equity', benchmark_id_label: 'Sample Index', inception_date: '2024-04-01', active: true }], total: 1, page: 1, pageSize: 500 } });
    const { unmount } = render(<Providers route="/performance/composites"><Composites /></Providers>);
    const row = (await screen.findByText('Core equity composite')).closest('tr');
    expect(within(row).getByText('1 Apr 2024')).toBeInTheDocument();
    expect(within(row).getByText('Sample Index')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New composite' })).toBeInTheDocument();
    unmount();
    render(<Providers route="/performance/composites" user={{ id: 9, login: 'view', name: 'Test viewer', roles: ['viewer'] }}><Composites /></Providers>);
    await screen.findByText('Core equity composite');
    expect(screen.queryByRole('button', { name: 'New composite' })).not.toBeInTheDocument();
  });

  it('shows an empty state', async () => {
    mockFetch({ 'GET /api/composites': { rows: [], total: 0, page: 1, pageSize: 500 } });
    render(<Providers route="/performance/composites"><Composites /></Providers>);
    expect(await screen.findByText('No composites yet')).toBeInTheDocument();
  });
});
