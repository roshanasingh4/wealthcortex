import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { detailLines, formatStepDuration, Processing, REFRESH_MS } from './Processing.jsx';

const STEPS = [
  ['apply_due_corporate_actions', 'Apply due corporate actions', 'start_of_day'], ['accrue_income', 'Accrue income', 'start_of_day'],
  ['debt_maturities', 'Redeem matured debt and deposits', 'start_of_day'], ['expire_derivatives', 'Close out expired derivatives', 'start_of_day'],
  ['verify_prices', 'Verify prices', 'end_of_day'], ['value_portfolios', 'Value portfolios', 'end_of_day'],
  ['compute_performance', 'Compute performance', 'end_of_day'], ['advance_processing_date', 'Advance the processing date', 'end_of_day'],
  // Steps that belong to other modules; kept after the original eight so the indexes used below stay put.
  ['generate_plan_orders', 'Create orders for systematic plans', 'start_of_day'], ['accrue_fees', 'Accrue management fees', 'end_of_day'],
  ['review_constraints', 'Review investment constraints', 'end_of_day'], ['evaluate_alerts', 'Evaluate alert rules', 'end_of_day'],
];
const blank = () => STEPS.map(([step, label, phase]) => ({ step, label, phase, status: 'pending', started_at: null, finished_at: null, duration_ms: null, summary: null, error: null }));
const missing = [
  { security_id: 5, security_code: 'QUARTZ', security_name: 'Quartz Unlisted', last_price_date: null, days_stale: null },
  { security_id: 6, security_code: 'RIVER', security_name: 'River Logistics', last_price_date: '2025-03-20', days_stale: 13 },
  { security_id: 7, security_code: 'SLATE', security_name: 'Slate Cement', last_price_date: '2025-03-24', days_stale: 9 },
];
function ran() {
  const s = blank();
  const set = (i, o) => Object.assign(s[i], { status: 'done', duration_ms: 400, ...o });
  set(0, { summary: { actions: 1, text: '1 corporate action due, 2 accounts applied' } });
  set(1, { summary: { text: '3 interest accruals, 0 dividend receivables' }, duration_ms: 42000 });
  set(2, { summary: { text: 'Nothing matured' } });
  set(3, { summary: { text: 'Nothing expired' } });
  set(4, { summary: { missing: 3, warnings: missing, text: '3 prices missing' } });
  set(5, { summary: { accounts: 42, text: '42 accounts valued' }, duration_ms: 185000 });
  set(6, { status: 'skipped', summary: { skipped: true, text: 'The performance module is not installed, so no returns were computed' } });
  set(7, { summary: { text: 'Processing date is now 2025-04-02' } });
  set(8, { summary: { plans: 1, orders: 1, text: '1 draft order created for 1 plan, 1 plan could not be ordered', warnings: [{ plan_id: 9, reason: 'The account is closed' }] } });
  set(9, { summary: { text: '1,254.79 accrued for 12 accounts' } });
  set(10, { summary: { text: '42 accounts reviewed: 1 breach opened, 0 continuing, 2 resolved' } });
  set(11, { summary: { text: '3 rules evaluated, 2 new alerts, 1 rule could not be evaluated', warnings: [{ rule_id: 4, rule_name: 'Low cash', reason: 'Bad condition' }] } });
  return s;
}
const statusBody = (steps, o = {}) => ({ date: '2025-04-02', status: 'not_run', is_business_day: true, holiday: null, processing_date: '2025-04-01', next_date: '2025-04-02', running: false, steps, ...o });
const calendarBody = {
  from: '2025-03-28', to: '2025-04-06', processing_date: '2025-04-01',
  days: [
    { date: '2025-03-28', weekend: false, holiday: null, business_day: true, status: 'done' },
    { date: '2025-03-29', weekend: true, holiday: null, business_day: false, status: 'not_run' },
    { date: '2025-03-30', weekend: true, holiday: null, business_day: false, status: 'not_run' },
    { date: '2025-03-31', weekend: false, holiday: 'Sample holiday', business_day: false, status: 'not_run' },
    { date: '2025-04-01', weekend: false, holiday: null, business_day: true, status: 'failed' },
    { date: '2025-04-02', weekend: false, holiday: null, business_day: true, status: 'not_run' },
  ],
};

