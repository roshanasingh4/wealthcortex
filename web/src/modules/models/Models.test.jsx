import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { ModelEditor, modelBody } from './Models.jsx';
import { Rebalance, previewBody } from './Rebalance.jsx';
import { gainText } from './RunView.jsx';
import { diffDecimals, lineProblems, sumWeights, totalState, trimWeight } from './weights.js';

afterEach(() => vi.unstubAllGlobals());

const manager = { id: 5, login: 'fm', name: 'Test manager', roles: ['fund_manager'] };

describe('weights', () => {
  it('adds weights exactly', () => {
    expect(sumWeights([{ weight_pct: '33.3333' }, { weight_pct: '66.6667' }])).toBe('100');
    expect(sumWeights([{ weight_pct: '0.1' }, { weight_pct: '0.2' }])).toBe('0.3');
    expect(sumWeights([{ weight_pct: '' }, { weight_pct: 'abc' }, { weight_pct: '40' }])).toBe('40');
    expect(trimWeight('40.000000')).toBe('40');
    expect(diffDecimals('10.0000', '5.5')).toBe('4.5');
    expect(diffDecimals('5', '10.25')).toBe('-5.25');
  });

  it('says how far the total is from 100', () => {
    expect(totalState([{ weight_pct: '60' }, { weight_pct: '40' }])).toEqual({ total: '100', ok: true, message: 'Weights total 100%' });
    expect(totalState([{ weight_pct: '60' }, { weight_pct: '35.5' }])).toEqual({ total: '95.5', ok: false, message: 'Weights total 95.5%: 4.5% short of 100%' });
    expect(totalState([{ weight_pct: '60' }, { weight_pct: '45' }])).toMatchObject({ ok: false, message: 'Weights total 105%: 5% over 100%' });
    expect(totalState([]).ok).toBe(false);
  });

  it('finds incomplete and duplicate lines', () => {
    expect(lineProblems([{ line_kind: 'security', security_id: 1, weight_pct: '50' }, { line_kind: 'cash', weight_pct: '50' }])).toEqual([]);
    expect(lineProblems([
      { line_kind: 'security', security_id: null, weight_pct: '50' }, { line_kind: 'security', security_id: 2, weight_pct: '' },
      { line_kind: 'security', security_id: 2, weight_pct: '10', min_pct: '20', max_pct: '5' },
    ])).toEqual(['Line 1: choose a security', 'Line 2: enter a weight', 'Line 3: already in this version', 'Line 3: the minimum is above the weight', 'Line 3: the maximum is below the weight']);
  });

  it('builds the request body, leaving out an empty cash line', () => {
    const body = modelBody({ code: 'M1', name: 'Model', kind: 'static', strategy_id: 3, benchmark_id: null, notes: '', active: true }, [{
      effective_date: '2026-01-01', note: '', lines: [{ line_kind: 'security', security_id: 7, weight_pct: '100', min_pct: '', max_pct: '' }, { line_kind: 'cash', weight_pct: '0' }],
    }]);
    expect(body).toEqual({
      code: 'M1', name: 'Model', kind: 'static', strategy_id: 3, benchmark_id: null, notes: null, active: true,
      versions: [{ effective_date: '2026-01-01', note: null, lines: [{ line_kind: 'security', security_id: 7, asset_class_id: null, sector: null, weight_pct: '100', min_pct: null, max_pct: null, substitute_security_id: null }] }],
    });
  });

  it('sends the substitute of a security line, and never one for a classification line', () => {
    const body = modelBody({ code: 'M2', name: 'Model', kind: 'dynamic', active: true }, [{
      effective_date: '2026-01-01', note: '', lines: [
        { line_kind: 'security', security_id: 7, substitute_security_id: 9, weight_pct: '60', min_pct: '', max_pct: '' },
        { line_kind: 'asset_class', asset_class_id: 2, substitute_security_id: 9, weight_pct: '40', min_pct: '', max_pct: '' },
      ],
    }]);
    expect(body.versions[0].lines.map((l) => l.substitute_security_id)).toEqual([9, null]);
  });
});

