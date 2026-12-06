import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { Approvals } from './Approvals.jsx';

const checker = { id: 2, login: 'chk', name: 'Test checker', roles: ['checker'] };

const pendingRows = [
  { resource: 'accounts', resource_label: 'Account', id: 12, label: 'Sample growth account', updated_at: '2026-03-10T09:00:00Z', updated_by: 7, changed_by: 'Test operator', can_decide: true },
  { resource: 'fee-templates', resource_label: 'Fee template', id: 4, label: 'Standard advisory', updated_at: '2026-03-10T10:00:00Z', updated_by: 2, changed_by: 'Test checker', can_decide: false },
  { resource: 'accounts', resource_label: 'Account', id: 15, label: 'Sample income account', updated_at: '2026-03-11T09:00:00Z', updated_by: 7, changed_by: 'Test operator', can_decide: true },
];

/** A pending list that drops a row once it has been decided, like the server. */
function inbox(initial = pendingRows) {
  let rows = initial;
  const decided = (resource, id) => (url, init) => {
    rows = rows.filter((r) => !(r.resource === resource && r.id === id));
    return { id, approval_status: String(url).endsWith('approve') ? 'approved' : 'rejected', body: init.body };
  };
  return {
    'GET /api/approvals/pending': () => ({ rows, total: rows.length }),
    'GET /api/action-requests': { rows: [], total: 0 },
    'POST /api/accounts/12/approve': decided('accounts', 12),
    'POST /api/accounts/15/reject': decided('accounts', 15),
  };
}

const show = (user = checker) =>
  render(
    <Providers route="/approvals" user={user}>
      <Approvals />
    </Providers>,
  );

afterEach(() => vi.unstubAllGlobals());

describe('Approvals', () => {
  it('groups what is waiting by record type with counts and links to each record', async () => {
    mockFetch(inbox());
    show();

    const accounts = (await screen.findByRole('heading', { name: /^Account/ })).closest('section');
    expect(within(accounts).getByText('2 waiting')).toBeInTheDocument();
    expect(within(accounts).getByRole('link', { name: 'Sample growth account' })).toHaveAttribute('href', '/r/accounts/12');
    expect(within(accounts).getByRole('link', { name: 'Sample income account' })).toHaveAttribute('href', '/r/accounts/15');

    const fees = screen.getByRole('heading', { name: /^Fee template/ }).closest('section');
    expect(within(fees).getByText('1 waiting')).toBeInTheDocument();
    expect(within(fees).getByRole('link', { name: 'Standard advisory' })).toHaveAttribute('href', '/r/fee-templates/4');
    expect(screen.getByText('3 changes are waiting.')).toBeInTheDocument();
  });

  it('approves a record and removes it from the inbox', async () => {
    const fetchMock = mockFetch(inbox());
    show();

    await userEvent.click(await screen.findByRole('button', { name: 'Approve Sample growth account' }));

    expect(await screen.findByText('Account Sample growth account approved')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url, init]) => String(url) === '/api/accounts/12/approve' && init.method === 'POST')).toBe(true);
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Sample growth account' })).not.toBeInTheDocument());
    expect(screen.getByRole('link', { name: 'Sample income account' })).toBeInTheDocument();
  });

  it('rejects only with a reason and sends it', async () => {
    const fetchMock = mockFetch(inbox());
    show();

    await userEvent.click(await screen.findByRole('button', { name: 'Reject Sample income account' }));
    const dialog = screen.getByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Reject' });
    expect(confirm).toBeDisabled();

    await userEvent.type(within(dialog).getByLabelText(/^Reason/), '  Wrong custodian  ');
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);

    expect(await screen.findByText('Account Sample income account rejected')).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/accounts/15/reject');
    expect(JSON.parse(call[1].body)).toEqual({ reason: 'Wrong custodian' });
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Sample income account' })).not.toBeInTheDocument());
  });

  it('disables the buttons on your own change and says why', async () => {
    mockFetch(inbox());
    show();

    const own = (await screen.findByRole('link', { name: 'Standard advisory' })).closest('tr');
    expect(within(own).getByText('You made this change')).toBeInTheDocument();
    expect(within(own).getByRole('button', { name: 'Approve Standard advisory' })).toBeDisabled();
    expect(within(own).getByRole('button', { name: 'Reject Standard advisory' })).toBeDisabled();

    const other = screen.getByRole('link', { name: 'Sample growth account' }).closest('tr');
    expect(within(other).getByRole('button', { name: 'Approve Sample growth account' })).toBeEnabled();
    expect(within(other).queryByText('You made this change')).not.toBeInTheDocument();
  });

  it('disables every button for a user without the checker or administrator role', async () => {
    mockFetch(inbox());
    show({ id: 9, login: 'ops', name: 'Test operator', roles: ['operations'] });

    await screen.findByRole('link', { name: 'Sample growth account' });
    // Not a checker: no approve or reject buttons at all, only the way to the record.
    expect(screen.queryByRole('button', { name: /^(Approve|Reject) / })).not.toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /^Open / }).length).toBeGreaterThan(0);
    expect(screen.getByText(/Only a checker or an administrator can decide, so you can open each record but not approve it/)).toBeInTheDocument();
  });

  it('lets an administrator decide', async () => {
    mockFetch(inbox());
    show({ id: 1, login: 'admin', name: 'Test admin', roles: ['admin'] });
    expect(await screen.findByRole('button', { name: 'Approve Sample growth account' })).toBeEnabled();
  });

  it('reports a refusal from the server and keeps the record in the inbox', async () => {
    mockFetch({
      ...inbox(),
      'POST /api/accounts/12/approve': [403, { error: { code: 'forbidden', message: 'You cannot approve or reject your own change' } }],
    });
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve Sample growth account' }));
    expect(await screen.findByText('You cannot approve or reject your own change')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sample growth account' })).toBeInTheDocument();
  });

  it('says so when nothing is waiting', async () => {
    mockFetch({ 'GET /api/approvals/pending': { rows: [], total: 0 }, 'GET /api/action-requests': { rows: [], total: 0 } });
    show();
    expect(await screen.findByText('Nothing is waiting for approval')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });
});

