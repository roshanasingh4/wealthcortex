import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { StatementView } from './InvestorStatement.jsx';
import { UnitHolders } from './UnitHolders.jsx';
import { UnitTransactions } from './UnitTransactions.jsx';
import { afterCutoff, formatUnits, isTime, shortTime } from './util.js';

afterEach(() => vi.unstubAllGlobals());

const fund = { id: 4, name: 'Sample Value Fund', unit_precision: 4, classes_enabled: false, launch_date: '2025-04-01', dealing_cutoff_time: '15:00:00', min_holding: '200000.0000' };
const investors = { rows: [{ id: 11, code: 'INV01', name: 'Investor One' }] };
const posts = (fetchMock) => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => [String(url).split('/api')[1], JSON.parse(init.body ?? 'null')]);

describe('dealing cut-off helpers', () => {
  it('reads times of day and compares them with the cut-off', () => {
    expect(isTime('14:30')).toBe(true);
    expect(isTime('24:00')).toBe(false);
    expect(isTime('3 pm')).toBe(false);
    expect(shortTime('15:00:00')).toBe('15:00');
    expect(afterCutoff(fund, '14:59')).toBe(false);
    expect(afterCutoff(fund, '15:00')).toBe(false); // at the cut-off is in time
    expect(afterCutoff(fund, '15:01')).toBe(true);
    expect(afterCutoff({ dealing_cutoff_time: null }, '23:00')).toBe(false);
    expect(afterCutoff(fund, '')).toBe(false);
  });

  it('shows units to the decimals of the fund', () => {
    expect(formatUnits('190476.190500')).toBe('1,90,476.1905');
    expect(formatUnits('190476.190476', 6)).toBe('1,90,476.190476');
    expect(formatUnits('190476.19', 2)).toBe('1,90,476.19');
  });
});

