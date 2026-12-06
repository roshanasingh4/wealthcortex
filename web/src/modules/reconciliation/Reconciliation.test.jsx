import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { ReconRun } from './ReconRun.jsx';
import { Reconciliation } from './Reconciliation.jsx';

const run = (o = {}) => ({
  id: 5, kind: 'holdings', as_of: '2025-03-31', period_from: null, period_to: null, source_batch_id: 21, file_name: 'custody-holdings.csv', tolerance: '0.000000',
  status: 'done', compared_count: 5, matched_count: 2, break_count: 3, open_count: 3, created_by_name: 'Test operator', created_at: '2025-04-01T08:00:00Z', updated_at: '2025-04-01T08:00:00Z',
  batch_status: 'validated',
  summary: [
    { break_type: 'missing_ours', total: 1, open: 1, explained: 0, resolved: 0 },
    { break_type: 'missing_theirs', total: 1, open: 1, explained: 0, resolved: 0 },
    { break_type: 'quantity', total: 1, open: 1, explained: 0, resolved: 0 },
  ],
  ...o,
});
const brk = (id, o = {}) => ({
  id, recon_run_id: 5, kind: 'holdings', account_code: 'RECA', account_name: 'Recon A', security_code: 'BETA', security_name: 'Beta Works', key: '1|2',
  ours: '50.000000', theirs: '45.000000', difference: '5.000000', break_type: 'quantity', status: 'open', note: null, detail: { date: '2025-03-31' }, ...o,
});
const breaks = [
  brk(51),
  brk(52, { security_code: 'GAMMA', security_name: 'Gamma Mills', ours: '10.000000', theirs: null, difference: '10.000000', break_type: 'missing_theirs' }),
  brk(53, { account_code: 'RECB', ours: null, theirs: '7.000000', difference: '-7.000000', break_type: 'missing_ours' }),
];
const page = (rows) => ({ rows, total: rows.length, page: 1, pageSize: 100 });
const viewer = { id: 5, login: 'view', name: 'Test viewer', roles: ['viewer'] };

const show = (route, user) => render(
  <Providers route={route} user={user}>
    <Routes>
      <Route path="/reconciliation" element={<Reconciliation />} />
      <Route path="/reconciliation/:id" element={<ReconRun />} />
    </Routes>
  </Providers>,
);

afterEach(() => vi.unstubAllGlobals());

