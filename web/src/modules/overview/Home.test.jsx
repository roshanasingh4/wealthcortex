import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { compact, monthLabel } from './charts.jsx';
import { Home } from './Home.jsx';

beforeAll(() => {
  // recharts measures its container; jsdom has no ResizeObserver.
  if (!globalThis.ResizeObserver) globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(() => vi.unstubAllGlobals());

const zero = '0.0000';
const emptyOverview = {
  as_of: '2026-03-12', scope_kind: 'firm', scope_id: null, scope_label: 'All clients',
  summary: {
    as_of: '2026-03-12', net_value: zero, market_value: zero, cost: zero, unrealized_gain: zero, unrealized_gain_pct: null, cash: zero, cash_pct: null,
    accounts: 0, owners: 0, family_groups: 0, net_flow_mtd: zero, net_flow_fytd: zero, fy_start: '2025-04-01', previous_month_end: '2026-02-28',
    previous_month_value: null, change_since_month_end: null, change_since_month_end_pct: null, pending_approvals: 0,
    processing_date: null, last_business_day: '2026-03-11', processing_behind: true,
  },
  attention: [], allocation: { rows: [], total: zero }, aum_series: [], top_holdings: [],
  flows: { rows: [], totals: { inflow: zero, outflow: zero, net: zero } }, top_clients: { by: 'family_group', rows: [] },
  best_worst: { best: [], worst: [], min_value: zero }, recent_activity: [], new_accounts: [],
  getting_started: { has_firm: true, has_client: false, has_security: false, has_transaction: false, has_processing: false, complete: false },
  my_tasks: { rows: [], total: 0 },
};

const fullOverview = {
  ...emptyOverview,
  as_of: '2025-05-15',
  summary: {
    ...emptyOverview.summary, as_of: '2025-05-15', net_value: '2056000.0000', market_value: '361000.0000', cost: '355000.0000', unrealized_gain: '6000.0000',
    unrealized_gain_pct: '1.6901', cash: '1695000.0000', cash_pct: '82.4416', accounts: 3, owners: 3, family_groups: 2,
    net_flow_mtd: '50000.0000', net_flow_fytd: '750000.0000', previous_month_end: '2025-04-30', previous_month_value: '2008000.0000',
    change_since_month_end: '48000.0000', change_since_month_end_pct: '2.3904', processing_date: '2025-05-15', last_business_day: '2025-05-16', processing_behind: true,
  },
  attention: [
    { kind: 'approval:accounts', label: 'Accounts awaiting approval', count: 2, link: '/approvals' },
    { kind: 'stale_prices', label: 'Held securities with missing or stale prices', count: 3, link: '/securities/prices' },
  ],
  allocation: {
    rows: [
      { code: 'EQ', label: 'Equity', value: '260000.0000', weight_pct: '12.6459' },
      { code: 'FI', label: 'Fixed income', value: '101000.0000', weight_pct: '4.9125' },
      { code: 'CASH', label: 'Cash and equivalents', value: '1695000.0000', weight_pct: '82.4416' },
    ],
    total: '2056000.0000',
  },
  aum_series: [{ date: '2025-03-31', net_value: '1300000.0000' }, { date: '2025-04-30', net_value: '2008000.0000' }, { date: '2025-05-15', net_value: '2056000.0000' }],
  top_holdings: [
    { security_id: 1, security_code: 'ALPHA', security_name: 'Alpha Industries', market_value: '180000.0000', weight_pct: '8.7549', unrealized_gain: '25000.0000', gain_pct: '16.1290' },
    { security_id: 3, security_code: 'GAMMA25', security_name: 'Gamma Power 8% 2025', market_value: '101000.0000', weight_pct: '4.9125', unrealized_gain: '1000.0000', gain_pct: '1.0000' },
  ],
  flows: {
    rows: [{ month: '2025-04', inflow: '700000.0000', outflow: '0.0000', net: '700000.0000' }, { month: '2025-05', inflow: '100000.0000', outflow: '-50000.0000', net: '50000.0000' }],
    totals: { inflow: '800000.0000', outflow: '-50000.0000', net: '750000.0000' },
  },
  top_clients: { by: 'family_group', rows: [{ id: 1, label: 'North Family', accounts: 2, net_value: '1551000.0000', weight_pct: '75.4377' }, { id: 2, label: 'South Family', accounts: 1, net_value: '505000.0000', weight_pct: '24.5623' }] },
  best_worst: {
    best: [{ security_id: 1, security_name: 'Alpha Industries', market_value: '180000.0000', gain_pct: '16.1290' }],
    worst: [{ security_id: 2, security_name: 'Beta Mills', market_value: '80000.0000', gain_pct: '-20.0000' }],
    min_value: zero,
  },
  recent_activity: [{ id: 9, trade_date: '2025-05-05', type_code: 'DEPOSIT', type_name: 'Capital deposit', account_id: 2, account_code: 'ACB', account_name: 'Account B', security_id: null, security_name: null, quantity: null, net_amount: '100000.0000' }],
  new_accounts: [{ id: 2, code: 'ACB', name: 'Account B', status: 'active', inception_date: '2025-03-01', family_group_name: 'North Family', net_value: '380000.0000' }],
  getting_started: { has_firm: true, has_client: true, has_security: true, has_transaction: true, has_processing: true, complete: true },
  my_tasks: { rows: [{ id: 4, title: 'Call the Sample family', due_date: '2099-01-10', status: 'open', entity_kind: 'none', entity_id: null }], total: 1 },
};

const renderHome = () => render(<Providers><Home /></Providers>);

describe('Home', () => {
  it('shows the headline figures as metric cards: net value and its change, gain, cash, flows and accounts', async () => {
    const fetch = mockFetch({ 'GET /api/dashboard/overview': fullOverview });
    renderHome();
    // Headline cards show whole rupees; the exact figure is in the tooltip.
    const net = await screen.findByTestId('net-value');
    expect(net).toHaveTextContent('20,56,000');
    expect(within(net).getByTitle('20,56,000.00')).toBeInTheDocument();
    const card = (label) => screen.getByText(label, { selector: 'dt' }).closest('div');
    expect(card('Net value')).toHaveTextContent('2.39%');
    expect(screen.getByTestId('net-change')).toHaveTextContent('since 30 Apr 2025');
    expect(screen.getByTestId('net-change')).toHaveAttribute('title', 'Up 48,000.00 since 30 Apr 2025');
    expect(within(card('Unrealized gain')).getByText('+6,000').closest('dd')).toHaveClass('num-pos');
    expect(card('Unrealized gain')).toHaveTextContent('1.69%');
    expect(within(card('Unrealized gain')).getByTitle('Cost 3,55,000.00')).toHaveTextContent('on cost of');
    expect(card('Cash')).toHaveTextContent('16,95,000');
    expect(card('Cash')).toHaveTextContent('82.44% of net value');
    expect(card('Net capital flow this month')).toHaveTextContent('+50,000');
    expect(card('Net capital flow this month')).toHaveTextContent('+7,50,000 since 1 Apr 2025');
    expect(card('Active accounts')).toHaveTextContent('3 owners, 2 family groups');
    expect(screen.getByRole('heading', { name: 'Home' })).toBeInTheDocument();
    expect(screen.getByText('All clients as of 15 May 2025')).toBeInTheDocument();
    expect(screen.getByText(/Processed up to 15 May 2025/)).toHaveTextContent('behind the last business day (16 May 2025)');
    // Everything came from one request, sent with the coverage.
    const calls = fetch.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/dashboard/'));
    // (the figures for the user's role are a second request with the same coverage: RoleHome.test.jsx).
    expect(calls).toEqual(['/api/dashboard/overview?scope_kind=firm', '/api/dashboard/role-home?scope_kind=firm']);
  });

  it('lists what needs attention as rows with a count, each a link', async () => {
    mockFetch({ 'GET /api/dashboard/overview': fullOverview });
    renderHome();
    const section = (await screen.findByRole('heading', { name: 'Needs attention' })).closest('section');
    const items = within(section).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['Accounts awaiting approval2', 'Held securities with missing or stale prices3']);
    expect(within(section).getByRole('link', { name: /Accounts awaiting approval/ })).toHaveAttribute('href', '/approvals');
    expect(within(section).getByRole('link', { name: /Held securities with missing or stale prices/ })).toHaveAttribute('href', '/securities/prices');
    // Short lists are shown whole, with nothing to expand.
    expect(within(section).queryByRole('button', { name: /Show \d+ more/ })).not.toBeInTheDocument();
  });

  it('collapses a long attention list and expands it on request', async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ kind: `approval:thing${i}`, label: `Thing ${i} awaiting approval`, count: i + 1, link: '/approvals' }));
    mockFetch({ 'GET /api/dashboard/overview': { ...fullOverview, attention: many } });
    renderHome();
    const section = (await screen.findByRole('heading', { name: 'Needs attention' })).closest('section');
    expect(within(section).getAllByRole('listitem')).toHaveLength(7);
    await userEvent.click(within(section).getByRole('button', { name: 'Show 3 more' }));
    expect(within(section).getAllByRole('listitem')).toHaveLength(10);
    expect(within(section).getByRole('button', { name: 'Show fewer' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('says so in one line when nothing needs attention', async () => {
    mockFetch({ 'GET /api/dashboard/overview': { ...fullOverview, attention: [] } });
    renderHome();
    expect(await screen.findByText('Nothing needs attention.')).toBeInTheDocument();
  });

  it('shows allocation, holdings, clients, best and worst, activity and tasks', async () => {
    mockFetch({ 'GET /api/dashboard/overview': fullOverview });
    renderHome();
    const allocation = (await screen.findByRole('heading', { name: 'Allocation' })).closest('section');
    expect(within(allocation).getByRole('img')).toHaveAccessibleName('Allocation: Equity 12.65%, Fixed income 4.91%, Cash and equivalents 82.44%');
    expect(within(allocation).getByRole('row', { name: /Fixed income/ })).toHaveTextContent('1,01,000.00');
    const holdings = screen.getByRole('heading', { name: 'Top holdings' }).closest('section');
    expect(within(holdings).getByRole('link', { name: 'Alpha Industries' })).toHaveAttribute('href', '/securities/1');
    expect(within(holdings).getByText('1,80,000.00')).toBeInTheDocument();
    expect(within(screen.getByRole('heading', { name: 'Top clients' }).closest('section')).getByText('North Family')).toBeInTheDocument();
    expect(within(screen.getByRole('heading', { name: 'Worst positions' }).closest('section')).getByText('-20.00%')).toHaveClass('num-neg');
    expect(within(screen.getByRole('heading', { name: 'Recent activity' }).closest('section')).getByText('Capital deposit')).toBeInTheDocument();
    const flows = screen.getByRole('heading', { name: 'Capital flows by month' }).closest('section');
    expect(flows).toHaveTextContent('Apr 25 to May 25');
    const totals = Object.fromEntries(within(flows).getAllByRole('term').map((dt) => [dt.textContent, dt.nextElementSibling.textContent]));
    expect(totals).toEqual({ In: '8,00,000.00', Out: '50,000.00', Net: '+7,50,000.00' });
    expect(within(flows).getByText('+7,50,000.00')).toHaveClass('num-pos');
    expect(screen.getByRole('checkbox', { name: 'Mark "Call the Sample family" as done' })).not.toBeChecked();
    expect(screen.queryByText('Getting started')).not.toBeInTheDocument();
  });

  it('adds a task from the quick-add row and ticks one off', async () => {
    const posted = [];
    mockFetch({
      'GET /api/dashboard/overview': fullOverview,
      'POST /api/tasks': (_url, init) => { posted.push(JSON.parse(init.body)); return [201, { id: 5 }]; },
      'POST /api/tasks/4/complete': () => { posted.push('complete 4'); return { id: 4, status: 'done' }; },
    });
    renderHome();
    const user = userEvent.setup();
    await user.type(await screen.findByRole('textbox', { name: 'Add a task' }), 'Review the cash position{Enter}');
    expect(await screen.findByText('Task added')).toBeInTheDocument();
    expect(posted[0]).toEqual({ title: 'Review the cash position', due_date: null, entity_kind: 'none', entity_id: null });
    await user.click(screen.getByRole('checkbox', { name: 'Mark "Call the Sample family" as done' }));
    expect(await screen.findByText('Task completed')).toBeInTheDocument();
    expect(posted[1]).toBe('complete 4');
  });

  it('on an empty database shows the getting-started list instead of empty tables', async () => {
    mockFetch({ 'GET /api/dashboard/overview': emptyOverview });
    renderHome();
    const section = (await screen.findByRole('heading', { name: 'Getting started' })).closest('section');
    const links = within(section).getAllByRole('link');
    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Add firm details', '/r/firms'], ['Add a client', '/clients'], ['Add a security', '/securities/new'],
      ['Enter a transaction', '/transactions/new'], ['Run daily processing', '/processing'],
    ]);
    expect(within(section).getAllByRole('listitem')[0]).toHaveTextContent('Done');
    expect(within(section).getByRole('progressbar', { name: '1 of 5 done' })).toHaveAttribute('aria-valuenow', '20');
    expect(screen.getByTestId('net-value')).toHaveTextContent(/^0$/);
    expect(screen.getByText('Daily processing has not been run yet')).toBeInTheDocument();
    expect(screen.getByText('Nothing needs attention.')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Top holdings' })).not.toBeInTheDocument();
    expect(screen.getByText('You have no open tasks.')).toBeInTheDocument();
  });

  it('explains a failure and offers a retry', async () => {
    mockFetch({ 'GET /api/dashboard/overview': [500, { error: { code: 'internal', message: 'Something went wrong on the server' } }] });
    renderHome();
    expect(await screen.findByText('The home page could not be loaded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try again|retry/i })).toBeInTheDocument();
  });
});

describe('chart labels', () => {
  it('shortens months and large amounts', () => {
    expect(monthLabel('2025-05')).toBe('May 25');
    expect(monthLabel('2025-12-31')).toBe('Dec 25');
    expect(compact(2056000)).toBe('21 L');
    expect(compact(250000)).toBe('2.5 L');
    expect(compact(125000000)).toBe('13 Cr');
    expect(compact(25000000)).toBe('2.5 Cr');
    expect(compact(-50000)).toBe('-50 K');
    expect(compact(0)).toBe('0');
  });
});
