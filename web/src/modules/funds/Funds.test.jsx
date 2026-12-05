import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { AccountUnits } from './AccountUnits.jsx';
import { FundList } from './FundList.jsx';
import { FundPage } from './FundPage.jsx';
import { compareDecimal, isPositive } from './util.js';

afterEach(() => vi.unstubAllGlobals());

const fund = {
  id: 4, name: 'Sample Growth Fund', strategy_code: 'SGF', strategy_name: 'Sample Growth Fund', fund_account_code: 'FA001', fund_account_name: 'Fund assets', status: 'active',
  unit_face_value: '10.0000', unit_precision: 4, unit_rounding: 'half_up', nav_frequency: 'daily', launch_date: '2024-04-01', classes_enabled: false,
};
const summary = (extra = {}) => ({
  fund, classes: [], nav_date: '2024-04-30', nav_per_unit: '10.5000', navs: [{ fund_class_id: null, class_code: null, date: '2024-04-30', nav_per_unit: '10.5000', net_assets: '1050000.0000', units_outstanding: '100000.000000' }],
  net_assets: '1575000.00', units_outstanding: '150000.0000', investor_count: 2, pending_transactions: 0, draft_navs: 0,
  commitments: { committed: '3000000.00', called: '1500000.00', received: '500000.00', undrawn: '1500000.00', outstanding: '1000000.00', overdue: '0.00', pct_drawn: '50.0000' },
  ...extra,
});
const navRow = (extra = {}) => ({
  id: 21, fund_id: 4, fund_class_id: null, class_code: null, date: '2024-05-31', net_assets: '1631855.5000', units_outstanding: '150000.000000', nav_per_unit: '10.879000',
  status: 'draft', created_by: 3, created_by_name: 'Maker User', published_by: null, published_by_name: null, supersede_reason: null, ...extra,
});
const checker = { id: 7, login: 'chk', name: 'Test checker', roles: ['operations', 'checker'] };
const show = (route, user) => render(
  <Providers route={route} user={user}>
    <Routes><Route path="/funds/:id" element={<FundPage />} /><Route path="/funds" element={<FundList />} /></Routes>
  </Providers>,
);
const badge = { selector: '.wc-status' };
const posts = (fetchMock) => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => [String(url).split('/api')[1], JSON.parse(init.body ?? 'null')]);

describe('fund list and overview', () => {
  it('lists funds with NAV, assets and what is waiting', async () => {
    mockFetch({ 'GET /api/funds/overview': { rows: [{ ...fund, strategy_name: 'Growth strategy', nav_per_unit: '10.5000', nav_date: '2024-04-30', net_assets: '1575000.00', units_outstanding: '150000.0000', investor_count: 2, pending_transactions: 1, draft_navs: 1 }] } });
    show('/funds');
    const row = (await screen.findByText('Sample Growth Fund')).closest('tr');
    expect(within(row).getByText('10.5000')).toBeInTheDocument();
    expect(within(row).getByText('15,75,000.00')).toBeInTheDocument();
    expect(within(row).getByText('1 draft NAV, 1 pending')).toBeInTheDocument();
  });

  it('shows NAV, net assets, units, investors and commitments drawn against undrawn as one bar', async () => {
    mockFetch({ 'GET /api/funds/4/summary': summary({ draft_navs: 1 }) });
    show('/funds/4');
    expect(await screen.findByRole('heading', { name: 'Sample Growth Fund' })).toBeInTheDocument();
    expect(screen.getByText('10.5000')).toBeInTheDocument();
    // Headline money is whole rupees with the exact figure as its tooltip.
    expect(screen.getByText('₹15,75,000')).toHaveAttribute('title', '15,75,000.00');
    expect(screen.getByText('1,50,000.0000')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: '50.00% of commitments drawn' })).toHaveAttribute('aria-valuenow', '50');
    expect(screen.getByText('Drawn 15,00,000.00 (50.00%)')).toBeInTheDocument();
    expect(screen.getByText('Undrawn 15,00,000.00')).toBeInTheDocument();
    expect(screen.getByText(/1 draft NAV is waiting to be published/)).toBeInTheDocument();
  });
});