describe('Reconciliation', () => {
  const statements = { rows: [{ id: 21, template_code: 'custodian_holdings', file_name: 'custody-holdings.csv', valid_rows: 5, error_rows: 1 }], total: 1 };

  it('starts a run from a validated statement and opens its breaks', async () => {
    const posted = [];
    mockFetch({
      'GET /api/recon/runs': { rows: [], total: 0, page: 1, pageSize: 50 },
      'GET /api/imports/batches': statements,
      'POST /api/recon/runs': (url, init) => {
        posted.push(JSON.parse(init.body));
        return [201, run()];
      },
      'GET /api/recon/runs/5': run(),
      'GET /api/recon/breaks': page(breaks),
    });
    show('/reconciliation');
    expect(await screen.findByText('No reconciliations have been run yet')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: 'New reconciliation' })[0]);
    const form = screen.getByRole('dialog');
    expect(within(form).getByRole('heading', { name: 'New reconciliation' })).toBeInTheDocument();
    const start = within(form).getByRole('button', { name: 'Run reconciliation' });
    expect(start).toBeDisabled(); // nothing chosen yet
    await userEvent.selectOptions(await screen.findByLabelText(/^Statement/), 'Batch 21: custody-holdings.csv (5 valid rows, 1 with errors)');
    await userEvent.clear(screen.getByLabelText('Tolerance'));
    await userEvent.type(screen.getByLabelText('Tolerance'), '0.5');
    await userEvent.click(start);
    expect(await screen.findByRole('heading', { name: 'Holdings against custodian, run 5' })).toBeInTheDocument();
    expect(posted).toEqual([{ kind: 'holdings', batch_id: 21, as_of: '', tolerance: '0.5' }]);
  });

  it('uploads a statement inline, and says what to do when its headings do not match', async () => {
    const fetchMock = mockFetch({
      'GET /api/recon/runs': { rows: [], total: 0, page: 1, pageSize: 50 },
      'GET /api/imports/batches': { rows: [], total: 0 },
      'POST /api/imports/batches': [400, { error: { code: 'validation', message: 'The file has no column for: Balance. Map a heading of the file to this field and upload it again.' } }],
    });
    show('/reconciliation');
    await userEvent.click((await screen.findAllByRole('button', { name: 'New reconciliation' }))[0]);
    await userEvent.selectOptions(await screen.findByLabelText(/^Compare/), 'Cash against bank');
    expect(screen.getByRole('link', { name: 'Import data' })).toHaveAttribute('href', '/imports?template=bank_balances');
    await userEvent.upload(screen.getByLabelText('Or upload a statement now'), new File(['Account,Date,Bal\nA,2025-03-31,1\n'], 'bank.csv', { type: 'text/csv' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('bank.csv'); // the chosen file is shown
    await userEvent.click(screen.getByRole('button', { name: 'Run reconciliation' }));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('The file has no column for: Balance.');
    const upload = fetchMock.mock.calls.find(([url, init]) => url === '/api/imports/batches' && init.method === 'POST');
    expect(upload[1].body.get('template_code')).toBe('bank_balances');
    expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/recon/runs' && init.method === 'POST')).toBe(false);
  });

  it('preselects the statement it was opened for, and lists earlier runs', async () => {
    mockFetch({
      'GET /api/recon/runs': { rows: [run(), run({ id: 4, kind: 'cash', file_name: 'bank.csv', open_count: 0, break_count: 0 })], total: 2, page: 1, pageSize: 50 },
      'GET /api/imports/batches': { rows: [{ id: 30, template_code: 'bank_balances', file_name: 'bank-april.csv', valid_rows: 2, error_rows: 0 }], total: 1 },
      'GET /api/imports/batches/30': { id: 30, template_code: 'bank_balances', file_name: 'bank-april.csv' },
    });
    show('/reconciliation?batch=30');
    expect(await screen.findByLabelText(/^Compare/)).toHaveValue('cash');
    await vi.waitFor(() => expect(screen.getByLabelText(/^Statement/)).toHaveValue('30'));
    expect(screen.getByRole('button', { name: 'Run reconciliation' })).toBeEnabled();
    const first = (await screen.findByText('custody-holdings.csv')).closest('tr');
    expect(within(first).getByText('3 open')).toBeInTheDocument();
    expect(within(screen.getByText('bank.csv').closest('tr')).getByText('None open')).toBeInTheDocument();
  });

  it('shows open breaks by age above the runs, and nothing when none is open', async () => {
    mockFetch({
      'GET /api/recon/runs': { rows: [run({ signed_off_at: '2025-04-02T10:00:00Z', open_count: 0 })], total: 1, page: 1, pageSize: 50 },
      'GET /api/recon/ageing': {
        buckets: [{ key: 'd0_1', label: '0 to 1 days' }, { key: 'd2_3', label: '2 to 3 days' }, { key: 'd4_7', label: '4 to 7 days' }, { key: 'd8_30', label: '8 to 30 days' }, { key: 'd31', label: 'Over 30 days' }],
        rows: [{ kind: 'holdings', total: 3, oldest_days: 12, unassigned: 1, d0_1: 1, d2_3: 0, d4_7: 0, d8_30: 2, d31: 0 }], total: 3,
      },
    });
    const view = show('/reconciliation');
    const ageing = await screen.findByRole('table', { name: 'Open breaks by age' });
    const line = within(ageing).getByText('Holdings against custodian').closest('tr');
    expect(Array.from(line.querySelectorAll('td')).map((td) => td.textContent)).toEqual(['Holdings against custodian', '1', '—', '—', '2', '—', '3', '1', '12 days']);
    expect(screen.getByText(/^3 open breaks, counted from the day each was first seen/)).toBeInTheDocument();
    expect(within(screen.getByRole('table', { name: 'Reconciliation runs' })).getByText('Signed off')).toBeInTheDocument();
    view.unmount();
    mockFetch({ 'GET /api/recon/runs': { rows: [], total: 0, page: 1, pageSize: 50 }, 'GET /api/recon/ageing': { buckets: [], rows: [], total: 0 } });
    show('/reconciliation');
    expect(await screen.findByText('No reconciliations have been run yet')).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Open breaks by age' })).not.toBeInTheDocument();
  });

  it('lets a viewer read the runs but not start one', async () => {
    mockFetch({ 'GET /api/recon/runs': { rows: [run()], total: 1, page: 1, pageSize: 50 } });
    show('/reconciliation', viewer);
    expect(await screen.findByText('custody-holdings.csv')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run reconciliation' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New reconciliation' })).not.toBeInTheDocument();
  });
});