describe('Approvals: actions waiting for a second approver', () => {
  const request = (extra = {}) => ({
    id: 31, kind: 'fee_credit_note', kind_label: 'Fee credit note', target_table: 'invoice', target_id: 5, target_label: 'Invoice INV/2024-25/0001 (AC001)', target_path: '/fees/invoices?invoice=5',
    summary: 'Credit 1,000.00 of fees and 180.00 of tax back to the account', reason: 'Statements reached the client late', status: 'pending', requested_by: 7, requested_by_name: 'Test operator',
    requested_at: '2026-03-10T09:00:00Z', can_decide: true, can_withdraw: false, ...extra,
  });
  const nav = request({ id: 32, kind: 'nav_supersede', kind_label: 'Supersede a published NAV', target_table: 'fund_nav', target_id: 21, target_label: 'Sample Growth Fund: NAV of 2026-03-31', target_path: '/funds/4?tab=nav', summary: 'Replace the published NAV per unit of 10.500000 with 10.51', reason: 'Late price' });

  /** An inbox with nothing but requests; a decided one drops out, like the server. */
  function requestsInbox(initial) {
    let rows = initial;
    const decided = (id, body) => () => { rows = rows.filter((r) => r.id !== id); return body; };
    return {
      'GET /api/approvals/pending': { rows: [], total: 0 },
      'GET /api/action-requests': () => ({ rows, total: rows.length }),
      'POST /api/action-requests/31/approve': decided(31, { request: request({ status: 'approved' }), result: { id: 1, number: 'CN/2024-25/0001' } }),
      'POST /api/action-requests/32/reject': decided(32, { ...nav, status: 'rejected' }),
      'POST /api/action-requests/31/withdraw': decided(31, request({ status: 'withdrawn' })),
    };
  }

  it('lists each request with what it does, who asked and why, linked to the object', async () => {
    mockFetch(requestsInbox([request(), nav]));
    show();
    const card = (await screen.findByRole('heading', { name: 'Actions waiting for a second approver' })).closest('section');
    expect(within(card).getByText('2 waiting')).toBeInTheDocument();
    const row = within(card).getByRole('link', { name: 'Invoice INV/2024-25/0001 (AC001)' }).closest('tr');
    expect(within(card).getByRole('link', { name: 'Invoice INV/2024-25/0001 (AC001)' })).toHaveAttribute('href', '/fees/invoices?invoice=5');
    expect(row).toHaveTextContent('Fee credit note');
    expect(row).toHaveTextContent('Credit 1,000.00 of fees and 180.00 of tax back to the account');
    expect(row).toHaveTextContent('Reason: Statements reached the client late');
    expect(row).toHaveTextContent('Test operator');
    // Dates inside a label are shown the way the rest of the app shows them.
    expect(within(card).getByRole('link', { name: 'Sample Growth Fund: NAV of 31 Mar 2026' })).toHaveAttribute('href', '/funds/4?tab=nav');
    expect(screen.queryByText('Nothing is waiting for approval')).not.toBeInTheDocument();
  });

  it('approves after saying what will happen, and the request leaves the inbox', async () => {
    const fetchMock = mockFetch(requestsInbox([request(), nav]));
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve fee credit note, Invoice INV/2024-25/0001 (AC001)' }));
    const dialog = screen.getByRole('dialog', { name: 'Approve: fee credit note?' });
    expect(dialog).toHaveTextContent('Credit 1,000.00 of fees and 180.00 of tax back to the account. This is done as soon as you approve, and recorded with your name and Test operator\'s.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve and do it' }));
    expect(await screen.findByText('Approved and done: Fee credit note')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url, init]) => String(url) === '/api/action-requests/31/approve' && init.method === 'POST')).toBe(true);
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Invoice INV/2024-25/0001 (AC001)' })).not.toBeInTheDocument());
    expect(screen.getByRole('link', { name: 'Sample Growth Fund: NAV of 31 Mar 2026' })).toBeInTheDocument();
  });

  it('rejects only with a reason and sends it', async () => {
    const fetchMock = mockFetch(requestsInbox([request(), nav]));
    show();
    await userEvent.click(await screen.findByRole('button', { name: /^Reject supersede a published nav/ }));
    const dialog = screen.getByRole('dialog', { name: 'Reject this request?' });
    const confirm = within(dialog).getByRole('button', { name: 'Reject request' });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/^Reason/), '  The price was right  ');
    await userEvent.click(confirm);
    expect(await screen.findByText('Request rejected')).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/action-requests/32/reject');
    expect(JSON.parse(call[1].body)).toEqual({ reason: 'The price was right' });
  });

  it('offers the person who asked Withdraw and nothing else, and everyone else only the way to the object', async () => {
    mockFetch(requestsInbox([request({ can_decide: false, can_withdraw: true }), { ...nav, can_decide: false }]));
    show({ id: 7, login: 'ops', name: 'Test operator', roles: ['operations'] });
    const own = (await screen.findByRole('link', { name: 'Invoice INV/2024-25/0001 (AC001)' })).closest('tr');
    expect(within(own).getByText('You asked for this')).toBeInTheDocument();
    expect(within(own).queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument();
    const other = screen.getByRole('link', { name: 'Sample Growth Fund: NAV of 31 Mar 2026' }).closest('tr');
    expect(within(other).queryByRole('button')).not.toBeInTheDocument();
    expect(within(other).getByRole('link', { name: /^Open supersede a published nav/ })).toHaveAttribute('href', '/funds/4?tab=nav');
    await userEvent.click(within(own).getByRole('button', { name: /^Withdraw fee credit note/ }));
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Withdraw this request?' })).getByRole('button', { name: 'Withdraw request' }));
    expect(await screen.findByText('Request withdrawn')).toBeInTheDocument();
  });

  it('reports a request the books have overtaken and shows what is waiting now', async () => {
    mockFetch({
      ...requestsInbox([request()]),
      'POST /api/action-requests/31/approve': [422, { error: { code: 'business_rule', message: 'This can no longer be done: Only a posted invoice can be credited. The request was closed as out of date; ask again if it is still needed.' } }],
    });
    show();
    await userEvent.click(await screen.findByRole('button', { name: /^Approve fee credit note/ }));
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Approve: fee credit note?' })).getByRole('button', { name: 'Approve and do it' }));
    expect(await screen.findByText(/This can no longer be done: Only a posted invoice can be credited/)).toBeInTheDocument();
  });

  it('keeps the rows that stopped an import delete on the page, with the way to the batch, after the request has closed', async () => {
    const del = request({
      id: 40, kind: 'import_batch_delete', kind_label: 'Delete a posted import batch', target_table: 'import_batch', target_id: 7, target_label: 'Transactions: trades.csv (batch 7)',
      target_path: '/imports/batches/7', summary: 'Undo the 3 rows this batch posted', reason: 'Loaded twice',
    });
    let rows = [del];
    mockFetch({
      'GET /api/approvals/pending': { rows: [], total: 0 },
      'GET /api/action-requests': () => ({ rows, total: rows.length }),
      // The server closes the request as out of date and answers with the rows in the way.
      'POST /api/action-requests/40/approve': () => {
        rows = [];
        return [422, { error: {
          code: 'business_rule', message: 'This can no longer be done: This batch cannot be deleted because rows 2, 4 could not be undone. Nothing was changed. The request was closed as out of date; ask again if it is still needed.',
          details: [{ path: 'row 2', message: 'A later sale uses the units this purchase bought', row_no: 2 }, { path: 'row 4', message: 'The period is closed', row_no: 4 }],
        } }];
      },
    });
    show();
    await userEvent.click(await screen.findByRole('button', { name: /^Approve delete a posted import batch/ }));
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Approve: delete a posted import batch?' })).getByRole('button', { name: 'Approve and do it' }));
    const banner = (await screen.findByText('Not done: delete a posted import batch, Transactions: trades.csv (batch 7)')).closest('.wc-banner');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('rows 2, 4 could not be undone. Nothing was changed.');
    expect(within(banner).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Row 2: A later sale uses the units this purchase bought', 'Row 4: The period is closed']);
    expect(within(banner).getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/imports/batches/7');
    // The request is gone from the inbox; the list stays until it is dismissed.
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Actions waiting for a second approver' })).not.toBeInTheDocument());
    expect(within(banner).getAllByRole('listitem')).toHaveLength(2);
    await userEvent.click(within(banner).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/^Not done:/)).not.toBeInTheDocument();
  });

  it('shows them above the record changes when both are waiting, and says so when they cannot be loaded', async () => {
    mockFetch({ ...inbox(), 'GET /api/action-requests': { rows: [nav], total: 1 } });
    const view = show();
    expect(await screen.findByRole('heading', { name: 'Actions waiting for a second approver' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sample growth account' })).toBeInTheDocument();
    view.unmount();
    mockFetch({ ...inbox(), 'GET /api/action-requests': [500, { error: { code: 'server_error', message: 'Something went wrong' } }] });
    show();
    expect(await screen.findByText('The actions waiting for a second approver could not be loaded.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sample growth account' })).toBeInTheDocument();
  });
});