const savedModel = {
  id: 4, code: 'CORE', name: 'Core Equity Model', kind: 'static', strategy_id: 2, strategy_name: 'Core Equity', benchmark_id: null, notes: null, active: true, approval_status: 'approved', updated_by: 9,
  versions: [{
    id: 11, effective_date: '2026-01-01', note: 'Launch', total_pct: '100.000000',
    lines: [
      { id: 1, line_kind: 'security', security_id: 21, security_name: 'Alpha Industries', weight_pct: '60.000000', min_pct: null, max_pct: null },
      { id: 2, line_kind: 'security', security_id: 22, security_name: 'Beta Finance', weight_pct: '35.000000', min_pct: '30.000000', max_pct: '40.000000' },
      { id: 3, line_kind: 'cash', security_id: null, weight_pct: '5.000000', min_pct: null, max_pct: null },
    ],
  }],
  assignments: [{ id: 1, scope_kind: 'strategy', scope_id: 2, scope_label: 'Core Equity', valid_from: '2026-01-01' }],
};

function renderEditor() {
  return render(
    <Providers route="/models/4" user={manager}>
      <Routes>
        <Route path="/models/:id" element={<ModelEditor />} />
      </Routes>
    </Providers>,
  );
}

describe('ModelEditor', () => {
  it('keeps a running total and will not save until the weights total 100', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/models/4': savedModel,
      'PUT /api/models/4': { ...savedModel, approval_status: 'pending' },
    });
    renderEditor();
    const total = await screen.findByTestId('weights-total');
    expect(total).toHaveTextContent('Weights total 100%');
    expect(total).toHaveClass('models-total--ok');
    const save = screen.getByRole('button', { name: 'Save model' });
    expect(save).toBeEnabled();

    const alpha = screen.getByLabelText('Weight for line 1');
    await user.clear(alpha);
    await user.type(alpha, '55');
    expect(total).toHaveTextContent('Weights total 95%: 5% short of 100%');
    expect(total).toHaveClass('models-total--off');
    expect(save).toBeDisabled();
    expect(screen.getByText(/can be saved once the weights of every version total 100%/)).toBeInTheDocument();

    const cash = screen.getByLabelText('Weight for line 3');
    await user.clear(cash);
    await user.type(cash, '10.5');
    expect(total).toHaveTextContent('Weights total 100.5%: 0.5% over 100%');
    await user.clear(cash);
    await user.type(cash, '10');
    expect(total).toHaveTextContent('Weights total 100%');
    expect(save).toBeEnabled();

    await user.click(save);
    expect(await screen.findByText('Model saved. It is waiting for approval')).toBeInTheDocument();
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(put[1].body).versions[0].lines).toEqual([
      { line_kind: 'security', security_id: 21, asset_class_id: null, sector: null, weight_pct: '55', min_pct: null, max_pct: null, substitute_security_id: null },
      { line_kind: 'security', security_id: 22, asset_class_id: null, sector: null, weight_pct: '35', min_pct: '30', max_pct: '40', substitute_security_id: null },
      { line_kind: 'cash', security_id: null, asset_class_id: null, sector: null, weight_pct: '10', min_pct: null, max_pct: null, substitute_security_id: null },
    ]);
  });

  it('starts a new version from the selected one and shows it in the timeline', async () => {
    const user = userEvent.setup();
    mockFetch({ 'GET /api/models/4': savedModel });
    renderEditor();
    await screen.findByTestId('weights-total');
    // the versions live in the selector on the Weights card
    await user.click(screen.getByRole('button', { name: 'From 1 Jan 2026' }));
    let versions = screen.getByRole('menu', { name: 'Versions, newest first' });
    expect(within(versions).getAllByRole('menuitemradio')).toHaveLength(1);
    await user.click(within(versions).getByRole('menuitem', { name: 'New version from this one' }));
    await user.click(screen.getByRole('button', { name: /^(From|New version)/ }));
    versions = screen.getByRole('menu', { name: 'Versions, newest first' });
    expect(within(versions).getAllByRole('menuitemradio')).toHaveLength(2);
    await user.keyboard('{Escape}');
    expect(screen.getByLabelText('Weight for line 1')).toHaveValue('60'); // the copy carries the weights
    expect(screen.getByLabelText('Note')).toHaveValue('Copied from the version of 1 Jan 2026');
    expect(screen.getByText('Core Equity')).toBeInTheDocument(); // the assignment
  });
});