describe('NAV compute and publish', () => {
  it('computes a draft, then publishes it after a confirmation', async () => {
    let rows = [];
    const fetchMock = mockFetch({
      'GET /api/funds/4/summary': summary(),
      'GET /api/funds/4/nav': () => ({ rows }),
      'GET /api/funds/4/nav-series': { rows: [] },
      'POST /api/funds/4/nav/compute': () => { rows = [navRow()]; return [201, { fund_id: 4, date: '2024-05-31', navs: rows }]; },
      'POST /api/funds/navs/21/publish': () => { rows = [navRow({ status: 'published', published_by: 7, published_by_name: 'Test checker' })]; return rows[0]; },
    });
    show('/funds/4?tab=nav', checker);
    expect(await screen.findByText('No NAV computed yet')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Compute NAV for date' }));
    expect(screen.getByText('Choose the NAV date.')).toBeInTheDocument();
    expect(posts(fetchMock)).toEqual([]);

    fireEvent.change(screen.getByLabelText('NAV date'), { target: { value: '2024-05-31' } });
    await userEvent.click(screen.getByRole('button', { name: 'Compute NAV for date' }));
    expect(await screen.findByText('NAV computed for 31 May 2024')).toBeInTheDocument();
    const row = (await screen.findByText('Draft, awaiting publication')).closest('tr');
    expect(within(row).getByText('10.8790')).toBeInTheDocument();
    expect(within(row).getByText('16,31,855.50')).toBeInTheDocument();

    await userEvent.click(within(row).getByRole('button', { name: 'Publish' }));
    const dialog = screen.getByRole('dialog', { name: 'Publish this NAV?' });
    expect(dialog).toHaveTextContent('The NAV of 10.8790 for 31 May 2024 becomes final.');
    expect(dialog).toHaveTextContent('A published NAV cannot be edited afterwards');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Publish NAV' }));
    expect(await screen.findByText('NAV published')).toBeInTheDocument();
    expect(await screen.findByText('Published')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Publish' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Supersede' })).toBeInTheDocument();
    expect(posts(fetchMock)).toEqual([['/funds/4/nav/compute', { date: '2024-05-31' }], ['/funds/navs/21/publish', null]]);
  });

  it('does not let the maker publish, and hides publishing from other roles', async () => {
    mockFetch({ 'GET /api/funds/4/summary': summary(), 'GET /api/funds/4/nav': { rows: [navRow({ created_by: 7 })] }, 'GET /api/funds/4/nav-series': { rows: [] } });
    const view = show('/funds/4?tab=nav', checker);
    expect(await screen.findByText('Someone else has to publish')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Publish' })).not.toBeInTheDocument();
    view.unmount();
    show('/funds/4?tab=nav', { id: 9, login: 'ops', name: 'Ops only', roles: ['operations'] });
    expect(await screen.findByText('Draft, awaiting publication')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Publish' })).not.toBeInTheDocument();
    expect(screen.queryByText('Someone else has to publish')).not.toBeInTheDocument();
  });

  it('asks for a reason before superseding a published NAV, and the correction waits for a second person', async () => {
    const request = {
      id: 51, kind: 'nav_supersede', kind_label: 'Supersede a published NAV', target_table: 'fund_nav', target_id: 21, target_label: 'Sample Growth Fund: NAV of 2024-04-30',
      summary: 'Replace the published NAV per unit of 10.500000 with one recomputed from the books', reason: 'Late price', status: 'pending', requested_by: 5, requested_by_name: 'Test checker',
      requested_at: new Date().toISOString(), can_decide: false, can_withdraw: true,
    };
    let waiting = [];
    const fetchMock = mockFetch({
      'GET /api/funds/4/summary': summary(), 'GET /api/funds/4/nav': { rows: [navRow({ status: 'published', published_by_name: 'Other User' })] }, 'GET /api/funds/4/nav-series': { rows: [] },
      'GET /api/action-requests': () => ({ rows: waiting, total: waiting.length }),
      'POST /api/funds/navs/21/supersede': () => { waiting = [request]; return [202, { pending_approval: true, action_request: request }]; },
    });
    show('/funds/4?tab=nav', checker);
    await userEvent.click(await screen.findByRole('button', { name: 'Supersede' }));
    const dialog = screen.getByRole('dialog', { name: 'Ask to supersede this NAV' });
    expect(dialog).toHaveTextContent('Nothing is re-priced');
    expect(dialog).toHaveTextContent('The correction is made when someone else with the checker or administrator role approves it.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send for approval' }));
    expect(within(dialog).getByText('Give the reason for superseding this NAV.')).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText(/^Reason/), 'Late price');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send for approval' }));
    expect(await screen.findByText('Sent for approval. It happens when someone else approves it.')).toBeInTheDocument();
    expect(posts(fetchMock)).toEqual([['/funds/navs/21/supersede', { reason: 'Late price' }]]);
    // The NAV stays published, marked as waiting, and cannot be asked for again.
    expect(await screen.findByText('Waiting for approval: supersede a published nav')).toBeInTheDocument();
    expect(screen.getByText('Correction waiting for approval')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Supersede' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Withdraw request' })).toBeInTheDocument();
  });
});