function setup(extra = {}) {
  const state = { steps: blank(), status: {} };
  const fetchMock = mockFetch({
    'GET /api/processing/status': (url) => {
      const asked = new URL(url, 'http://test').searchParams.get('date');
      return statusBody(state.steps, { ...(asked ? { date: asked } : {}), ...state.status });
    },
    'GET /api/processing/calendar': calendarBody,
    ...extra,
  });
  return { state, fetchMock };
}
const show = (user) => render(<Providers route="/processing" user={user}><Processing /></Providers>);
const posts = (fetchMock, path) => fetchMock.mock.calls.filter(([url, init]) => init?.method === 'POST' && String(url).endsWith(path)).map(([, init]) => JSON.parse(init.body));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('helpers', () => {
  it('formats a step duration', () => {
    expect(formatStepDuration(400)).toBe('0.4 s');
    expect(formatStepDuration(42000)).toBe('42 s');
    expect(formatStepDuration(185000)).toBe('3 min 05 s');
    expect(formatStepDuration(null)).toBe('—');
  });

  it('turns warnings and per-account errors into lines', () => {
    expect(detailLines({ warnings: missing.slice(0, 2) })).toEqual(['QUARTZ Quartz Unlisted: no price at all', 'RIVER River Logistics: last price 20 Mar 2025']);
    expect(detailLines({ items: [{ corporate_action_id: 7, errors: [{ account_id: 3, error: 'Account AC003 is suspended' }] }] })).toEqual(['Corporate action 7, account 3: Account AC003 is suspended']);
    // The orders and alerts steps warn about a plan or a rule, not a security.
    expect(detailLines({ warnings: [{ plan_id: 9, reason: 'The account is closed' }, { rule_id: 4, rule_name: 'Low cash', reason: 'Bad condition' }] }))
      .toEqual(['Systematic plan 9: The account is closed', 'Alert rule Low cash: Bad condition']);
    expect(detailLines(null)).toEqual([]);
  });
});

