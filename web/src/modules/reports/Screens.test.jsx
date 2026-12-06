import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { catalogue } from './fixtures.js';
import { Library } from './Library.jsx';
import { Packs } from './Packs.jsx';
import { describeFrequency, formatSize } from './reportApi.js';
import { Schedules } from './Schedules.jsx';

afterEach(() => vi.unstubAllGlobals());

const calls = (fetchMock, method, path) => fetchMock.mock.calls.filter(([url, init = {}]) => (init.method || 'GET') === method && String(url).split('?')[0] === path);
const bodyOf = (call) => JSON.parse(call[1].body);
const viewer = { id: 9, login: 'view', name: 'Test viewer', roles: ['viewer'] };

const runRow = {
  id: 4, code: 'holdings', title: 'Holdings statement', coverage_label: 'Meridian Family', format: 'xlsx', status: 'done', row_count: 5, file_size: 7421,
  file_name: 'holdings-statement_meridian-family_2025-03-31.xlsx', requested_by: 7, requested_by_name: 'Test operator', schedule_name: null, created_at: '2025-04-01T06:30:00.000Z', error: null,
};
const failedRow = { ...runRow, id: 5, title: 'Capital gains statement', code: 'capital-gains', status: 'failed', file_name: null, file_size: null, row_count: null, error: 'There are no accounts in this coverage', requested_by_name: null, schedule_name: 'Monthly gains' };

const pack = {
  id: 3, name: 'Quarterly client pack', description: 'Sent every quarter', active: true,
  items: [
    { id: 1, position: 1, report_code: 'holdings', report_name: 'Holdings statement', params: {}, available: true },
    { id: 2, position: 2, report_code: 'capital-gains', report_name: 'Capital gains statement', params: { from: '2024-04-01' }, available: true },
  ],
};

const schedule = {
  id: 2, name: 'Monthly holdings', report_code: 'holdings', report_name: 'Holdings statement', report_pack_id: null, pack_name: null, scope_kind: 'firm', scope_id: null,
  coverage_label: 'All clients', frequency: 'monthly', run_day: 5, format: 'pdf', output: 'merged', active: true, last_run_at: null, last_status: null, last_error: null,
  next_run_at: '2025-04-05T01:00:00.000Z',
};

describe('helpers', () => {
  it('describes frequencies and sizes', () => {
    expect(describeFrequency({ frequency: 'daily' })).toBe('Every day');
    expect(describeFrequency({ frequency: 'weekly', run_day: 1 })).toBe('Every week on Monday');
    expect(describeFrequency({ frequency: 'monthly', run_day: 31 })).toBe('Every month on day 31');
    expect(describeFrequency({ frequency: 'quarterly', run_day: 1 })).toBe('Every quarter on day 1 of January, April, July and October');
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(7421)).toBe('7.2 KB');
    expect(formatSize(3 * 1024 * 1024)).toBe('3.0 MB');
  });
});

describe('Library', () => {
  it('lists stored files, downloads one and deletes one after confirmation', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }));
    let rows = [runRow, failedRow];
    const fetchMock = mockFetch({
      'GET /api/reports': catalogue,
      'GET /api/reports/runs': () => ({ rows, total: rows.length, page: 1, pageSize: 50 }),
      'GET /api/reports/runs/4/download': { ok: true },
      'DELETE /api/reports/runs/4': () => { rows = [failedRow]; return [204, null]; },
    });
    render(<Providers route="/reports/library"><Library /></Providers>);

    const row = (await screen.findByText('Holdings statement')).closest('tr');
    expect(within(row).getByText('Meridian Family')).toBeInTheDocument();
    expect(within(row).getByText('Excel')).toBeInTheDocument();
    expect(within(row).getByText('Ready')).toBeInTheDocument();
    expect(within(row).getByText('7.2 KB')).toBeInTheDocument();
    const failed = screen.getByText('Capital gains statement').closest('tr');
    expect(within(failed).getByText('Monthly gains')).toBeInTheDocument(); // the schedule that produced it
    expect(within(failed).getByText('Failed')).toBeInTheDocument();
    expect(within(failed).getByText('There are no accounts in this coverage')).toBeInTheDocument();
    expect(within(failed).getByText('System')).toBeInTheDocument();
    expect(within(failed).queryByRole('button', { name: /Download/ })).not.toBeInTheDocument();

    await userEvent.click(within(row).getByRole('button', { name: `Download ${runRow.file_name}` }));
    await waitFor(() => expect(calls(fetchMock, 'GET', '/api/reports/runs/4/download')).toHaveLength(1));

    await userEvent.click(within(row).getByRole('button', { name: `Delete ${runRow.file_name}` }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete file' }));
    expect(await screen.findByText('Report file deleted')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: `Download ${runRow.file_name}` })).not.toBeInTheDocument());

    // filters go to the server
    await userEvent.click(screen.getByRole('button', { name: 'Filter by report' }));
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Capital gains statement' }));
    await userEvent.click(screen.getByRole('button', { name: 'Filter by who ran it' }));
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Me' }));
    await waitFor(() => {
      const last = new URLSearchParams(String(calls(fetchMock, 'GET', '/api/reports/runs').at(-1)[0]).split('?')[1]);
      expect(Object.fromEntries(last)).toEqual({ code: 'capital-gains', requested_by: '7', page: '1', pageSize: '50' });
    });
  });
});

