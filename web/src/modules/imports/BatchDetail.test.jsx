import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { BatchDetail } from './BatchDetail.jsx';
import { batchActions, consequence } from './util.js';

const col = (key, label, required = false) => ({ key, label, type: 'text', required, aliases: [], example: '' });
const batch = (o = {}) => ({
  id: 7, template_code: 'transactions', template_name: 'Transactions', template_target: 'transaction', file_name: 'contract-notes.csv', status: 'validated',
  requires_approval: true, postable: true, total_rows: 3, valid_rows: 2, error_rows: 1, posted_rows: 0, skipped_rows: 0,
  uploaded_by: 7, uploaded_by_name: 'Test operator', uploaded_at: '2025-04-02T09:30:00Z',
  headers: ['Account', 'Type', 'Qty', 'Ref'], mapping: { Account: 'account', Type: 'type', Qty: 'quantity', Ref: 'external_ref' },
  columns: [col('account', 'Account code', true), col('type', 'Transaction type', true), col('quantity', 'Quantity'), col('external_ref', 'External reference'), col('narration', 'Narration')],
  first_errors: [], ...o,
});
const rows = [
  { id: 71, row_no: 2, status: 'valid', raw: { Account: 'AC0001', Type: 'BUY', Qty: '100', Ref: 'CN-1' }, errors: [] },
  { id: 72, row_no: 3, status: 'error', raw: { Account: 'AC9999', Type: 'BUY', Qty: 'ten', Ref: 'CN-2' }, errors: [{ path: 'account', message: 'Unknown account "AC9999"' }, { path: 'quantity', message: '"ten" is not a number' }, { path: '', message: 'Only 60 held on 2025-01-25' }] },
  { id: 73, row_no: 4, status: 'valid', raw: { Account: 'AC0001', Type: 'DEPOSIT', Qty: '', Ref: 'OLD-1' }, errors: [{ path: 'external_ref', message: 'A transaction with reference "OLD-1" already exists. This row will be skipped.', warning: true }] },
];
const page = (list) => ({ rows: list, total: list.length, page: 1, pageSize: 50 });

const ops = { id: 7, login: 'ops', name: 'Test operator', roles: ['operations'] };
const ops2 = { id: 8, login: 'ops2', name: 'Other operator', roles: ['operations'] };
const checker = { id: 9, login: 'chk', name: 'Test checker', roles: ['checker'] };
const admin = { id: 1, login: 'adm', name: 'Test admin', roles: ['admin'] };
const viewer = { id: 5, login: 'view', name: 'Test viewer', roles: ['viewer'] };

const show = (user = ops) => render(
  <Providers route="/imports/batches/7" user={user}>
    <Routes>
      <Route path="/imports/batches/:id" element={<BatchDetail />} />
      <Route path="/imports/batches" element={<p>History page</p>} />
    </Routes>
  </Providers>,
);

afterEach(() => vi.unstubAllGlobals());