describe('Processing', () => {
  it('opens on the day after the processing date with nothing run', async () => {
    setup();
    show();
    expect(await screen.findByText('Apply due corporate actions')).toBeInTheDocument();
    expect(screen.getByLabelText('Business date')).toHaveValue('2025-04-02');
    expect(screen.getByText(/Processed up to 1 Apr 2025/)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Start of day' })).toBeInTheDocument();
    const end = screen.getByRole('region', { name: 'End of day' });
    expect(within(end).getByText('Verify prices')).toBeInTheDocument();
    expect(within(end).getByText('Advance the processing date')).toBeInTheDocument();
    // The steps of the fees, orders, constraints and alerts modules are listed in plain words in their phase.
    expect(within(screen.getByRole('region', { name: 'Start of day' })).getByText('Create orders for systematic plans')).toBeInTheDocument();
    for (const label of ['Accrue management fees', 'Review investment constraints', 'Evaluate alert rules']) expect(within(end).getByText(label)).toBeInTheDocument();
    expect(screen.getAllByText('Not run')).toHaveLength(12);
    expect(screen.getByText('0 of 12 steps finished')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Run step: / })).toHaveLength(12);
  });

  it('runs the day and shows each step with its status, duration and summary', async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = setup({
      'POST /api/processing/run': () => {
        state.steps = ran();
        state.status = { status: 'done', processing_date: '2025-04-02', next_date: '2025-04-03' };
        return { date: '2025-04-02', status: 'done', failed_step: null, error: null, job_run_id: 9, steps: [] };
      },
    });
    show();
    await screen.findByText('Apply due corporate actions');
    await user.click(screen.getByRole('button', { name: 'Run day' }));
    expect(await screen.findByText('2 Apr 2025 processed')).toBeInTheDocument();
    expect(posts(fetchMock, '/processing/run')).toEqual([{ date: '2025-04-02' }]);

    const valued = (await screen.findByText('42 accounts valued')).closest('li');
    expect(within(valued).getByText('Done')).toBeInTheDocument();
    expect(within(valued).getByText('3 min 05 s')).toBeInTheDocument();
    expect(within(screen.getByText('Accrue income').closest('li')).getByText('42 s')).toBeInTheDocument();
    const performance = screen.getByText('Compute performance').closest('li');
    expect(within(performance).getByText('Skipped')).toBeInTheDocument();
    expect(within(performance).getByText(/performance module is not installed/)).toBeInTheDocument();
    expect(screen.getByText('12 of 12 steps finished')).toBeInTheDocument();
    expect(within(screen.getByText('Accrue management fees').closest('li')).getByText('1,254.79 accrued for 12 accounts')).toBeInTheDocument();
    expect(within(screen.getByText('Review investment constraints').closest('li')).getByText(/1 breach opened/)).toBeInTheDocument();
    const plans = screen.getByText('Create orders for systematic plans').closest('li');
    await user.click(within(plans).getByRole('button', { name: '1 detail' }));
    expect(within(plans).getByText('Systematic plan 9: The account is closed')).toBeInTheDocument();
    // The page stays on the day it ran, and offers the way to the next one.
    expect(screen.getByLabelText('Business date')).toHaveValue('2025-04-02');
    expect(screen.getByRole('button', { name: 'Go to the next day to process' })).toBeInTheDocument();

    // "3 prices missing" expands to the securities.
    const prices = screen.getByText('3 prices missing').closest('li');
    expect(within(prices).queryByText(/Quartz Unlisted/)).not.toBeInTheDocument();
    const toggle = within(prices).getByRole('button', { name: '3 details' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(prices).getByText('QUARTZ Quartz Unlisted: no price at all')).toBeInTheDocument();
    expect(within(prices).getByText('RIVER River Logistics: last price 20 Mar 2025')).toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(prices).queryByText(/Quartz Unlisted/)).not.toBeInTheDocument();
  });

  it('shows a failed step with its error and reruns it alone', async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = setup({
      'POST /api/processing/steps/apply_due_corporate_actions/run': () => {
        state.steps[0] = { ...state.steps[0], status: 'done', error: null, summary: { text: '1 corporate action due, 1 account applied' } };
        return { step: 'apply_due_corporate_actions', status: 'done', summary: state.steps[0].summary, error: null };
      },
    });
    state.steps[0] = { ...state.steps[0], status: 'failed', duration_ms: 300, error: '1 account could not be applied. Open the corporate action to see why, fix it and rerun this step',
      summary: { text: '1 corporate action due, 1 account applied, 1 failed', items: [{ corporate_action_id: 7, errors: [{ account_id: 3, error: 'Account AC003 is suspended; only active accounts can transact' }] }] } };
    state.status = { status: 'failed' };
    show();
    const row = (await screen.findByText('Apply due corporate actions')).closest('li');
    expect(within(row).getByText('Failed')).toBeInTheDocument();
    expect(within(row).getByText(/1 account could not be applied/)).toBeInTheDocument();
    await user.click(within(row).getByRole('button', { name: '1 detail' }));
    expect(within(row).getByText('Corporate action 7, account 3: Account AC003 is suspended; only active accounts can transact')).toBeInTheDocument();
    // The steps after the failure did not run.
    expect(within(screen.getByText('Accrue income').closest('li')).getByText('Not run')).toBeInTheDocument();

    await user.click(within(row).getByRole('button', { name: 'Rerun step: Apply due corporate actions' }));
    expect(await screen.findByText('Apply due corporate actions: done')).toBeInTheDocument();
    expect(posts(fetchMock, '/processing/steps/apply_due_corporate_actions/run')).toEqual([{ date: '2025-04-02' }]);
    expect(await within(row).findByText('Done')).toBeInTheDocument();
    expect(within(row).queryByText(/could not be applied/)).not.toBeInTheDocument();
  });

  it('runs a range of days from a dialog', async () => {
    const user = userEvent.setup();
    const { fetchMock } = setup({
      'POST /api/processing/run-range': { from: '2025-04-02', to: '2025-04-04', status: 'done', job_run_id: 4, days: [{ date: '2025-04-02', status: 'done' }, { date: '2025-04-03', status: 'done' }, { date: '2025-04-04', status: 'done' }] },
    });
    show();
    await screen.findByText('Apply due corporate actions');
    await user.click(screen.getByRole('button', { name: 'More ways to run' }));
    await user.click(screen.getByRole('menuitem', { name: 'Run a range of days…' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('From')).toHaveValue('2025-04-02');
    await user.clear(within(dialog).getByLabelText('To'));
    await user.type(within(dialog).getByLabelText('To'), '2025-04-04');
    await user.click(within(dialog).getByRole('button', { name: 'Run these days' }));
    expect(await screen.findByText('3 days processed')).toBeInTheDocument();
    expect(posts(fetchMock, '/processing/run-range')).toEqual([{ from: '2025-04-02', to: '2025-04-04' }]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows recent days in a strip and switches the date when one is picked', async () => {
    const user = userEvent.setup();
    const { state } = setup();
    show();
    const strip = await screen.findByRole('navigation', { name: 'Recent days' });
    expect(within(strip).getAllByRole('button')).toHaveLength(6);
    expect(within(strip).getByRole('button', { name: '28 Mar 2025, processed' })).toBeInTheDocument();
    expect(within(strip).getByRole('button', { name: '29 Mar 2025, weekend' })).toBeInTheDocument();
    expect(within(strip).getByRole('button', { name: '31 Mar 2025, Sample holiday' })).toBeInTheDocument();
    expect(within(strip).getByRole('button', { name: '2 Apr 2025, not run' })).toHaveAttribute('aria-current', 'date');

    state.status = { status: 'failed', is_business_day: true };
    await user.click(within(strip).getByRole('button', { name: '1 Apr 2025, failed' }));
    expect(screen.getByLabelText('Business date')).toHaveValue('2025-04-01');
    state.status = { is_business_day: false, holiday: 'Sample holiday' };
    await user.click(within(screen.getByRole('navigation', { name: 'Recent days' })).getByRole('button', { name: '31 Mar 2025, Sample holiday' }));
    expect(await screen.findByText(/31 Mar 2025 is a holiday \(Sample holiday\)/)).toBeInTheDocument();
  });

  it('keeps refreshing while a run is in progress', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state, fetchMock } = setup();
    state.status = { running: true, status: 'running' };
    state.steps[0] = { ...state.steps[0], status: 'running' };
    show();
    expect(await screen.findByText('Running. This page refreshes every 2 seconds.')).toBeInTheDocument();
    expect(within(screen.getByText('Apply due corporate actions').closest('li')).getByText('Running')).toBeInTheDocument();
    const calls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/processing/status')).length;
    const before = calls();

    state.status = { running: false, status: 'done' };
    state.steps = ran();
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_MS + 50); });
    expect(calls()).toBe(before + 1);
    expect(await screen.findByText('42 accounts valued')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_MS * 3); });
    expect(calls()).toBe(before + 1);
  });

  it('a viewer sees the checklist without any run buttons', async () => {
    setup();
    show({ id: 9, login: 'view', name: 'Test viewer', roles: ['viewer'] });
    expect(await screen.findByText('Verify prices')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run day' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /step/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More ways to run' })).not.toBeInTheDocument();
  });
});