const run = {
  id: 31, kind: 'rebalance', status: 'draft', as_of: '2026-03-31',
  summary: {
    totals: { accounts: 1, total_value: '100000.0000', sell_value: '10000.0000', buy_value: '14900.0000', turnover_pct: '24.9000', cash_before: '10000.0000', cash_after: '5037.7500', trades: 2, skipped: 1 },
    skipped_accounts: [{ account_id: 12, account_code: 'AC02', account_name: 'Other', reason: 'No approved model is assigned to this account' }],
  },
  accounts: [{
    account_id: 11, account_code: 'AC01', account_name: 'Sample', model_name: 'Core Equity Model',
    cash: { current_value: '10000.0000', current_pct: '10.0000', target_pct: '5.0000', post_value: '5037.7500', post_pct: '5.0378' },
    totals: { total_value: '100000.0000', sell_value: '10000.0000', buy_value: '14900.0000', turnover_pct: '24.9000', cash_before: '10000.0000', cash_after: '5037.7500' },
    lines: [
      { id: 101, security_id: 21, security_name: 'Alpha Industries', current_value: '50000.0000', current_pct: '50.000000', target_pct: '40.000000', drift_pct: '10.000000', trade_side: 'sell', trade_qty: '100.000000', trade_value: '10000.0000', post_pct: '40.000000', note: null, skipped_reason: null },
      { id: 102, security_id: 22, security_name: 'Beta Finance', current_value: '40000.0000', current_pct: '40.000000', target_pct: '40.000000', drift_pct: '0.400000', trade_side: null, trade_qty: null, trade_value: null, post_pct: '40.000000', note: null, skipped_reason: 'Drift of 0.4 points is below the threshold of 1' },
      { id: 103, security_id: 23, security_name: 'Gamma Energy', current_value: '0.0000', current_pct: '0.000000', target_pct: '15.000000', drift_pct: '-15.000000', trade_side: 'buy', trade_qty: '298.000000', trade_value: '14900.0000', post_pct: '14.900000', note: 'Scaled down to the cash available', skipped_reason: null },
    ],
  }],
};