describe('batchActions', () => {
  const b = (status, o = {}) => batch({ status, ...o });
  it('offers each role what it may do at each status', () => {
    expect(batchActions(b('validated'), ops)).toEqual(['validate', 'submit', 'discard']);
    expect(batchActions(b('validated', { requires_approval: false }), ops)).toEqual(['validate', 'post', 'discard']);
    expect(batchActions(b('validated', { postable: false, requires_approval: false }), ops)).toEqual(['validate', 'reconcile', 'discard']);
    expect(batchActions(b('validated'), checker)).toEqual([]);
    expect(batchActions(b('validated'), viewer)).toEqual([]);

    expect(batchActions(b('pending_approval'), checker)).toEqual(['approve', 'reject']);
    expect(batchActions(b('pending_approval'), ops)).toEqual(['discard']); // the uploader waits
    expect(batchActions(b('pending_approval'), ops2)).toEqual(['discard']); // operations cannot approve
    expect(batchActions(b('pending_approval'), admin)).toEqual(['approve', 'reject', 'discard']);
    expect(batchActions(b('pending_approval', { uploaded_by: 1 }), admin)).toEqual(['discard']); // not their own upload
    expect(batchActions(b('pending_approval', { uploaded_by: 9 }), checker)).toEqual([]);

    expect(batchActions(b('approved'), ops)).toEqual(['post', 'discard']);
    expect(batchActions(b('approved'), checker)).toEqual(['reject']);
    expect(batchActions(b('posted'), ops)).toEqual(['delete_posted']);
    expect(batchActions(b('posted'), checker)).toEqual([]);
    expect(batchActions(b('failed'), ops)).toEqual(['post', 'discard']);
    expect(batchActions(b('rejected'), ops)).toEqual(['discard']);
    expect(batchActions(b('deleted'), admin)).toEqual([]);
    expect(batchActions(b('posting'), admin)).toEqual([]);
  });

  it('states the consequence in plain words', () => {
    expect(consequence('post', batch())).toBe('2 transactions will be posted to client accounts, changing their holdings and cash. A row whose reference is already in the books is skipped. 1 row with errors is left out.');
    expect(consequence('post', batch({ template_target: 'price', valid_rows: 1, error_rows: 0 }))).toBe('1 price will be saved. A price that already exists for the same security, date and source is replaced.');
    expect(consequence('delete_posted', batch({ posted_rows: 3 }))).toMatch(/^Each of the 3 transactions this batch posted is reversed with a linked entry/);
    expect(consequence('delete_posted', batch({ template_target: 'master', posted_rows: 1 }))).toMatch(/The 1 record this batch created/);
    expect(consequence('discard', batch())).toMatch(/^Nothing from this batch has been posted/);
    expect(consequence('post', batch({ template_target: 'deal', valid_rows: 2, error_rows: 0 }))).toMatch(/^2 fills will be entered as deals on their blocks/);
    expect(consequence('delete_posted', batch({ template_target: 'deal', posted_rows: 1 }))).toMatch(/^Each of the 1 deal this batch entered is cancelled/);
  });
});