describe('ReconRun', () => {
  it('summarises the breaks by type and lists them with ours, theirs and the difference', async () => {
    const fetchMock = mockFetch({ 'GET /api/recon/runs/5': run(), 'GET /api/recon/breaks': page(breaks) });
    show('/reconciliation/5');
    expect(await screen.findByRole('heading', { name: 'Holdings against custodian, run 5' })).toBeInTheDocument();
    expect(screen.getByText('Lines compared').nextElementSibling).toHaveTextContent('5');
    expect(screen.getByText('Still open').nextElementSibling).toHaveTextContent('3');
    const summary = screen.getByRole('group', { name: 'Breaks by type' });
    expect(within(summary).getByRole('button', { name: /^On the statement, not in the books/ })).toHaveTextContent('1 open · 0 explained · 0 resolved');
    const list = screen.getByRole('table', { name: 'Reconciliation breaks' });
    const row = (await within(list).findByText('GAMMA')).closest('tr');
    expect(within(row).getByText('Not on the statement')).toHaveAttribute('title', 'In the books, not on the statement');
    expect(within(row).getAllByText('10')).toHaveLength(2); // ours and the difference; theirs is a dash
    expect(within(row).getByText('31 Mar 2025')).toBeInTheDocument();
    expect(within(row).getByText('Open')).toBeInTheDocument();

    // Clicking a summary card filters the list to that type.
    const card = within(summary).getByRole('button', { name: /^Quantity differs/ });
    await userEvent.click(card);
    expect(card).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Filter by break type')).toHaveTextContent('Quantity differs');
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('break_type=quantity'))).toBe(true));
  });

  it('marks the selected breaks resolved with a note', async () => {
    let current = breaks;
    const posted = [];
    mockFetch({
      'GET /api/recon/runs/5': () => run(current === breaks ? {} : { open_count: 1 }),
      'GET /api/recon/breaks': () => page(current),
      'POST /api/recon/breaks/bulk': (url, init) => {
        const body = JSON.parse(init.body);
        posted.push(body);
        current = breaks.map((b) => (body.ids.includes(b.id) ? { ...b, status: body.status, note: body.note, resolved_by_name: 'Test operator', resolved_at: '2025-04-01T09:00:00Z' } : b));
        return { updated: body.ids.length, rows: [] };
      },
    });
    show('/reconciliation/5');
    const list = await screen.findByRole('table', { name: 'Reconciliation breaks' });
    await within(list).findByText('GAMMA');
    // The bulk actions appear only while breaks are selected.
    expect(screen.queryByRole('button', { name: 'Mark resolved' })).not.toBeInTheDocument();
    await userEvent.click(within(list).getByLabelText('Select row 1'));
    await userEvent.click(within(list).getByLabelText('Select row 2'));
    expect(screen.getByText('2 rows selected')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Mark resolved' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Mark 2 breaks resolved' })).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Resolved means the difference has been corrected');
    const confirm = within(dialog).getByRole('button', { name: 'Mark resolved' });
    expect(confirm).toBeDisabled(); // a note and a reason are required
    await userEvent.type(within(dialog).getByLabelText(/Note/), 'Custodian confirmed by email');
    expect(confirm).toBeDisabled();
    await userEvent.selectOptions(within(dialog).getByLabelText(/^Reason/), 'timing');
    await userEvent.click(confirm);

    expect(await screen.findByText('2 breaks marked resolved')).toBeInTheDocument();
    expect(posted).toEqual([{ ids: [51, 52], status: 'resolved', note: 'Custodian confirmed by email', reason_code: 'timing' }]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await vi.waitFor(() => expect(within(list).getAllByText('Resolved')).toHaveLength(2));
    expect(within(list).getAllByText('Custodian confirmed by email')).toHaveLength(2);
    expect(screen.queryByText(/rows? selected/)).not.toBeInTheDocument(); // selection cleared
    expect(screen.queryByRole('button', { name: 'Mark resolved' })).not.toBeInTheDocument();
    await vi.waitFor(() => expect(screen.getByText('Still open').nextElementSibling).toHaveTextContent('1'));
  });

  it('marks one break explained, keeping the dialog open with the reason when the server refuses', async () => {
    mockFetch({
      'GET /api/recon/runs/5': run(), 'GET /api/recon/breaks': page(breaks),
      'POST /api/recon/breaks/bulk': [404, { error: { code: 'not_found', message: 'Reconciliation break not found' } }],
    });
    show('/reconciliation/5');
    const list = await screen.findByRole('table', { name: 'Reconciliation breaks' });
    await within(list).findByText('GAMMA');
    await userEvent.click(within(list).getByLabelText('Select row 3'));
    await userEvent.click(screen.getByRole('button', { name: 'Mark explained' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Mark 1 break explained' })).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText(/Note/), 'In transit');
    await userEvent.selectOptions(within(dialog).getByLabelText(/^Reason/), 'timing');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Mark explained' }));
    expect(await within(dialog).findByText('Reconciliation break not found')).toBeInTheDocument();
  });

  it('marks one break from its row menu, which offers only the statuses it is not in', async () => {
    const posted = [];
    mockFetch({
      'GET /api/recon/runs/5': run(), 'GET /api/recon/breaks': page(breaks),
      'POST /api/recon/breaks/bulk': (url, init) => {
        posted.push(JSON.parse(init.body));
        return { updated: 1, rows: [] };
      },
    });
    show('/reconciliation/5');
    const list = await screen.findByRole('table', { name: 'Reconciliation breaks' });
    await within(list).findByText('GAMMA');
    await userEvent.click(within(list).getByRole('button', { name: 'Actions for break on RECA GAMMA' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Comments', 'Assign', 'Create task', 'Mark explained', 'Mark resolved']); // it is open already, so no Reopen
    await userEvent.click(screen.getByRole('menuitem', { name: 'Mark explained' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Mark 1 break explained' })).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText(/Note/), 'Trade settles tomorrow');
    await userEvent.selectOptions(within(dialog).getByLabelText(/^Reason/), 'timing');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Mark explained' }));
    expect(await screen.findByText('1 break marked explained')).toBeInTheDocument();
    expect(posted).toEqual([{ ids: [52], status: 'explained', note: 'Trade settles tomorrow', reason_code: 'timing' }]);
  });

  it('gives a viewer the breaks and the export, but no way to mark or rerun', async () => {
    mockFetch({ 'GET /api/recon/runs/5': run(), 'GET /api/recon/breaks': page(breaks) });
    show('/reconciliation/5', viewer);
    expect(await screen.findByText('GAMMA')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export breaks' })).toBeEnabled();
    for (const name of ['Mark explained', 'Mark resolved', 'Reopen', 'Run again', 'Sign off', 'Assign']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Select row 1')).not.toBeInTheDocument();
    // The row menu is there for the comments, and offers nothing else.
    await userEvent.click(screen.getByRole('button', { name: 'Actions for break on RECA GAMMA' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Comments']);
  });

  it('shows the age, the assignee and the reason of each break, and filters to the breaks assigned to me', async () => {
    const aged = [
      brk(51, { age_days: 12, first_seen_on: '2025-03-20', assigned_to: 9, assigned_to_name: 'Second operator', comment_count: 2 }),
      brk(52, { security_code: 'GAMMA', age_days: 0, first_seen_on: '2025-03-31', status: 'explained', note: 'Settles tomorrow', reason_code: 'timing' }),
    ];
    const fetchMock = mockFetch({ 'GET /api/recon/runs/5': run(), 'GET /api/recon/breaks': page(aged) });
    show('/reconciliation/5');
    const list = await screen.findByRole('table', { name: 'Reconciliation breaks' });
    const first = (await within(list).findByText('BETA')).closest('tr');
    expect(within(first).getByText('12 days')).toBeInTheDocument();
    expect(within(first).getByText('Second operator')).toBeInTheDocument();
    expect(within(first).getByRole('button', { name: '2 comments' })).toBeInTheDocument();
    const second = within(list).getByText('GAMMA').closest('tr');
    expect(within(second).getByText('Today')).toBeInTheDocument();
    expect(within(second).getByText('Timing: clears on settlement. Settles tomorrow')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Filter by assignee' }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'To me' }));
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('mine=1'))).toBe(true));
  });

  it('reads and adds to the comment thread of a break', async () => {
    let thread = [{ id: 1, body: 'Asked the custodian about 5 units.', created_by_name: 'Second operator', created_at: '2025-04-01T09:00:00Z' }];
    const posted = [];
    mockFetch({
      'GET /api/recon/runs/5': run(), 'GET /api/recon/breaks': page([brk(51, { comment_count: 1, first_seen_on: '2025-03-31' })]),
      'GET /api/recon/breaks/51/comments': () => thread,
      'POST /api/recon/breaks/51/comments': (url, init) => {
        const body = JSON.parse(init.body);
        posted.push(body);
        thread = [...thread, { id: 2, body: body.body, created_by_name: 'Test operator', created_at: '2025-04-02T09:00:00Z' }];
        return [201, thread[1]];
      },
    });
    show('/reconciliation/5');
    await userEvent.click(await screen.findByRole('button', { name: '1 comment' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Comments on RECA BETA' })).toBeInTheDocument();
    expect(await within(dialog).findByText('Asked the custodian about 5 units.')).toBeInTheDocument();
    const add = within(dialog).getByRole('button', { name: 'Add comment' });
    expect(add).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText('New comment'), 'They will correct it tomorrow.');
    await userEvent.click(add);
    expect(await within(dialog).findByText('They will correct it tomorrow.')).toBeInTheDocument();
    expect(posted).toEqual([{ body: 'They will correct it tomorrow.' }]);
    expect(within(dialog).getByLabelText('New comment')).toHaveValue('');
  });

  it('signs a run off only when nothing is open and somebody else ran it, then locks it until the sign-off is taken back', async () => {
    let current = run({ open_count: 2, created_by: 3, last_run_by: 3 });
    const posted = [];
    mockFetch({
      'GET /api/recon/runs/5': () => current,
      'GET /api/recon/breaks': page([brk(51, { status: 'explained', note: 'Settles tomorrow' })]),
      'POST /api/recon/runs/5/sign-off': (url, init) => {
        posted.push(['sign-off', JSON.parse(init.body)]);
        current = run({ open_count: 0, created_by: 3, last_run_by: 3, signed_off_at: '2025-04-02T10:00:00Z', signed_off_by: 7, signed_off_by_name: 'Test operator', sign_off_note: 'Day closed' });
        return current;
      },
      'POST /api/recon/runs/5/reopen': (url, init) => {
        posted.push(['reopen', JSON.parse(init.body)]);
        current = run({ open_count: 0, created_by: 3, last_run_by: 3 });
        return current;
      },
    });
    const view = show('/reconciliation/5');
    const blocked = await screen.findByRole('button', { name: 'Sign off' });
    expect(blocked).toHaveAttribute('aria-disabled', 'true');
    expect(blocked).toHaveAttribute('aria-description', 'Explain or resolve every open break first.');
    view.unmount();

    // The person who ran it cannot sign it off (test operator is user 7).
    current = run({ open_count: 0, created_by: 7, last_run_by: 7 });
    const own = show('/reconciliation/5');
    expect(await screen.findByRole('button', { name: 'Sign off' })).toHaveAttribute('aria-description', 'Someone other than the person who ran it signs it off.');
    own.unmount();

    current = run({ open_count: 0, created_by: 3, last_run_by: 3 });
    show('/reconciliation/5');
    await userEvent.click(await screen.findByRole('button', { name: 'Sign off' }));
    let dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Signing off confirms that every break has been explained or resolved.');
    await userEvent.type(within(dialog).getByLabelText(/^Note/), 'Day closed');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign off' }));
    expect(await screen.findByText('Reconciliation signed off')).toBeInTheDocument();
    expect(await screen.findByText(/^Signed off by Test operator on/)).toBeInTheDocument();
    expect(posted[0]).toEqual(['sign-off', { note: 'Day closed' }]);
    // Locked: no rerun, no selection, and the row menu no longer changes the status.
    expect(screen.queryByRole('button', { name: 'Run again' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Select row 1')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Actions for break on RECA BETA' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Comments', 'Assign', 'Create task']);
    await userEvent.keyboard('{Escape}');

    await userEvent.click(screen.getByRole('button', { name: 'Take back sign-off' }));
    dialog = screen.getByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Take back sign-off' });
    expect(confirm).toBeDisabled(); // a reason is required
    await userEvent.type(within(dialog).getByLabelText(/^Reason/), 'Corrected file received');
    await userEvent.click(confirm);
    expect(await screen.findByText('Sign-off taken back')).toBeInTheDocument();
    expect(posted[1]).toEqual(['reopen', { reason: 'Corrected file received' }]);
    expect(await screen.findByRole('button', { name: 'Run again' })).toBeInTheDocument();
  });

  it('shows money for a cash run and no security column', async () => {
    mockFetch({
      'GET /api/recon/runs/5': run({ kind: 'cash', tolerance: '1.000000', summary: [{ break_type: 'amount', total: 1, open: 1, explained: 0, resolved: 0 }] }),
      'GET /api/recon/breaks': page([brk(61, { kind: 'cash', security_code: null, security_name: null, ours: '4700.000000', theirs: '4700.750000', difference: '-0.750000', break_type: 'amount' })]),
    });
    show('/reconciliation/5');
    const list = await screen.findByRole('table', { name: 'Reconciliation breaks' });
    const row = (await within(list).findByText('RECB'.replace('B', 'A'))).closest('tr');
    expect(within(row).getByText('4,700.00')).toBeInTheDocument();
    expect(within(row).getByText('4,700.75')).toBeInTheDocument();
    expect(within(row).getByText('-0.75')).toBeInTheDocument();
    expect(within(list).queryByRole('columnheader', { name: 'Security' })).not.toBeInTheDocument();
  });
});
