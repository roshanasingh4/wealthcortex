import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { detailLines, Processing } from './Processing.jsx';

const step = (name, label, phase, o = {}) => ({ step: name, label, phase, status: 'done', started_at: null, finished_at: null, duration_ms: 400, summary: { text: 'Done' }, error: null, ...o });
const statusBody = {
  date: '2025-04-08', status: 'failed', is_business_day: true, holiday: null, processing_date: '2025-04-07', next_date: '2025-04-08', closed: false, running: false,
  steps: [
    step('accrue_income', 'Accrue income', 'start_of_day'),
    step('advance_processing_date', 'Advance the processing date', 'end_of_day', {
      status: 'failed', error: 'The day cannot be closed: 2 import batches are waiting to be approved or posted. Clear them and rerun this step',
      summary: { warnings: [{ label: 'Import batches', reason: '2 import batches are waiting to be approved or posted' }] },
    }),
  ],
};
const checks = [
  { key: 'unprocessed_days', title: 'Earlier business days', mode: 'warn', count: 0, status: 'ok', text: 'Every earlier business day is closed', link: '/processing' },
  { key: 'pending_imports', title: 'Import batches', mode: 'block', count: 2, status: 'blocked', text: '2 import batches are waiting to be approved or posted', link: '/imports/batches' },
  { key: 'unposted_deals', title: 'Deals', mode: 'warn', count: 1, status: 'warning', text: '1 deal dated on or before this day is not posted', link: '/orders' },
  { key: 'open_recon_breaks', title: 'Reconciliation breaks', mode: 'off', count: null, status: 'off', text: 'Not checked', link: '/reconciliation' },
];
const late = {
  processing_date: '2025-04-07', needs_recalculation: true, earliest_date: '2025-04-03', entry_count: 2, account_count: 1,
  dates: [{ date: '2025-04-03', entries: 2 }, { date: '2025-04-04', entries: 2 }, { date: '2025-04-07', entries: 2 }],
  entries: [
    { id: 41, trade_date: '2025-04-03', account_id: 3, account_code: 'AC003', account_name: 'Sample Growth', type_code: 'DEPOSIT', type_name: 'Deposit', net_amount: '5000.0000', source: 'manual', reversal: false, entered_at: '2025-04-08T05:00:00Z', entered_by: 'Test operator' },
    { id: 42, trade_date: '2025-04-03', account_id: 3, account_code: 'AC003', account_name: 'Sample Growth', type_code: 'DEPOSIT', type_name: 'Deposit', net_amount: '-5000.0000', source: 'manual', reversal: true, entered_at: '2025-04-08T05:10:00Z', entered_by: null },
  ],
};
const jobs = [
  { id: 12, job: 'daily_processing', label: 'Day', business_date: '2025-04-08', params: { date: '2025-04-08' }, status: 'failed', stalled: false, started_at: '2025-04-08T04:00:00Z', finished_at: '2025-04-08T04:00:42Z', duration_ms: 42000, summary: { text: '2025-04-08 stopped at advance_processing_date' }, error: 'The day cannot be closed: 2 import batches are waiting', started_by: 'Test operator', retry_of: null, retried_by: null, can_retry: true },
  { id: 11, job: 'daily_processing_range', label: 'Range of days', business_date: '2025-04-07', params: { from: '2025-04-04', to: '2025-04-07' }, status: 'done', stalled: false, started_at: '2025-04-07T04:00:00Z', finished_at: '2025-04-07T04:03:05Z', duration_ms: 185000, summary: { text: '2 days processed' }, error: null, started_by: null, retry_of: 9, retried_by: null, can_retry: false },
];
const reopens = [{ id: 1, business_date: '2025-04-04', previous_processing_date: '2025-04-07', new_processing_date: '2025-04-03', reason: 'Prices were loaded from the wrong file', reopened_at: '2025-04-07T03:00:00Z', requested_by_name: 'Test admin', reopened_by_name: 'Test checker' }];