describe('BatchDetail', () => {
  it('shows counts, highlights the cells that are wrong with their messages, and filters to rows with errors', async () => {
    const fetchMock = mockFetch({
      'GET /api/imports/batches/7': batch(),
      'GET /api/imports/batches/7/rows': (url) => page(url.includes('status=error') ? [rows[1]] : rows),
    });
    show();
    expect(await screen.findByRole('heading', { name: 'Transactions: contract-notes.csv' })).toBeInTheDocument();
    expect(screen.getByText('Rows in file').nextElementSibling).toHaveTextContent('3');
    expect(screen.getByText('With errors').nextElementSibling).toHaveTextContent('1');

    const bad = (await screen.findByText('AC9999')).closest('tr');
    const cell = within(bad).getByText('AC9999').closest('.imports-cell--error');
    expect(cell).toHaveTextContent('Unknown account "AC9999"');
    expect(within(bad).getByText('ten').closest('.imports-cell--error')).toHaveTextContent('"ten" is not a number');
    expect(within(bad).getByText('BUY').closest('.imports-cell--error')).toBeNull(); // a correct cell is left alone
    expect(within(bad).getByText('Only 60 held on 2025-01-25')).toBeInTheDocument(); // not tied to one column
    expect(within(bad).getByText('Error')).toBeInTheDocument();
    // A warning is a note, not an error highlight.
    const warned = screen.getByText('OLD-1').closest('tr');
    expect(within(warned).getByText('OLD-1').closest('.imports-cell--warning')).toHaveTextContent(/This row will be skipped/);
    expect(within(warned).getByText('OLD-1').closest('.imports-cell--error')).toBeNull();
    // Narration has no heading in the file, so it has no column.
    expect(screen.queryByRole('columnheader', { name: 'Narration' })).not.toBeInTheDocument();

    const errorsOnly = screen.getByRole('button', { name: /^Errors only/ });
    expect(errorsOnly).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(errorsOnly);
    expect(errorsOnly).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Filter rows')).toHaveTextContent('With errors');
    await vi.waitFor(() => expect(screen.queryByText('CN-1')).not.toBeInTheDocument());
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/rows?status=error'))).toBe(true);
    expect(screen.getByRole('button', { name: 'Download rows with errors' })).toBeEnabled();
  });

  it('corrects a row in place: errors sit against the fields, and the dialog closes once the row is valid', async () => {
    let current = rows;
    const puts = [];
    mockFetch({
      'GET /api/imports/batches/7': () => batch(current === rows ? {} : { valid_rows: 3, error_rows: 0 }),
      'GET /api/imports/batches/7/rows': () => page(current),
      'PUT /api/imports/rows/72': (url, init) => {
        const { values } = JSON.parse(init.body);
        puts.push(values);
        if (values.quantity && !values.account) return { row: { ...rows[1], raw: { ...rows[1].raw, Qty: '10' }, errors: [{ path: 'account', message: 'Unknown account "AC9999"' }] }, batch: batch() };
        const fixed = { ...rows[1], status: 'valid', raw: { Account: 'AC0001', Type: 'BUY', Qty: '10', Ref: 'CN-2' }, errors: [] };
        current = [rows[0], fixed, rows[2]];
        return { row: fixed, batch: batch({ valid_rows: 3, error_rows: 0 }) };
      },
    });
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Correct row 3' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Correct row 3' })).toBeInTheDocument();
    const account = within(dialog).getByLabelText(/Account code/);
    const quantity = within(dialog).getByLabelText('Quantity');
    expect(account).toHaveValue('AC9999');
    expect(account).toHaveAttribute('aria-invalid', 'true');
    expect(within(dialog).getByText('Unknown account "AC9999"')).toBeInTheDocument();
    expect(within(dialog).getByText('"ten" is not a number')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Narration')).toHaveValue(''); // a field the file did not have can still be filled

    await userEvent.clear(quantity);
    await userEvent.type(quantity, '10');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save and validate row' }));
    // Still wrong: the dialog stays open with what is left.
    expect(await screen.findByText('Row 3 saved, but it still has errors')).toBeInTheDocument();
    expect(within(dialog).queryByText('"ten" is not a number')).not.toBeInTheDocument();
    expect(within(dialog).getByText('Unknown account "AC9999"')).toBeInTheDocument();
    expect(puts[0]).toEqual({ quantity: '10' }); // only what changed is sent

    await userEvent.clear(account);
    await userEvent.type(account, 'AC0001');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save and validate row' }));
    expect(await screen.findByText('Row 3 corrected')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(puts[1]).toEqual({ account: 'AC0001', quantity: '10' });
    await vi.waitFor(() => expect(screen.getByText('With errors').nextElementSibling).toHaveTextContent('0'));
    expect(screen.queryByText('AC9999')).not.toBeInTheDocument();
  });

  it('shows the uploader Submit for approval, with the consequence spelt out before it is sent', async () => {
    const fetchMock = mockFetch({
      'GET /api/imports/batches/7': batch(), 'GET /api/imports/batches/7/rows': page(rows),
      'POST /api/imports/batches/7/submit': batch({ status: 'pending_approval' }),
    });
    show(ops);
    const submit = await screen.findByRole('button', { name: 'Submit for approval' });
    expect(submit).toHaveClass('wc-btn--primary');
    // The next step is the only primary button; the rest is in the overflow menu.
    expect(screen.queryByRole('button', { name: 'Validate again' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Validate again', 'Discard batch']);
    expect(screen.getByRole('menuitem', { name: 'Discard batch' })).toHaveClass('is-danger');
    await userEvent.keyboard('{Escape}');
    for (const name of ['Approve', 'Reject', 'Post', 'Delete posted data']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();

    await userEvent.click(submit);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Submit this batch for approval?');
    expect(dialog).toHaveTextContent('2 valid rows will wait for a checker to approve. Rows cannot be corrected after this. 1 row with errors is left out.');
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/submit'))).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Submit for approval' }));
    expect(await screen.findByText('Batch submitted for approval')).toBeInTheDocument();
  });

  it('gives a checker Approve and Reject on a batch someone else uploaded, and asks for a reason to reject', async () => {
    const posts = [];
    mockFetch({
      'GET /api/imports/batches/7': batch({ status: 'pending_approval' }), 'GET /api/imports/batches/7/rows': page(rows),
      'POST /api/imports/batches/7/reject': (url, init) => {
        posts.push(JSON.parse(init.body));
        return batch({ status: 'rejected' });
      },
    });
    show(checker);
    expect(await screen.findByText('Awaiting approval')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toHaveClass('wc-btn--primary');
    expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument(); // nothing else is open to a checker
    expect(screen.queryByRole('button', { name: 'Post' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Correct row/ })).not.toBeInTheDocument(); // rows are frozen
    await userEvent.click(screen.getByRole('button', { name: 'Reject' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Nothing has been posted.');
    const confirm = within(dialog).getByRole('button', { name: 'Reject batch' });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/Reason/), 'Wrong value date');
    await userEvent.click(confirm);
    expect(await screen.findByText('Batch rejected')).toBeInTheDocument();
    expect(posts).toEqual([{ reason: 'Wrong value date' }]);
  });

  it('tells the uploader that someone else has to approve', async () => {
    mockFetch({ 'GET /api/imports/batches/7': batch({ status: 'pending_approval', uploaded_by: 1 }), 'GET /api/imports/batches/7/rows': page(rows) });
    show(admin);
    expect(await screen.findByText('You uploaded this batch, so another checker has to approve or reject it.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('posts an approved batch after saying what posting does', async () => {
    mockFetch({
      'GET /api/imports/batches/7': batch({ status: 'approved', approved_by_name: 'Test checker', approved_at: '2025-04-02T10:00:00Z' }), 'GET /api/imports/batches/7/rows': page(rows),
      'POST /api/imports/batches/7/post': batch({ status: 'posted', valid_rows: 0, posted_rows: 1, skipped_rows: 1, error_rows: 1 }),
    });
    show(ops);
    await userEvent.click(await screen.findByRole('button', { name: 'Post' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Post 2 rows?');
    expect(dialog).toHaveTextContent('2 transactions will be posted to client accounts, changing their holdings and cash.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Post batch' }));
    expect(await screen.findByText('Batch posted: 1 posted, 1 skipped, 1 with errors')).toBeInTheDocument();
  });

  it('asks a second person before deleting what a posted batch posted, and shows the request waiting', async () => {
    const request = {
      id: 71, kind: 'import_batch_delete', kind_label: 'Delete a posted import batch', target_table: 'import_batch', target_id: 7, target_label: 'Transactions: trades.csv (batch 7)',
      summary: 'Undo the 2 rows this batch posted', reason: 'Loaded twice', status: 'pending', requested_by: 7, requested_by_name: 'Test operator', requested_at: new Date().toISOString(),
      can_decide: false, can_withdraw: true,
    };
    let waiting = [];
    const posted = batch({ status: 'posted', valid_rows: 0, posted_rows: 2 });
    const fetchMock = mockFetch({
      'GET /api/imports/batches/7': posted, 'GET /api/imports/batches/7/rows': page(rows),
      'GET /api/action-requests': () => ({ rows: waiting, total: waiting.length }),
      'POST /api/imports/batches/7/delete': () => { waiting = [request]; return [202, { ...posted, pending_approval: true, action_request: request }]; },
    });
    show(ops);
    await userEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    expect(screen.getAllByRole('menuitem')).toHaveLength(1);
    const del = screen.getByRole('menuitem', { name: 'Ask to delete posted data' });
    expect(del).toHaveClass('is-danger');
    await userEvent.click(del);
    const dialog = screen.getByRole('dialog', { name: 'Ask to delete what this batch posted?' });
    expect(dialog).toHaveTextContent('Each of the 2 transactions this batch posted is reversed with a linked entry, so holdings and cash go back to what they were.');
    expect(dialog).toHaveTextContent('Nothing changes until someone else with the checker or administrator role approves.');
    expect(within(dialog).getByRole('button', { name: 'Send for approval' })).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/^Reason/), 'Loaded twice');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send for approval' }));
    expect(await screen.findByText('Sent for approval. It happens when someone else approves it.')).toBeInTheDocument();
    const sent = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/imports/batches/7/delete') && init?.method === 'POST');
    expect(JSON.parse(sent[1].body)).toEqual({ reason: 'Loaded twice' });
    const banner = (await screen.findByText('Waiting for approval: delete a posted import batch')).closest('.wc-banner');
    expect(banner).toHaveTextContent('Test operator asked just now: Undo the 2 rows this batch posted. Reason: Loaded twice');
    expect(within(banner).getByRole('button', { name: 'Withdraw request' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument(); // nothing else to do while it waits
  });

  it('shows the approver the rows in the way when approving the delete fails, as the one-step delete does', async () => {
    const request = {
      id: 71, kind: 'import_batch_delete', kind_label: 'Delete a posted import batch', target_table: 'import_batch', target_id: 7, target_label: 'Transactions: trades.csv (batch 7)',
      summary: 'Undo the 2 rows this batch posted', reason: 'Loaded twice', status: 'pending', requested_by: 7, requested_by_name: 'Test operator', requested_at: new Date().toISOString(),
      can_decide: true, can_withdraw: false,
    };
    let waiting = [request];
    mockFetch({
      'GET /api/imports/batches/7': batch({ status: 'posted', valid_rows: 0, posted_rows: 2 }), 'GET /api/imports/batches/7/rows': page(rows),
      'GET /api/action-requests': () => ({ rows: waiting, total: waiting.length }),
      'POST /api/action-requests/71/approve': () => {
        waiting = [];
        return [422, { error: {
          code: 'business_rule', message: 'This can no longer be done: This batch cannot be deleted because row 2 could not be undone. Nothing was changed. The request was closed as out of date; ask again if it is still needed.',
          details: [{ path: 'row 2', message: 'A later sale uses the units this purchase bought', row_no: 2 }],
        } }];
      },
    });
    show(checker);
    const waitingBanner = (await screen.findByText('Waiting for approval: delete a posted import batch')).closest('.wc-banner');
    await userEvent.click(within(waitingBanner).getByRole('button', { name: 'Approve' }));
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Approve this request?' })).getByRole('button', { name: 'Approve and do it' }));
    const refusal = (await screen.findByText(/This batch cannot be deleted because row 2 could not be undone/)).closest('.wc-banner');
    expect(refusal).toHaveAttribute('role', 'alert');
    expect(within(refusal).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Row 2: A later sale uses the units this purchase bought']);
    // The request was closed by the server, so its banner goes; the rows stay.
    expect(screen.queryByText('Waiting for approval: delete a posted import batch')).not.toBeInTheDocument();
  });

  it('deletes at once when the firm has switched the second approver off, and lists the rows in the way when the server refuses', async () => {
    mockFetch({
      'GET /api/imports/batches/7': batch({ status: 'posted', valid_rows: 0, posted_rows: 2 }), 'GET /api/imports/batches/7/rows': page(rows),
      'GET /api/action-requests/settings': { required: false, kinds: [] }, 'GET /api/action-requests': { rows: [], total: 0 },
      'POST /api/imports/batches/7/delete': [422, { error: { code: 'business_rule', message: 'This batch cannot be deleted because row 2 could not be undone. Nothing was changed.', details: [{ path: 'row 2', message: 'Only 45 held on 2024-10-05', row_no: 2 }] } }],
    });
    show(ops);
    await userEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    expect(screen.getAllByRole('menuitem')).toHaveLength(1);
    const del = await screen.findByRole('menuitem', { name: 'Delete posted data' });
    expect(del).toHaveClass('is-danger');
    expect(screen.queryByRole('button', { name: 'Post' })).not.toBeInTheDocument();
    await userEvent.click(del);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Each of the 2 transactions this batch posted is reversed with a linked entry, so holdings and cash go back to what they were.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete posted data' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('This batch cannot be deleted because row 2 could not be undone. Nothing was changed.');
    expect(alert).toHaveTextContent('Row 2: Only 45 held on 2024-10-05');
  });

  it('shows a viewer no actions at all', async () => {
    mockFetch({ 'GET /api/imports/batches/7': batch(), 'GET /api/imports/batches/7/rows': page(rows) });
    show(viewer);
    expect(await screen.findByText('AC9999')).toBeInTheDocument();
    for (const name of ['Submit for approval', 'More actions', 'Post', 'Approve', 'Reject']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Correct row/ })).not.toBeInTheDocument();
  });

  it('sends a statement to reconciliation instead of posting it', async () => {
    mockFetch({ 'GET /api/imports/batches/7': batch({ template_name: 'Custodian holdings statement', template_target: 'statement', postable: false, requires_approval: false }), 'GET /api/imports/batches/7/rows': page([]) });
    show(ops);
    expect(await screen.findByRole('button', { name: 'Start reconciliation' })).toHaveClass('wc-btn--primary');
    expect(screen.getByText('This is a statement. It is compared with the books in Reconciliation and never posted.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Post' })).not.toBeInTheDocument();
  });
});