describe('unit transactions of a fund with a dealing cut-off', () => {
  const pending = { id: 31, fund_id: 4, investor_account_id: 11, investor_code: 'INV01', investor_name: 'Investor One', class_code: null, date: '2025-04-01', kind: 'subscription', amount: '2000000.0000',
    nav_per_unit: null, units: null, requested_units: null, proceeds: null, status: 'pending', received_time: '15:30:00', dealing_date: '2025-04-02' };

  it('asks when the instruction was received, warns when it is late, and sends the time', async () => {
    let rows = [];
    const fetchMock = mockFetch({
      'GET /api/funds/4/unit-transactions': () => ({ rows }), 'GET /api/funds/4/investors': investors,
      'POST /api/funds/4/subscribe': () => { rows = [pending]; return [201, pending]; },
    });
    render(<Providers><UnitTransactions fund={fund} classes={[]} navDate="2025-04-01" /></Providers>);
    await userEvent.click(await screen.findByRole('button', { name: 'Record subscription' }));
    const dialog = screen.getByRole('dialog', { name: 'Record subscription' });
    expect(within(dialog).getByText(/The cut-off is 15:00\. Later than that is dealt at the NAV of the next day/)).toBeInTheDocument();
    await userEvent.selectOptions(within(dialog).getByLabelText(/^Investor/), '11');
    await userEvent.type(within(dialog).getByLabelText(/^Amount/), '2000000');
    await userEvent.type(within(dialog).getByLabelText(/^Time received/), '3pm');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Record subscription' }));
    expect(within(dialog).getByText('Enter the time as hours and minutes, like 14:30.')).toBeInTheDocument();
    expect(posts(fetchMock)).toEqual([]);
    await userEvent.clear(within(dialog).getByLabelText(/^Time received/));
    await userEvent.type(within(dialog).getByLabelText(/^Time received/), '15:30');
    expect(within(dialog).getByText('After the 15:00 cut-off: it is dealt at the NAV of the next day, not of this date')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Record subscription' }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(posts(fetchMock)[0][1]).toMatchObject({ investor_account_id: 11, amount: '2000000', received_time: '15:30' });
    const row = (await screen.findByText('Pending NAV', { selector: '.wc-status' })).closest('tr');
    expect(within(row).getByText(/Received after the cut-off: dealt from 2 Apr 2025/)).toBeInTheDocument();
  });

  it('does not ask for a time when the fund has no cut-off', async () => {
    mockFetch({ 'GET /api/funds/4/unit-transactions': { rows: [] }, 'GET /api/funds/4/investors': investors });
    render(<Providers><UnitTransactions fund={{ ...fund, dealing_cutoff_time: null }} classes={[]} navDate="2025-04-01" /></Providers>);
    await userEvent.click(await screen.findByRole('button', { name: 'Record redemption' }));
    expect(within(screen.getByRole('dialog', { name: 'Record redemption' })).queryByLabelText(/^Time received/)).not.toBeInTheDocument();
  });

  it('shows the minimum-holding rule from the server against the units', async () => {
    mockFetch({
      'GET /api/funds/4/unit-transactions': { rows: [] }, 'GET /api/funds/4/investors': investors,
      'POST /api/funds/4/redeem': [422, { error: { code: 'business_rule', message: 'This would leave INV01 holding about 1,05,000.00, less than the minimum holding of 2,00,000.00. Redeem less, or redeem all 100000.0000 units instead', details: [{ path: 'units', message: 'Would leave less than 2,00,000.00' }] } }],
    });
    render(<Providers><UnitTransactions fund={fund} classes={[]} navDate="2025-04-01" /></Providers>);
    await userEvent.click(await screen.findByRole('button', { name: 'Record redemption' }));
    const dialog = screen.getByRole('dialog', { name: 'Record redemption' });
    await userEvent.selectOptions(within(dialog).getByLabelText(/^Investor/), '11');
    await userEvent.type(within(dialog).getByLabelText(/^Units/), '90000');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Record redemption' }));
    expect(await within(dialog).findByText('Would leave less than 2,00,000.00')).toBeInTheDocument();
    expect(within(dialog).getByText(/redeem all 100000.0000 units instead/)).toBeInTheDocument();
  });
});

describe('investor statement', () => {
  const statement = {
    fund: { id: 4, name: 'Sample Value Fund', unit_precision: 4 }, account: { id: 11, code: 'INV01', name: 'Investor One', owner_name: 'Sample Owner' }, from: '2025-04-01', to: '2025-04-30',
    opening: { date: '2025-03-31', units: '0.0000', value: '0.00' }, closing: { date: '2025-04-30', units: '50000.0000', value: '533605.00' },
    costs: { opening: '0.00', closing: '500000.00', unrealised_gain: '33605.00' },
    commitment: { committed: '5000000.00', called: '1000000.00', received: '600000.00', undrawn: '4000000.00', outstanding: '400000.00', overdue: '400000.00', pct_drawn: '20.0000' },
    units: { opening: '0.0000', subscribed: '100000.0000', reinvested: '0.0000', transferred_in: '0.0000', redeemed: '50000.0000', transferred_out: '0.0000', closing: '50000.0000' },
    transactions: [
      { id: 1, date: '2025-04-01', kind: 'subscription', amount: '1000000.00', load: '0.00', nav_per_unit: '10.0000', units: '100000.0000', proceeds: null, cost: null, gain: null, balance_units: '100000.0000' },
      { id: 2, date: '2025-04-04', kind: 'redemption', amount: '533605.00', load: '0.00', nav_per_unit: '10.6721', units: '-50000.0000', proceeds: '533605.00', cost: '500000.00', gain: '33605.00', balance_units: '50000.0000' },
    ],
    distributions: [], fees: [],
    totals: { subscribed: '1000000.00', redeemed: '533605.00', distributions_gross: '0.00', distributions_tds: '0.00', distributions_net: '0.00', fees: '0.00', realised_gain: '33605.00' },
    xirr: null, xirr_pct: null,
  };

  it('shows cost, gain realised and not realised, and the commitment with what is still undrawn', async () => {
    mockFetch({ 'GET /api/funds/4/investors/11/statement': statement });
    render(<Providers><StatementView fundId={4} accountId={11} from="2025-04-01" to="2025-04-30" /></Providers>);
    const article = await screen.findByRole('article', { name: 'Capital account statement' });
    expect(within(article).getByText('Redemption').closest('tr')).toHaveTextContent('33,605.00');
    const cost = within(article).getByRole('heading', { name: 'Cost and gain' }).closest('section');
    expect(within(cost).getByText('Cost of the units held on 30 Apr 2025').parentElement).toHaveTextContent('5,00,000.00');
    expect(within(cost).getByText('Gain realised on redemptions in the period').parentElement).toHaveTextContent('33,605.00');
    const commitment = within(article).getByRole('heading', { name: 'Commitment' }).closest('section');
    expect(within(commitment).getByText('Undrawn commitment').parentElement).toHaveTextContent('40,00,000.00');
    expect(within(commitment).getByText('Of which overdue').parentElement).toHaveTextContent('4,00,000.00');
  });

  it('leaves the commitment out for an investor without one', async () => {
    mockFetch({ 'GET /api/funds/4/investors/11/statement': { ...statement, commitment: null } });
    render(<Providers><StatementView fundId={4} accountId={11} from="2025-04-01" to="2025-04-30" /></Providers>);
    const article = await screen.findByRole('article', { name: 'Capital account statement' });
    expect(within(article).queryByRole('heading', { name: 'Commitment' })).not.toBeInTheDocument();
  });
});

describe('unit holder register', () => {
  const row = { investor_account_id: 11, investor_code: 'INV01', investor_name: 'Investor One', fund_class_id: null, class_code: null, units: '57142.8571', cost: '600000.00', nav_per_unit: '10.5000', value: '600000.00', gain: '0.00', pct_of_fund: '100.0000' };
  const totals = { units: '57142.8571', cost: '600000.00', value: '600000.00', gain: '0.00', pct_of_fund: '100.0000', investors: 1 };

  it('shows commitment columns for a fund that has commitments', async () => {
    mockFetch({ 'GET /api/funds/4/register': {
      as_of: '2025-04-30', nav_date: '2025-04-12', has_commitments: true, commitment_totals: { committed: '5000000.00', called: '1000000.00', received: '600000.00', undrawn: '4000000.00' },
      rows: [{ ...row, committed: '5000000.00', called: '1000000.00', received: '600000.00', undrawn: '4000000.00' }], totals,
    } });
    render(<Providers><UnitHolders fund={fund} /></Providers>);
    const line = (await screen.findByText('Investor One')).closest('tr');
    expect(screen.getByRole('columnheader', { name: /Undrawn/ })).toBeInTheDocument();
    expect(within(line).getByText('40,00,000.00')).toBeInTheDocument();
  });

  it('leaves them out otherwise', async () => {
    mockFetch({ 'GET /api/funds/4/register': { as_of: '2025-04-30', nav_date: '2025-04-12', has_commitments: false, commitment_totals: null, rows: [row], totals } });
    render(<Providers><UnitHolders fund={fund} /></Providers>);
    await screen.findByText('Investor One');
    expect(screen.queryByRole('columnheader', { name: /Undrawn/ })).not.toBeInTheDocument();
  });
});