describe('Packs', () => {
  it('builds a pack as an ordered list of reports with their parameters', async () => {
    const fetchMock = mockFetch({
      'GET /api/reports': catalogue,
      'GET /api/report-packs': { rows: [], total: 0 },
      'POST /api/report-packs': (url, init) => [201, { id: 8, ...JSON.parse(init.body) }],
    });
    render(<Providers route="/reports/packs"><Packs /></Providers>);
    expect(await screen.findByText('No report packs yet')).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: 'New report pack' })[0]);
    const dialog = screen.getByRole('dialog');

    // saving an empty pack is stopped before it reaches the server
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save report pack' }));
    expect(within(dialog).getByText('Enter a name.')).toBeInTheDocument();
    expect(within(dialog).getByText('Add at least one report.')).toBeInTheDocument();
    expect(calls(fetchMock, 'POST', '/api/report-packs')).toHaveLength(0);

    await userEvent.type(within(dialog).getByLabelText(/^Name/), 'Month-end pack');
    const picker = within(dialog).getByLabelText('Report to add');
    await userEvent.selectOptions(picker, 'holdings');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add report' }));
    await userEvent.selectOptions(picker, 'portfolio-appraisal');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add report' }));
    const items = () => within(dialog).getAllByRole('listitem').map((li) => li.querySelector('.reports-pack-item__name').textContent);
    expect(items()).toEqual(['1. Holdings statement', '2. Portfolio appraisal']);

    await userEvent.selectOptions(within(dialog).getByLabelText(/^Group by/), 'sector');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Move Portfolio appraisal up' }));
    expect(items()).toEqual(['1. Portfolio appraisal', '2. Holdings statement']);
    expect(within(dialog).getByRole('button', { name: 'Move Portfolio appraisal up' })).toBeDisabled();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Save report pack' }));
    expect(await screen.findByText('Report pack saved')).toBeInTheDocument();
    expect(bodyOf(calls(fetchMock, 'POST', '/api/report-packs')[0])).toEqual({
      name: 'Month-end pack', description: null,
      items: [{ report_code: 'portfolio-appraisal', params: { group_by: 'sector' } }, { report_code: 'holdings', params: {} }],
    });
  });

  it('runs a pack for the current coverage and reports where the files went', async () => {
    const fetchMock = mockFetch({
      'GET /api/reports': catalogue,
      'GET /api/report-packs': { rows: [pack], total: 1 },
      'POST /api/report-packs/3/run': [201, { output: 'per_account', runs: [{ id: 11, file_name: 'a.pdf' }, { id: 12, file_name: 'b.pdf' }], run_ids: [11, 12] }],
    });
    render(<Providers route="/reports/packs"><Packs /></Providers>);
    const row = (await screen.findByText('Quarterly client pack')).closest('tr');
    expect(within(row).getByText('Holdings statement, Capital gains statement')).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'Output' })).getByRole('radio', { name: 'One PDF per account' }));
    await userEvent.click(within(row).getByRole('button', { name: 'Run Quarterly client pack' }));
    expect(await screen.findByText('Report pack run: 2 files are in the library')).toBeInTheDocument();
    expect(bodyOf(calls(fetchMock, 'POST', '/api/report-packs/3/run')[0])).toEqual({ scope_kind: 'firm', output: 'per_account' });
    expect(screen.getByRole('link', { name: 'Generated reports' })).toHaveAttribute('href', '/reports/library');
  });

  it('hides the write actions from a role that cannot change packs', async () => {
    mockFetch({ 'GET /api/reports': catalogue, 'GET /api/report-packs': { rows: [pack], total: 1 } });
    render(<Providers route="/reports/packs" user={viewer}><Packs /></Providers>);
    const row = (await screen.findByText('Quarterly client pack')).closest('tr');
    expect(within(row).getByRole('button', { name: 'Run Quarterly client pack' })).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /Edit/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New report pack' })).not.toBeInTheDocument();
  });
});