describe('unit transactions', () => {
  const txn = (extra = {}) => ({
    id: 31, fund_id: 4, investor_account_id: 11, investor_code: 'INV01', investor_name: 'Investor One', class_code: null, date: '2024-04-30', kind: 'subscription', amount: '525000.0000',
    entry_load: '0.0000', nav_per_unit: null, units: null, requested_units: null, proceeds: null, status: 'pending', ...extra,
  });

  it('validates a subscription, then shows it pending and allotted', async () => {
    let rows = [];
    const fetchMock = mockFetch({
      'GET /api/funds/4/summary': summary(),
      'GET /api/funds/4/unit-transactions': () => ({ rows }),
      'GET /api/funds/4/investors': { rows: [{ id: 11, code: 'INV01', name: 'Investor One' }, { id: 12, code: 'INV02', name: 'Investor Two' }] },
      'POST /api/funds/4/subscribe': () => { rows = [txn()]; return [201, rows[0]]; },
      'POST /api/funds/4/allot-pending': () => { rows = [txn({ status: 'allotted', nav_per_unit: '10.500000', units: '50000.000000', nav_date: '2024-04-30' })]; return { date: '2024-04-30', allotted: rows, skipped: [] }; },
    });
    show('/funds/4?tab=transactions');
    await userEvent.click(await screen.findByRole('button', { name: 'Record subscription' }));
    const dialog = screen.getByRole('dialog', { name: 'Record subscription' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Record subscription' }));
    expect(within(dialog).getByText('Choose the investor.')).toBeInTheDocument();
    expect(within(dialog).getByText('Enter an amount greater than zero.')).toBeInTheDocument();
    expect(posts(fetchMock)).toEqual([]);

    await userEvent.selectOptions(within(dialog).getByLabelText(/^Investor/), '11');
    fireEvent.change(within(dialog).getByLabelText(/^Date received/), { target: { value: '2024-04-30' } });
    await userEvent.type(within(dialog).getByLabelText(/^Amount/), '525000');
    await userEvent.type(within(dialog).getByLabelText(/^Entry load/), '525000');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Record subscription' }));
    expect(within(dialog).getByText('The entry load must be less than the amount.')).toBeInTheDocument();
    await userEvent.clear(within(dialog).getByLabelText(/^Entry load/));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Record subscription' }));

    expect(await screen.findByText('Subscription recorded')).toBeInTheDocument();
    expect(posts(fetchMock)[0]).toEqual(['/funds/4/subscribe', { investor_account_id: 11, date: '2024-04-30', amount: '525000' }]);
    const row = (await screen.findByText('Pending NAV', badge)).closest('tr');
    expect(within(row).getByText('INV01')).toBeInTheDocument();
    expect(within(row).getByText('Investor One')).toBeInTheDocument();
    expect(within(row).getByText('5,25,000.00')).toBeInTheDocument();
    expect(screen.getByText(/1 transaction is pending. Publish the NAV for its date/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Allot pending' }));
    const allot = screen.getByRole('dialog', { name: 'Allot pending transactions' });
    expect(within(allot).getByLabelText(/^NAV date/)).toHaveValue('2024-04-30'); // the latest published NAV date
    await userEvent.click(within(allot).getByRole('button', { name: 'Allot at this NAV' }));
    expect(await screen.findByText('1 unit transaction allotted at the NAV of 30 Apr 2024')).toBeInTheDocument();
    const done = (await screen.findByText('Allotted', badge)).closest('tr');
    expect(within(done).getByText('50,000.0000')).toBeInTheDocument();
    expect(within(done).getByText('10.5000')).toBeInTheDocument();
    expect(screen.queryByText('Pending NAV', badge)).not.toBeInTheDocument();
    expect(within(done).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });

  it('shows a server rule against the redemption field and hides entry from read-only roles', async () => {
    mockFetch({
      'GET /api/funds/4/summary': summary(), 'GET /api/funds/4/unit-transactions': { rows: [txn()] }, 'GET /api/funds/4/investors': { rows: [{ id: 11, code: 'INV01', name: 'Investor One' }] },
      'POST /api/funds/4/redeem': [422, { error: { code: 'business_rule', message: 'INV01 holds 100.0000 units free to redeem, fewer than this redemption needs', details: [{ path: 'units', message: 'More than the units held' }] } }],
    });
    const view = show('/funds/4?tab=transactions');
    await userEvent.click(await screen.findByRole('button', { name: 'Record redemption' }));
    const dialog = screen.getByRole('dialog', { name: 'Record redemption' });
    await userEvent.selectOptions(within(dialog).getByLabelText(/^Investor/), '11');
    await userEvent.type(within(dialog).getByLabelText(/^Units/), '500');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Record redemption' }));
    expect(await within(dialog).findByText('More than the units held')).toBeInTheDocument();
    expect(within(dialog).getByText(/holds 100.0000 units free to redeem/)).toBeInTheDocument();
    view.unmount();
    show('/funds/4?tab=transactions', { id: 9, login: 'view', name: 'Viewer', roles: ['viewer'] });
    expect(await screen.findByText('Pending NAV', badge)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record subscription' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });
});

describe('distributions', () => {
  it('declares, previews the payouts and pays after stating the consequence', async () => {
    const dist = (status) => ({
      id: 8, fund_id: 4, record_date: '2024-06-28', payment_date: '2024-06-29', kind: 'income', amount_per_unit: '0.5000', tds_rate: '10.000000', status, preview: status === 'declared',
      total_gross: status === 'paid' ? '70000.0000' : null,
      payouts: [{ investor_account_id: 11, investor_code: 'INV01', investor_name: 'Investor One', fund_class_id: null, units: '80000.0000', gross: '40000.00', tds: '4000.00', net: '36000.00' },
        { investor_account_id: 12, investor_code: 'INV02', investor_name: 'Investor Two', fund_class_id: null, units: '60000.0000', gross: '30000.00', tds: '3000.00', net: '27000.00' }],
      totals: { units: '140000.0000', gross: '70000.00', tds: '7000.00', net: '63000.00' },
    });
    let status = null;
    const request = {
      id: 61, kind: 'distribution_pay', kind_label: 'Pay a fund distribution', target_table: 'fund_distribution', target_id: 8, target_label: 'Sample Growth Fund: distribution with record date 2024-06-28',
      summary: 'Pay 70,000.00 from the fund account to 2 investors on 2024-06-29, tax included', reason: 'Approved by the committee', status: 'pending', requested_by: 7, requested_by_name: 'Test operator',
      requested_at: new Date().toISOString(), can_decide: false, can_withdraw: true,
    };
    let waiting = [];
    const fetchMock = mockFetch({
      'GET /api/funds/4/summary': summary(),
      'GET /api/funds/4/distributions': () => ({ rows: status ? [dist(status)] : [] }),
      'POST /api/funds/4/distributions': () => { status = 'declared'; return [201, dist('declared')]; },
      'GET /api/funds/distributions/8': () => dist(status),
      'GET /api/action-requests': () => ({ rows: waiting, total: waiting.length }),
      'POST /api/funds/distributions/8/pay': () => { waiting = [request]; return [202, { pending_approval: true, action_request: request }]; },
      'POST /api/action-requests/61/withdraw': () => { waiting = []; return { ...request, status: 'withdrawn', can_withdraw: false }; },
    });
    show('/funds/4?tab=distributions');
    await userEvent.click(await screen.findByRole('button', { name: 'Declare distribution' }));
    const dialog = screen.getByRole('dialog', { name: 'Declare distribution' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Declare distribution' }));
    expect(within(dialog).getByText('Enter an amount per unit greater than zero.')).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText(/^Record date/), { target: { value: '2024-06-28' } });
    fireEvent.change(within(dialog).getByLabelText(/^Payment date/), { target: { value: '2024-06-29' } });
    await userEvent.type(within(dialog).getByLabelText(/^Amount per unit/), '0.5');
    await userEvent.type(within(dialog).getByLabelText(/^Tax deducted %/), '10');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Declare distribution' }));
    expect(await screen.findByText('Distribution declared')).toBeInTheDocument();
    expect(posts(fetchMock)[0]).toEqual(['/funds/4/distributions', { record_date: '2024-06-28', payment_date: '2024-06-29', kind: 'income', amount_per_unit: '0.5', tds_rate: '10' }]);

    expect(await screen.findByRole('heading', { name: /Payouts this distribution would make: 0.5000 a unit, record date 28 Jun 2024/ })).toBeInTheDocument();
    const payouts = screen.getByRole('region', { name: 'Payouts' });
    const payee = within(payouts).getByText('INV01').closest('tr');
    expect(within(payee).getByText('Investor One')).toBeInTheDocument();
    expect(within(payouts).getByText('36,000.00')).toBeInTheDocument();
    expect(within(payouts).getByText('63,000.00')).toBeInTheDocument();
    expect(screen.getByText('Declared, not paid')).toBeInTheDocument();

    // Paying is asked for with a reason; nothing is paid until someone else approves.
    await userEvent.click(screen.getByRole('button', { name: 'Ask to pay distribution' }));
    const confirm = screen.getByRole('dialog', { name: 'Ask to pay this distribution?' });
    expect(confirm).toHaveTextContent('70,000.00 leaves the fund account on 29 Jun 2024: 63,000.00 to 2 investors and 7,000.00 of tax deducted. The NAV falls by 0.5000 a unit from that date.');
    expect(confirm).toHaveTextContent('Nothing is paid until someone else with the checker or administrator role approves.');
    expect(within(confirm).getByRole('button', { name: 'Send for approval' })).toBeDisabled();
    await userEvent.type(within(confirm).getByLabelText(/^Reason/), 'Approved by the committee');
    await userEvent.click(within(confirm).getByRole('button', { name: 'Send for approval' }));
    expect(await screen.findByText('Sent for approval. It happens when someone else approves it.')).toBeInTheDocument();
    expect(posts(fetchMock).at(-1)).toEqual(['/funds/distributions/8/pay', { reason: 'Approved by the committee' }]);
    expect(await screen.findByText('Payment waiting for approval')).toBeInTheDocument();
    const banner = (await screen.findByText('Waiting for approval: pay a fund distribution')).closest('.wc-banner');
    expect(banner).toHaveTextContent('Reason: Approved by the committee');
    expect(screen.queryByRole('button', { name: 'Ask to pay distribution' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel distribution' })).toBeInTheDocument();

    // The person who asked can take the request back; the distribution is then as it was.
    await userEvent.click(within(banner).getByRole('button', { name: 'Withdraw request' }));
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Withdraw this request?' })).getByRole('button', { name: 'Withdraw request' }));
    expect(await screen.findByText('Request withdrawn')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Ask to pay distribution' })).toBeInTheDocument();
    expect(screen.queryByText('Payment waiting for approval')).not.toBeInTheDocument();
  });
});

describe('investor statement and the account tab', () => {
  const statement = {
    fund: { id: 4, name: 'Sample Growth Fund', unit_precision: 4 }, account: { id: 11, code: 'INV01', name: 'Investor One', owner_name: 'Sample Owner' }, from: '2024-04-01', to: '2024-06-30',
    opening: { date: '2024-03-31', units: '0.0000', value: '0.00' }, closing: { date: '2024-06-30', units: '80000.0000', value: '855600.00' },
    units: { opening: '0.0000', subscribed: '100000.0000', reinvested: '0.0000', transferred_in: '0.0000', redeemed: '0.0000', transferred_out: '20000.0000', closing: '80000.0000' },
    transactions: [
      { id: 1, date: '2024-04-01', kind: 'subscription', amount: '1000000.00', load: '0.00', nav_per_unit: '10.0000', units: '100000.0000', proceeds: null, balance_units: '100000.0000' },
      { id: 2, date: '2024-06-10', kind: 'transfer_out', amount: '217580.00', load: '0.00', nav_per_unit: '10.8790', units: '-20000.0000', proceeds: null, balance_units: '80000.0000' },
    ],
    distributions: [{ id: 8, payment_date: '2024-06-29', record_date: '2024-06-28', kind: 'income', amount_per_unit: '0.5000', units: '80000.0000', gross: '40000.00', tds: '4000.00', net: '36000.00' }],
    fees: [], totals: { subscribed: '1000000.00', redeemed: '0.00', distributions_gross: '40000.00', distributions_tds: '4000.00', distributions_net: '36000.00', fees: '0.00' },
    xirr: '0.52000000', xirr_pct: '52.0000',
  };

  it('shows the capital account for the investor and period chosen and downloads it through the report export', async () => {
    const fetchMock = mockFetch({
      'GET /api/funds/4/summary': summary(), 'GET /api/funds/4/investors': { rows: [{ id: 11, code: 'INV01', name: 'Investor One' }] },
      'GET /api/funds/4/investors/11/statement': statement, 'GET /api/reports/fund-investor-statement/run': { ok: true },
    });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }));
    show('/funds/4?tab=statement');
    await userEvent.click(await screen.findByRole('button', { name: 'Show statement' }));
    expect(screen.getByText('Choose an investor.')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Investor'), '11');
    await userEvent.click(screen.getByRole('button', { name: 'Show statement' }));
    const article = await screen.findByRole('article', { name: 'Capital account statement' });
    expect(within(article).getByText('Closing balance, 30 Jun 2024').closest('tr')).toHaveTextContent('80,000.00008,55,600.00');
    expect(within(article).getByText('52.00% a year')).toBeInTheDocument();
    expect(within(article).getByText('Transfer out').closest('tr')).toHaveTextContent('-20,000.0000');
    expect(within(article).getByText('Income').closest('tr')).toHaveTextContent('36,000.00');
    await userEvent.click(screen.getByRole('button', { name: 'Download PDF' }));
    const call = fetchMock.mock.calls.map(([url]) => String(url)).find((url) => url.includes('/reports/fund-investor-statement/run'));
    expect(call).toContain('fund_id=4');
    expect(call).toContain('account_id=11');
    expect(call).toContain('format=pdf');
  });

  it('adds a units tab for fund investor accounts', async () => {
    mockFetch({
      'GET /api/funds/investor-holdings/11': { rows: [{ fund_id: 4, fund_name: 'Sample Growth Fund', nav_date: '2024-06-29', units: '80000.0000', value: '855600.00', cost: '800000.00', pending_transactions: 1, holdings: [] }] },
      'GET /api/funds/4/investors/11/statement': statement,
    });
    const view = render(<Providers><AccountUnits account={{ id: 11, service_type: 'fund_investor' }} /></Providers>);
    expect(await screen.findByRole('link', { name: 'Sample Growth Fund' })).toHaveAttribute('href', '/funds/4');
    expect(screen.getByText('₹8,00,000')).toHaveAttribute('title', '8,00,000.00');
    expect(screen.getByText('At the NAV of 29 Jun 2024')).toBeInTheDocument();
    expect(screen.getByText('1 unit transaction is pending a NAV.')).toBeInTheDocument();
    expect(await screen.findByRole('article', { name: 'Capital account statement' })).toBeInTheDocument();
    view.unmount();
    render(<Providers><AccountUnits account={{ id: 5, service_type: 'discretionary' }} /></Providers>);
    expect(screen.getByText('This account holds no fund units')).toBeInTheDocument();
  });
});

describe('decimal helpers', () => {
  it('compares decimal strings without floats', () => {
    expect(compareDecimal('525000', '525000.00')).toBe(0);
    expect(compareDecimal('1000', '999.99')).toBe(1);
    expect(compareDecimal('0.5', '0.50001')).toBe(-1);
    expect(compareDecimal('12345678901234567890.1', '12345678901234567890.2')).toBe(-1);
    expect([isPositive('0'), isPositive('0.00'), isPositive('0.01'), isPositive(''), isPositive('abc'), isPositive('12')]).toEqual([false, false, true, false, false, true]);
  });
});