describe('Rebalance', () => {
  it('builds the preview request from the coverage and only the options that were set', () => {
    const coverage = { scope_kind: 'strategy', scope_id: 2, as_of: null };
    expect(previewBody(coverage, { cash: 'to_model', cash_pct: '7', drift_threshold: '', min_trade_value: '5000', min_trade_pct: '', not_in_model: 'hold', include_accounts_with_open_orders: false }, null)).toEqual({
      scope_kind: 'strategy', scope_id: 2, as_of: undefined, model_id: undefined, options: { cash: 'to_model', min_trade_value: '5000', not_in_model: 'hold', include_accounts_with_open_orders: false },
    });
    expect(previewBody(coverage, { cash: 'specified_pct', cash_pct: '7' }, 4).options).toEqual({ cash: 'specified_pct', cash_pct: '7' });
  });

  it('sends the cash floor, the relative band, the unit minimum and what to do with weight that cannot be bought', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({ 'POST /api/rebalance/preview': [201, run] });
    render(<Providers route="/rebalance" user={manager}><Rebalance /></Providers>);
    await user.type(screen.getByLabelText(/^Ignore drift within/), '10');
    await user.type(screen.getByLabelText(/^Keep at least this much cash/), '25000');
    await user.type(screen.getByLabelText(/^Smallest trade \(units\)/), '5');
    await user.click(screen.getByRole('checkbox', { name: /Avoid short-term gains/ }));
    await user.click(screen.getByRole('button', { name: 'Preview rebalance' }));
    await screen.findByText('Preview ready: 2 trades proposed');
    const preview = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/rebalance/preview'));
    expect(JSON.parse(preview[1].body).options).toMatchObject({ drift_threshold_rel: '10', min_cash_amount: '25000', min_trade_units: '5', restricted_weight: 'cash', avoid_short_term_gains: true });
  });

  it('shows the gains each sale would realise, by term', async () => {
    const user = userEvent.setup();
    const taxed = {
      ...run,
      summary: { ...run.summary, totals: { ...run.summary.totals, est_gain_short: '1040.0000', est_gain_long: '2080.0000' } },
      accounts: [{
        ...run.accounts[0],
        totals: { ...run.accounts[0].totals, est_gain_short: '1040.0000', est_gain_long: '2080.0000' },
        lines: run.accounts[0].lines.map((l) => (l.trade_side === 'sell' ? { ...l, est_gain_short: '1040.0000', est_gain_long: '2080.0000' } : l)),
      }],
    };
    mockFetch({ 'POST /api/rebalance/preview': [201, taxed] });
    render(<Providers route="/rebalance" user={manager}><Rebalance /></Providers>);
    await user.click(screen.getByRole('button', { name: 'Preview rebalance' }));
    await screen.findByText('Preview ready: 2 trades proposed');
    expect(screen.getByText('Short-term gains')).toBeInTheDocument();
    const table = screen.getByRole('region', { name: 'Proposal for AC01' });
    const alpha = within(table).getByText('Alpha Industries').closest('tr');
    expect(within(alpha).getByText(/short term, .* long term/)).toBeInTheDocument();
    expect(gainText('0.0000', '0.0000')).toBeNull();
    expect(gainText('-200.0000', null)).toMatch(/short term$/);
  });

  it('previews, lets lines be left out, and creates orders from the lines kept', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'POST /api/rebalance/preview': [201, run],
      'POST /api/rebalance/runs/31/create-orders': [201, { orders: [{ id: 501, has_errors: false }], batch_id: 9, run: { ...run, status: 'orders_created' } }],
    });
    render(<Providers route="/rebalance" user={manager}><Rebalance /></Providers>);
    expect(screen.getAllByText('All clients').length).toBeGreaterThan(0);
    await user.type(screen.getByLabelText(/^Ignore drift below/), '1');
    await user.click(screen.getByRole('button', { name: 'Preview rebalance' }));

    expect(await screen.findByText('Preview ready: 2 trades proposed')).toBeInTheDocument();
    const preview = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/rebalance/preview'));
    expect(JSON.parse(preview[1].body)).toEqual({ scope_kind: 'firm', options: { cash: 'to_model', drift_threshold: '1', not_in_model: 'sell', restricted_weight: 'cash', include_accounts_with_open_orders: false, avoid_short_term_gains: false } });

    const table = screen.getByRole('region', { name: 'Proposal for AC01' });
    const alpha = within(table).getByText('Alpha Industries').closest('tr');
    expect(within(alpha).getByText('Sell 100')).toBeInTheDocument();
    expect(within(alpha).getByText('50.00%')).toBeInTheDocument();
    expect(within(alpha).getByText('+10.00%')).toBeInTheDocument();
    const beta = within(table).getByText('Beta Finance').closest('tr');
    expect(within(beta).getByText('Skipped')).toBeInTheDocument();
    expect(within(beta).getByText('Drift of 0.4 points is below the threshold of 1')).toBeInTheDocument();
    expect(beta).toHaveClass('models-row--skipped');
    const gamma = within(table).getByText('Gamma Energy').closest('tr');
    expect(within(gamma).getByText('Buy 298')).toBeInTheDocument();
    expect(within(gamma).getByText('Scaled down to the cash available')).toBeInTheDocument();
    expect(within(gamma).getByText('14.90%')).toBeInTheDocument();
    const cashRow = within(table).getByText('Cash').closest('tr');
    expect(within(cashRow).getByText('+5.00%')).toBeInTheDocument();
    expect(screen.getByText(/AC02 Other is left out: No approved model is assigned to this account/)).toBeInTheDocument();
    expect(screen.getByText('24.90%')).toBeInTheDocument(); // turnover

    // leave the buy out, then create orders for what is kept
    await user.click(within(gamma).getByRole('checkbox', { name: 'Include Gamma Energy' }));
    expect(screen.getByText('1 of 2 trades left out')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create orders (1)' }));
    expect(await screen.findByText('1 order created')).toBeInTheDocument();
    const create = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/create-orders'));
    expect(JSON.parse(create[1].body)).toEqual({ proposal_ids: [101] });
    expect(screen.getByText(/1 order was created as drafts/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the order book' })).toHaveAttribute('href', '/orders');
    expect(screen.queryByRole('button', { name: /Create orders/ })).not.toBeInTheDocument();
  });
});