describe('Schedules', () => {
  it('lists schedules with last and next run, and pauses one', async () => {
    let rows = [schedule, { ...schedule, id: 3, name: 'Weekly pack', report_code: null, report_name: null, report_pack_id: 3, pack_name: 'Quarterly client pack', frequency: 'weekly', run_day: 1, last_run_at: '2025-03-31T01:00:00.000Z', last_status: 'failed', last_error: 'No accounts' }];
    const fetchMock = mockFetch({
      'GET /api/reports': catalogue,
      'GET /api/report-packs': { rows: [pack], total: 1 },
      'GET /api/report-schedules': () => ({ rows, total: rows.length }),
      'POST /api/report-schedules/2/pause': () => { rows = [{ ...schedule, active: false, next_run_at: null }, rows[1]]; return rows[0]; },
    });
    render(<Providers route="/reports/schedules"><Schedules /></Providers>);
    const row = (await screen.findByText('Monthly holdings')).closest('tr');
    expect(within(row).getByText('Holdings statement')).toBeInTheDocument();
    expect(within(row).getByText('All clients')).toBeInTheDocument();
    expect(within(row).getByText('Monthly')).toBeInTheDocument();
    expect(within(row).getByText('Day 5').closest('[title]')).toHaveAttribute('title', 'Every month on day 5');
    expect(within(row).getByText('Active')).toBeInTheDocument();
    expect(within(row).getByText('Not run yet')).toBeInTheDocument();
    expect(within(row).getByText(/5 Apr 2025/)).toBeInTheDocument();
    const weekly = screen.getByText('Weekly pack').closest('tr');
    expect(within(weekly).getByText('Pack: Quarterly client pack')).toBeInTheDocument();
    expect(within(weekly).getByText('Weekly')).toBeInTheDocument();
    expect(within(weekly).getByText('Monday')).toBeInTheDocument();
    expect(within(weekly).getByText('Failed').closest('[title]')).toHaveAttribute('title', 'No accounts');

    const active = within(row).getByRole('switch', { name: 'Run Monthly holdings on schedule' });
    expect(active).toBeChecked();
    await userEvent.click(active);
    expect(await screen.findByText('Report schedule paused')).toBeInTheDocument();
    expect(calls(fetchMock, 'POST', '/api/report-schedules/2/pause')).toHaveLength(1);
    await waitFor(() => expect(within(screen.getByText('Monthly holdings').closest('tr')).getByText('Paused')).toBeInTheDocument());
    expect(within(screen.getByText('Monthly holdings').closest('tr')).getByRole('switch', { name: 'Run Monthly holdings on schedule' })).not.toBeChecked();
  });

  it('shows a schedule that is being tried again, and what it has produced so far', async () => {
    const retrying = { ...schedule, last_run_at: '2025-04-05T01:00:00.000Z', last_status: 'retrying', last_error: 'The report could not be produced', next_run_at: '2025-04-05T01:30:00.000Z' };
    const fetchMock = mockFetch({
      'GET /api/reports': catalogue,
      'GET /api/report-packs': { rows: [pack], total: 1 },
      'GET /api/report-schedules': { rows: [retrying], total: 1 },
      'GET /api/report-schedules/2/runs': {
        schedule_id: 2, attempts: 1, last_status: 'retrying', next_run_at: '2025-04-05T01:30:00.000Z', totals: { done: 1, failed: 1 },
        rows: [
          { id: 9, code: 'holdings', title: 'Holdings statement', status: 'failed', format: 'pdf', file_name: null, file_size: null, coverage_label: 'All clients', error: 'The report could not be produced', started_at: '2025-04-05T01:00:00.000Z' },
          { id: 8, code: 'holdings', title: 'Holdings statement', status: 'done', format: 'pdf', file_name: 'holdings.pdf', file_size: 2048, coverage_label: 'All clients', error: null, started_at: '2025-03-05T01:00:00.000Z' },
        ],
      },
    });
    render(<Providers route="/reports/schedules" user={viewer}><Schedules /></Providers>);
    const row = (await screen.findByText('Monthly holdings')).closest('tr');
    expect(within(row).getByText('Trying again').closest('[title]')).toHaveAttribute('title', 'The report could not be produced');
    // the history is open to everyone who can see the schedule; deleting is not
    expect(within(row).queryByRole('button', { name: 'Delete Monthly holdings' })).not.toBeInTheDocument();
    await userEvent.click(within(row).getByRole('button', { name: 'Runs of Monthly holdings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Runs of Monthly holdings' });
    expect(await within(dialog).findByText('1 produced, 1 failed. The files are in Generated reports.')).toBeInTheDocument();
    expect(within(dialog).getByText(/It will be tried again/)).toHaveTextContent('attempt 2');
    const failed = within(dialog).getByText('Failed').closest('tr');
    expect(within(failed).getByText('The report could not be produced')).toBeInTheDocument();
    expect(within(within(dialog).getByText('Produced').closest('tr')).getByText('2.0 KB')).toBeInTheDocument();
    expect(calls(fetchMock, 'GET', '/api/report-schedules/2/runs')).toHaveLength(1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('creates a schedule for the current coverage', async () => {
    const fetchMock = mockFetch({
      'GET /api/reports': catalogue,
      'GET /api/report-packs': { rows: [pack], total: 1 },
      'GET /api/report-schedules': { rows: [], total: 0 },
      'POST /api/report-schedules': (url, init) => [201, { id: 5, ...JSON.parse(init.body) }],
    });
    render(<Providers route="/reports/schedules"><Schedules /></Providers>);
    expect(await screen.findByText('No report schedules yet')).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'New report schedule' })[0]).toBeEnabled());
    await userEvent.click(screen.getAllByRole('button', { name: 'New report schedule' })[0]);
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save report schedule' }));
    expect(within(dialog).getByText('Enter a name.')).toBeInTheDocument();
    expect(within(dialog).getByText('Choose a report.')).toBeInTheDocument();

    await userEvent.type(within(dialog).getByLabelText(/^Name/), 'Weekly gains');
    await userEvent.selectOptions(within(dialog).getByLabelText(/^Report/), 'capital-gains');
    await userEvent.selectOptions(within(dialog).getByLabelText(/^How often/), 'weekly');
    await userEvent.selectOptions(within(dialog).getByLabelText(/^Day of the week/), 'Friday');
    await userEvent.click(within(within(dialog).getByRole('radiogroup', { name: 'File format' })).getByRole('radio', { name: 'Excel' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save report schedule' }));
    expect(await screen.findByText('Report schedule saved')).toBeInTheDocument();
    expect(bodyOf(calls(fetchMock, 'POST', '/api/report-schedules')[0])).toEqual({ name: 'Weekly gains', report_code: 'capital-gains', format: 'xlsx', scope_kind: 'firm', frequency: 'weekly', run_day: 5 });
  });

  it('is read-only for roles that cannot manage schedules', async () => {
    mockFetch({ 'GET /api/reports': catalogue, 'GET /api/report-packs': { rows: [], total: 0 }, 'GET /api/report-schedules': { rows: [schedule], total: 1 } });
    render(<Providers route="/reports/schedules" user={viewer}><Schedules /></Providers>);
    const row = (await screen.findByText('Monthly holdings')).closest('tr');
    // the only action left is looking at what the schedule has produced
    expect(within(row).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Runs of Monthly holdings']);
    expect(within(row).queryByRole('switch')).not.toBeInTheDocument();
    expect(within(row).getByText('Active')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New report schedule' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run due schedules now' })).not.toBeInTheDocument();
  });
});
