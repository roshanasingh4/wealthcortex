import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { AccountPerformance } from './AccountPerformance.jsx';
import { CompositePage, Composites } from './Composites.jsx';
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
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['By asset class', 'By security', 'Contribution', 'Attribution', 'Risk', 'By year', 'Daily audit']);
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

  it('shows the return after and before expenses side by side', async () => {
    const both = (key, label, o) => period(key, label, { net_return_pct: '4.5000', gross_return_pct: '5.2381', ...o });
    mockFetch({
      'GET /api/performance/summary': summary({ periods: [both('1y', '1 year', { return_pct: '4.5000', excess_return_pct: '-5.5000' })] }),
      'GET /api/performance/by-asset-class': segments,
    });
    show();
    const table = (await screen.findByText('1 year')).closest('table');
    expect(within(table).getAllByRole('columnheader').map((th) => th.textContent)).toEqual(
      ['Period', 'From close of', 'To', 'After expenses', 'Before expenses', 'Benchmark (Sample Index)', 'Excess, after expenses', 'Basis'],
    );
    const year = within(table).getByText('1 year').closest('tr');
    expect(within(year).getByText('4.50%')).toBeInTheDocument();
    expect(within(year).getByText('5.24%')).toBeInTheDocument();
    expect(within(year).getByText('5.50%')).toHaveTextContent('Down 5.50%');
    expect(screen.getByText(/The table shows both\./)).toBeInTheDocument();
  });

  it('risk: monthly returns, too few of them, and how the figures are worked out', async () => {
    const risk = (o = {}) => ({
      from: '2024-09-30', to: '2025-09-30', frequency: 'daily', periods_per_year: 252, observations: 261, minimum_observations: 20, sufficient: true, risk_free_rate_pct: '6.5000',
      benchmark: { id: 3, name: 'Sample Index' },
      conventions: {
        returns: 'Daily time-weighted returns on weekdays; weekends fold into Monday', standard_deviation: 'Sample (divide by n - 1)',
        annualization: 'Standard deviation x square root of 252; mean return x 252', risk_free_rate: '6.5000% a year, divided by 252 for one period (0.025794%)',
        downside_deviation: 'Root mean square of the shortfalls below the per-period risk-free rate, over all observations',
        capture: 'Geometric mean return of the portfolio over that of the benchmark', alpha: 'Jensen', minimum_observations: '20 daily returns',
      },
      portfolio: { return_pct: '5.2381', annualized_return_pct: null, volatility_pct: '8.1234', downside_deviation_pct: '3.2100', max_drawdown_pct: '-2.5000', drawdown_peak_date: '2025-01-10', drawdown_trough_date: '2025-02-10', sharpe: '0.812345', sortino: '1.512345' },
      benchmark_stats: { return_pct: '10.0000', volatility_pct: '9.0000', max_drawdown_pct: '-3.0000' },
      relative: { excess_return_pct: '-4.7619', beta: '0.727273', tracking_error_pct: '2.0000', information_ratio: '-0.500000', up_capture: '1.011501', down_capture: null, jensen_alpha_pct: '9.1364', treynor: '0.460625' },
      notes: ['Daily time-weighted returns on weekdays, annualized with 252 periods a year.'],
      ...o,
    });
    const fetchMock = mockFetch({
      'GET /api/performance/summary': summary(),
      'GET /api/performance/by-asset-class': segments,
      'GET /api/performance/risk': (url) => (url.includes('frequency=monthly')
        ? risk({ frequency: 'monthly', periods_per_year: 12, observations: 6, minimum_observations: 12, sufficient: false, portfolio: { ...risk().portfolio, volatility_pct: null, sharpe: null, sortino: null, downside_deviation_pct: null } })
        : risk()),
    });
    show();
    await screen.findByText('Since inception');
    await userEvent.click(screen.getByRole('tab', { name: 'Risk' }));
    expect(await screen.findByText('8.12%')).toBeInTheDocument();
    expect(urlsFor(fetchMock, '/api/performance/risk')[0]).toMatch(/frequency=daily/);
    expect(screen.getByText('Daily returns used')).toBeInTheDocument();
    expect(screen.getByText('Upside capture').closest('div')).toHaveTextContent('1.01');
    expect(screen.getByText('Sample (divide by n - 1)')).toBeInTheDocument();
    expect(screen.getByText('20 daily returns')).toBeInTheDocument();
    expect(screen.queryByText(/Too few/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('radio', { name: 'Monthly returns' }));
    expect(await screen.findByText('Too few monthly returns to measure risk')).toBeInTheDocument();
    expect(screen.getByText(/This period has 6 and at least 12 are needed.*Choose a longer period, or switch to daily returns\./)).toBeInTheDocument();
    expect(screen.getByText('Monthly returns used')).toBeInTheDocument();
    expect(urlsFor(fetchMock, '/api/performance/risk').at(-1)).toMatch(/frequency=monthly/);
  });

  it('by year: since inception, financial or calendar years, both returns and the benchmark', async () => {
    const history = (frequency) => ({
      from: '2024-03-31', to: '2025-09-30', frequency, method: 'twr_daily', before_expenses: false, benchmark: { id: 3, name: 'Sample Index' },
      rows: frequency === 'calendar_yearly'
        ? [{ label: '2024', from: '2024-03-31', to: '2024-12-31', measured_from: '2024-03-31', measured_to: '2024-12-31', net_return_pct: '21.0000', gross_return_pct: '21.6000', benchmark_return_pct: '20.7500', excess_return_pct: '0.2500', cumulative_return_pct: '21.0000' }]
        : [{ label: 'FY 2024-25', from: '2024-03-31', to: '2025-03-31', measured_from: '2024-03-31', measured_to: '2025-03-31', net_return_pct: '25.0000', gross_return_pct: '25.7500', benchmark_return_pct: '15.0000', excess_return_pct: '10.0000', cumulative_return_pct: '25.0000' }],
      totals: { return_pct: '30.0000', net_return_pct: '30.0000', gross_return_pct: '31.0000', benchmark_return_pct: '21.0000', annualized_return_pct: '19.0969', benchmark_annualized_return_pct: '13.5376' },
      notes: ['Period returns are not annualized.'],
    });
    const fetchMock = mockFetch({
      'GET /api/performance/summary': summary(),
      'GET /api/performance/by-asset-class': segments,
      'GET /api/performance/history': (url) => history(url.includes('frequency=calendar_yearly') ? 'calendar_yearly' : 'yearly'),
    });
    show();
    await screen.findByText('Since inception');
    await userEvent.click(screen.getByRole('tab', { name: 'By year' }));
    const row = (await screen.findByText('FY 2024-25')).closest('tr');
    expect(within(row).getAllByText('25.00%')).toHaveLength(2); // after expenses, and the cumulative return
    expect(within(row).getByText('25.75%')).toBeInTheDocument();
    expect(within(row).getByText('15.00%')).toBeInTheDocument();
    expect(within(row).getByText('10.00%')).toHaveTextContent('Up 10.00%');
    const first = urlsFor(fetchMock, '/api/performance/history')[0];
    expect(first).toMatch(/since_inception=true/);
    expect(first).toMatch(/frequency=yearly/);
    expect(first).not.toMatch(/[?&]from=/);
    expect(screen.getByText('Since inception, annualized: 19.10% against 13.54% for the benchmark.')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('radio', { name: 'Calendar years' }));
    expect(await screen.findByText('2024')).toBeInTheDocument();
    expect(urlsFor(fetchMock, '/api/performance/history').at(-1)).toMatch(/frequency=calendar_yearly/);
  });

  it('attribution: shows what the effects leave unexplained', async () => {
    mockFetch({
      'GET /api/performance/summary': summary(),
      'GET /api/performance/by-asset-class': segments,
      'GET /api/performance/attribution': {
        from: '2024-09-30', to: '2025-09-30',
        rows: [{ asset_class_code: 'EQ', asset_class: 'Equity', portfolio_weight_pct: '100.0000', benchmark_weight_pct: '100.0000', portfolio_return_pct: '21.0000', benchmark_return_pct: '10.0000', allocation_pct: '0.0000', selection_pct: '11.0000', interaction_pct: '0.0000', total_effect_pct: '11.0000' }],
        totals: { portfolio_return_pct: '21.0000', benchmark_return_pct: '10.0000', active_return_pct: '11.0000', total_effect_pct: '11.0000' },
        reconciliation: { actual_portfolio_return_pct: '21.0000', actual_benchmark_return_pct: '20.7500', actual_active_return_pct: '0.2500', explained_pct: '11.0000', residual_pct: '-10.7500', portfolio_residual_pct: '0.0000', benchmark_residual_pct: '-10.7500' },
        notes: [],
      },
    });
    show();
    await screen.findByText('Since inception');
    await userEvent.click(screen.getByRole('tab', { name: 'Attribution' }));
    const card = (await screen.findByText('How the effects compare with the actual active return')).closest('section, div');
    expect(screen.getByText('Residual').closest('div')).toHaveTextContent('-10.75%');
    expect(screen.getByText('Actual active return').closest('div')).toHaveTextContent('+0.25%');
    expect(card).toBeTruthy();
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

describe('CompositePage', () => {
  const composite = {
    id: 5, code: 'CORE', name: 'Core equity composite', strategy_id_label: 'Core Equity', benchmark_id_label: 'Sample Index', inception_date: '2024-04-01', active: true,
    membership_rule: 'full_months', minimum_assets: '150000.0000', dispersion_min_accounts: 3, description: null,
  };
  const annual = (o = {}) => ({
    from: '2024-03-31', to: '2025-09-30', year: 'financial', weighting: 'asset', dispersion_min_accounts: 3,
    rows: [
      { label: 'FY 2024-25', from: '2024-03-31', to: '2025-03-31', full_year: true, net_return_pct: '12.0000', gross_return_pct: '12.5091', benchmark_return_pct: '5.0000', accounts: 3, assets: '448000.0000', firm_assets: '500000.0000', pct_of_firm_assets: '89.6000', dispersion_accounts: 3, dispersion_asset_weighted_pct: '8.8388', dispersion_equal_weighted_pct: '10.2062', three_year_sd_pct: null, benchmark_three_year_sd_pct: null },
      { label: 'FY 2025-26', from: '2025-03-31', to: '2025-09-30', full_year: false, net_return_pct: '1.0000', gross_return_pct: '1.2000', benchmark_return_pct: '0.5000', accounts: 3, assets: '452480.0000', firm_assets: '505000.0000', pct_of_firm_assets: '89.6000', dispersion_accounts: null, dispersion_asset_weighted_pct: null, dispersion_equal_weighted_pct: null, three_year_sd_pct: null, benchmark_three_year_sd_pct: null },
    ],
    notes: ['An account joins at the start of its first full calendar month under management and leaves at the end of its last full month.'],
    ...o,
  });
  const monthly = {
    from: '2024-03-31', to: '2025-09-30', weighting: 'asset', notes: [],
    rows: [{ label: 'Jun 2024', from: '2024-05-31', to: '2024-06-30', return_pct: '5.0000', gross_return_pct: '5.1000', benchmark_return_pct: '5.0000', excess_return_pct: '0.0000', cumulative_return_pct: '5.0000', accounts: 3, assets: '420000.0000' }],
    total: { return_pct: '8.5000', gross_return_pct: '9.0000', annualized: true, benchmark_return_pct: '3.3000', excess_return_pct: '5.2000', accounts: 3, assets: '452480.0000' },
  };
  const routes = (extra = {}) => ({
    'GET /api/composites/5': composite,
    'GET /api/composite-members': { rows: [], total: 0, page: 1, pageSize: 500 },
    'GET /api/performance/composites/5/returns': monthly,
    'GET /api/performance/composites/5/annual': (url) => annual(url.includes('year=calendar') ? { year: 'calendar', rows: [{ ...annual().rows[0], label: '2024', full_year: false }] } : {}),
    ...extra,
  });
  const showPage = () => render(
    <Providers route="/performance/composites/5">
      <Routes><Route path="/performance/composites/:id" element={<CompositePage />} /></Routes>
    </Providers>,
  );

  it('shows the construction rules and the year-by-year table', async () => {
    const fetchMock = mockFetch(routes());
    showPage();
    expect(await screen.findByRole('heading', { name: 'Core equity composite' })).toBeInTheDocument();
    expect(screen.getByText('For full calendar months only')).toBeInTheDocument();
    expect(screen.getByText('Accounts needed to show dispersion').closest('div')).toHaveTextContent('3');
    const year = (await screen.findByText('FY 2024-25')).closest('tr');
    expect(within(year).getByText('12.51%')).toBeInTheDocument();
    expect(within(year).getByText('12.00%')).toBeInTheDocument();
    expect(within(year).getByText('89.60%')).toBeInTheDocument();
    expect(within(year).getByText('8.84%')).toBeInTheDocument();
    expect(within(year).getByText('10.21%')).toBeInTheDocument();
    expect(screen.getByText('FY 2025-26 (part year)')).toBeInTheDocument();
    expect(screen.getAllByText(/joins at the start of its first full calendar month/).length).toBeGreaterThan(0);
    // The monthly table carries the return before expenses too.
    expect(within((await screen.findByText('Jun 2024')).closest('tr')).getByText('5.10%')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('radio', { name: 'Calendar years' }));
    expect(await screen.findByText('2024 (part year)')).toBeInTheDocument();
    expect(urlsFor(fetchMock, '/api/performance/composites/5/annual').at(-1)).toMatch(/year=calendar/);
    await userEvent.click(screen.getByRole('radio', { name: 'Equal-weighted' }));
    await waitFor(() => expect(urlsFor(fetchMock, '/api/performance/composites/5/returns').at(-1)).toMatch(/weighting=equal/));
    expect(urlsFor(fetchMock, '/api/performance/composites/5/annual').at(-1)).toMatch(/weighting=equal/);
  });

  it('saves the construction rules, and says what is wrong with them', async () => {
    let saved = null;
    mockFetch(routes({ 'PUT /api/composites/5': (url, init) => { saved = JSON.parse(init.body); return { ...composite, ...saved }; } }));
    showPage();
    await screen.findByRole('heading', { name: 'Core equity composite' });
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Accounts count')).toHaveValue('full_months');
    expect(within(dialog).getByLabelText('Minimum account size')).toHaveValue('150000.0000');
    const needed = within(dialog).getByLabelText('Accounts needed to show dispersion');
    await userEvent.clear(needed);
    await userEvent.type(needed, '1');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save composite' }));
    expect(await within(dialog).findByText('Enter a whole number, 2 or more.')).toBeInTheDocument();
    expect(saved).toBeNull();
    await userEvent.clear(needed);
    await userEvent.type(needed, '6');
    await userEvent.selectOptions(within(dialog).getByLabelText('Accounts count'), 'daily');
    await userEvent.clear(within(dialog).getByLabelText('Minimum account size'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save composite' }));
    await waitFor(() => expect(saved).not.toBeNull());
    expect(saved).toMatchObject({ membership_rule: 'daily', minimum_assets: null, dispersion_min_accounts: 6 });
  });
});