function setup(extra = {}) {
  return mockFetch({
    'GET /api/processing/status': statusBody,
    'GET /api/processing/calendar': { from: '2025-04-01', to: '2025-04-10', processing_date: '2025-04-07', days: [] },
    'GET /api/processing/close-checks': { date: '2025-04-08', checks },
    'GET /api/processing/backdated': late,
    'GET /api/processing/jobs': { rows: jobs, total: 2 },
    'GET /api/processing/reopens': { rows: reopens },
    ...extra,
  });
}
const show = (user) => render(<Providers route="/processing" user={user}><Processing /></Providers>);
const posts = (fetchMock, path) => fetchMock.mock.calls.filter(([url, init]) => init?.method === 'POST' && String(url).endsWith(path)).map(([, init]) => (init.body ? JSON.parse(init.body) : null));
const admin = { id: 1, login: 'admin', name: 'Test admin', roles: ['admin'] };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the close of a day', () => {
  it('a close check that found something is a line under the step', () => {
    expect(detailLines(statusBody.steps[1].summary)).toEqual(['Import batches: 2 import batches are waiting to be approved or posted']);
  });

  it('lists the checks with what each found and whether it stops the close', async () => {
    setup();
    show();
    const card = await screen.findByRole('region', { name: 'Before the day is closed' });
    expect(within(card).getByText('1 will stop the close')).toBeInTheDocument();
    const imports = within(card).getByText('Import batches').closest('li');
    expect(within(imports).getByText(/2 import batches are waiting to be approved or posted/)).toBeInTheDocument();
    expect(within(imports).getByText('Stops the close', { selector: '.visually-hidden' })).toBeInTheDocument();
    expect(within(imports).getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/imports/batches');
    const deals = within(card).getByText('Deals').closest('li');
    expect(within(deals).getByText('Warns only')).toBeInTheDocument();
    const clear = within(card).getByText('Earlier business days').closest('li');
    expect(within(clear).queryByRole('link', { name: 'Open' })).not.toBeInTheDocument();
    expect(within(within(card).getByText('Reconciliation breaks').closest('li')).getByText('Switched off')).toBeInTheDocument();
  });

  it('says which closed days need recalculation, shows the entries and runs the days again', async () => {
    const user = userEvent.setup();
    const fetchMock = setup({
      'POST /api/processing/reprocess': { from: '2025-04-03', to: '2025-04-07', status: 'done', job_run_id: 14, days: [{ date: '2025-04-03', status: 'done' }, { date: '2025-04-04', status: 'done' }, { date: '2025-04-07', status: 'done' }] },
    });
    show();
    expect(await screen.findByText('3 closed days need recalculation.')).toBeInTheDocument();
    expect(screen.getByText(/2 entries were posted or reversed with a date on or before 7 Apr 2025/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show entries' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getAllByText('AC003')).toHaveLength(2);
    expect(within(dialog).getByText('Reversal')).toBeInTheDocument();
    expect(within(dialog).getByText('System')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Run again from 3 Apr 2025' }));
    expect(await screen.findByText('3 days run again')).toBeInTheDocument();
    expect(posts(fetchMock, '/processing/reprocess')).toEqual([{ from: '2025-04-03' }]);
  });

  it('shows the run history and starts a failed run again', async () => {
    const user = userEvent.setup();
    const fetchMock = setup({ 'POST /api/processing/jobs/12/retry': { job: 'daily_processing', retry_of: 12, result: { date: '2025-04-08', status: 'done', job_run_id: 15 } } });
    show();
    const card = await screen.findByRole('region', { name: 'Run history' });
    const failed = within(card).getByText('Day: 8 Apr 2025').closest('tr');
    expect(within(failed).getByText('Failed')).toBeInTheDocument();
    expect(within(failed).getByText('42 s')).toBeInTheDocument();
    expect(within(failed).getByText(/2 import batches are waiting/)).toBeInTheDocument();
    const range = within(card).getByText('Range of days: 4 Apr 2025 to 7 Apr 2025').closest('tr');
    expect(within(range).getByText('3 min 05 s')).toBeInTheDocument();
    expect(within(range).getByText('Retry')).toBeInTheDocument();
    expect(within(range).queryByRole('button', { name: /Try run/ })).not.toBeInTheDocument();
    expect(within(card).getByText(/Last reopened on .* by Test checker, from 4 Apr 2025: Prices were loaded from the wrong file/)).toBeInTheDocument();
    await user.click(within(failed).getByRole('button', { name: 'Try run 12 again' }));
    expect(await screen.findByText('The run finished this time')).toBeInTheDocument();
    expect(posts(fetchMock, '/processing/jobs/12/retry')).toHaveLength(1);
  });

  it('an administrator asks for a closed day to be reopened with a reason', async () => {
    const user = userEvent.setup();
    const fetchMock = setup({ 'POST /api/processing/reopen': [202, { pending_approval: true, action_request: { id: 5 } }] });
    show(admin);
    await screen.findByText('Accrue income');
    await user.click(screen.getByRole('button', { name: 'More ways to run' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Reopen a closed day…' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText(/Earliest day to reopen/)).toHaveValue('2025-04-07');
    const send = within(dialog).getByRole('button', { name: 'Reopen from this day' });
    expect(send).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Reason/), 'Prices were loaded from the wrong file');
    await user.click(send);
    expect(await screen.findByText(/Sent for approval/)).toBeInTheDocument();
    expect(posts(fetchMock, '/processing/reopen')).toEqual([{ date: '2025-04-07', reason: 'Prices were loaded from the wrong file' }]);
  });

  it('says why a day could not be reopened and keeps the dialog open', async () => {
    const user = userEvent.setup();
    setup({ 'POST /api/processing/reopen': [422, { error: { code: 'business_rule', message: '2025-03-01 is more than 31 days before the processing date (2025-04-07). Reopen a later day' } }] });
    show(admin);
    await screen.findByText('Accrue income');
    await user.click(screen.getByRole('button', { name: 'More ways to run' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Reopen a closed day…' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Reason/), 'Late file');
    await user.click(within(dialog).getByRole('button', { name: 'Reopen from this day' }));
    expect(await within(dialog).findByText(/more than 31 days before the processing date/)).toBeInTheDocument();
  });

  it('operations cannot reopen, and none of this is shown when the server does not answer', async () => {
    const user = userEvent.setup();
    mockFetch({ 'GET /api/processing/status': statusBody, 'GET /api/processing/calendar': { from: '2025-04-01', to: '2025-04-10', processing_date: '2025-04-07', days: [] } });
    show();
    await screen.findByText('Accrue income');
    expect(screen.queryByRole('region', { name: 'Before the day is closed' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Run history' })).not.toBeInTheDocument();
    expect(screen.queryByText(/need recalculation/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'More ways to run' }));
    expect(await screen.findByRole('menuitem', { name: 'Run a range of days…' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Reopen a closed day…' })).not.toBeInTheDocument();
  });
});
