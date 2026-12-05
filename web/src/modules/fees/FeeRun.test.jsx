import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { FeeRun } from './FeeRun.jsx';
import { FeeRuns } from './FeeRuns.jsx';
import { Invoices } from './Invoices.jsx';

afterEach(() => vi.unstubAllGlobals());

const line = {
  id: 11, component: 'management', description: 'Management fee on average daily value', basis_amount: '1285714.2857', rate_pct: '1.000000', days: 91, amount: '3205.4800', distributor_share: '0.0000', sort_order: 0,
  detail: { kind: 'slab_fee', valuation_basis: 'average_daily', slab_mode: 'stepped', day_basis: '365', annual_fee: '12857.1429', tranches: [{ from_value: '0', to_value: null, rate_pct: '1', portion: '1285714.2857', annual_fee: '12857.1429', fee: '3205.4795' }] },
};
const invoice = {
  id: 5, fee_run_id: 3, number: 'INV/2024-25/0001', account_id: 1, account_code: 'AC001', account_name: 'Sample Account', owner_name: 'Sample Owner', fee_template_name: 'Standard',
  period_from: '2024-04-01', period_to: '2024-06-30', invoice_date: '2024-06-30', status: 'draft', subtotal: '3205.4800', tax_rate_pct: '18.000000', tax: '576.9900', total: '3782.4700',
  distributor_share: '0.0000', credited: '0.0000', credited_total: '0', detail: { notes: ['No performance fee: the unit value 99.5000 is not above the threshold 100.0000'] }, lines: [line], credit_notes: [],
};
const runWith = (status, extra = {}) => ({
  id: 3, period_from: '2024-04-01', period_to: '2024-06-30', components: ['management', 'performance'], scope_label: 'All clients', status, account_count: 1,
  subtotal: '3205.4800', tax: '576.9900', total: '3782.4700', distributor_share: '0.0000', created_by: 3, created_by_name: 'Maker User', created_at: '2024-07-01T09:00:00Z',
  warnings: [{ kind: 'skipped', account_code: 'AC002', account_name: 'Other Account', message: 'No fee template is assigned to this account' }],
  invoices: [{ ...invoice, status: status === 'draft' ? 'draft' : status }], ...extra,
});
const both = { id: 7, login: 'opschk', name: 'Ops and checker', roles: ['operations', 'checker'] };
const show = (user = both) => render(
  <Providers route="/fees/runs/3" user={user}>
    <Routes><Route path="/fees/runs/:id" element={<FeeRun />} /></Routes>
  </Providers>,
);

describe('fee run review', () => {
  it('shows invoices, totals, warnings and how a line was reached', async () => {
    mockFetch({ 'GET /api/fees/runs/3': runWith('draft') });
    show();
    expect(await screen.findByRole('heading', { name: 'Fee run 3' })).toBeInTheDocument();
    expect(screen.getByText('Draft, pending approval')).toBeInTheDocument();
    expect(screen.getByText('1 account was not billed.')).toBeInTheDocument();
    expect(screen.getByText(/AC002 Other Account: No fee template is assigned/)).toBeInTheDocument();
    const row = screen.getByRole('button', { name: 'AC001 Sample Account' }).closest('tr');
    expect(within(row).getByText('3,205.48')).toBeInTheDocument();
    expect(within(row).getByText('576.99')).toBeInTheDocument();
    expect(within(row).getByText('3,782.47')).toBeInTheDocument();

    expect(screen.getByRole('button', { name: 'AC001 Sample Account' })).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(screen.getByRole('button', { name: 'AC001 Sample Account' }));
    expect(screen.getByRole('button', { name: 'AC001 Sample Account' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Average daily value: 12,85,714.29')).toBeInTheDocument();
    expect(screen.getByText('Slab 0 and above: 12,85,714.29 at 1% = 12,857.14 a year')).toBeInTheDocument();
    expect(screen.getByText('12,857.14 a year x 91 days / 365 = 3,205.48')).toBeInTheDocument();
    expect(screen.getByText('GST at 18% on 3,205.48')).toBeInTheDocument();
    expect(screen.getByText(/No performance fee: the unit value/)).toBeInTheDocument();
  });

  it('goes from approve to post with a confirmation at each step', async () => {
    const fetchMock = mockFetch({
      'GET /api/fees/runs/3': runWith('draft'),
      'POST /api/fees/runs/3/approve': runWith('approved', { approved_by_name: 'Ops and checker', approved_at: '2024-07-02T09:00:00Z' }),
      'POST /api/fees/runs/3/post': runWith('posted', {
        posted_by_name: 'Ops and checker', posted_at: '2024-07-02T10:00:00Z',
        warnings: [{ kind: 'insufficient_cash', account_code: 'AC001', account_name: 'Sample Account', message: 'Cash 1000.00 on 2024-06-30 is less than the invoice total 3782.47' }],
      }),
    });
    show();
    expect(screen.queryByRole('button', { name: 'Post to ledger' })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    let dialog = screen.getByRole('dialog', { name: 'Approve this fee run?' });
    expect(dialog).toHaveTextContent('1 invoice for 1 Apr 2024 to 30 Jun 2024, 3,782.47 in all, become approved. Nothing is posted yet');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve run' }));
    expect(await screen.findByText('Fee run approved')).toBeInTheDocument();
    expect(screen.getByText('Approved, not posted')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Post to ledger' }));
    dialog = screen.getByRole('dialog', { name: 'Post this fee run to the ledger?' });
    expect(dialog).toHaveTextContent("each account's bank is reduced by its invoice total, 3,782.47 in all, dated 30 Jun 2024");
    await userEvent.click(within(dialog).getByRole('button', { name: 'Post fee run' }));
    expect(await screen.findByText('Fee run posted')).toBeInTheDocument();
    expect(screen.getByText('1 account does not hold enough cash for the invoice.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Post to ledger' })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => String(url).split('/api')[1])).toEqual(['/fees/runs/3/approve', '/fees/runs/3/post']);

    // cancelling a posted run says what is reversed, needs a reason and goes to a second person
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Ask to cancel run' }));
    dialog = screen.getByRole('dialog', { name: 'Ask to cancel this fee run?' });
    expect(dialog).toHaveTextContent('Every transaction this run posted is reversed');
    expect(dialog).toHaveTextContent('Nothing changes until someone else with the checker or administrator role approves.');
    expect(within(dialog).getByRole('button', { name: 'Send for approval' })).toBeDisabled();
  });

  it('asks a second person to cancel a posted run, shows the request waiting and lets a checker approve it', async () => {
    const request = {
      id: 31, kind: 'fee_run_cancel', kind_label: 'Cancel a posted fee run', target_table: 'fee_run', target_id: 3, target_label: 'Fee run 3', summary: 'Reverse 1 posted invoice, 3,782.47 in all',
      reason: 'Billed on the wrong template', status: 'pending', requested_by: 9, requested_by_name: 'Test operator', requested_at: new Date().toISOString(), can_decide: false, can_withdraw: true,
    };
    let waiting = [];
    let status = 'posted';
    const fetchMock = mockFetch({
      'GET /api/fees/runs/3': () => runWith(status),
      'GET /api/action-requests/settings': { required: true, kinds: [] },
      'GET /api/action-requests': () => ({ rows: waiting, total: waiting.length }),
      'POST /api/fees/runs/3/cancel': () => { waiting = [request]; return [202, { pending_approval: true, action_request: request }]; },
      'POST /api/action-requests/31/approve': () => { waiting = []; status = 'cancelled'; return { request: { ...request, status: 'approved' }, result: runWith('cancelled') }; },
    });
    const view = show({ id: 9, login: 'ops', name: 'Test operator', roles: ['operations'] });
    await userEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Ask to cancel run' }));
    const dialog = screen.getByRole('dialog', { name: 'Ask to cancel this fee run?' });
    await userEvent.type(within(dialog).getByLabelText(/^Reason/), 'Billed on the wrong template');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send for approval' }));
    expect(await screen.findByText('Sent for approval. It happens when someone else approves it.')).toBeInTheDocument();
    const sent = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/fees/runs/3/cancel') && init?.method === 'POST');
    expect(JSON.parse(sent[1].body)).toEqual({ reason: 'Billed on the wrong template' });

    // The run is still posted; the page says who asked and why, and offers the person who asked a way back.
    const banner = (await screen.findByText('Waiting for approval: cancel a posted fee run')).closest('.wc-banner');
    expect(banner).toHaveTextContent('Test operator asked just now: Reverse 1 posted invoice, 3,782.47 in all. Reason: Billed on the wrong template');
    expect(banner).toHaveTextContent('Someone else with the checker or administrator role has to approve it.');
    expect(within(banner).getByRole('button', { name: 'Withdraw request' })).toBeInTheDocument();
    expect(within(banner).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument(); // cannot be asked for twice
    view.unmount();

    // A checker who did not ask sees Approve and Reject on the same banner.
    waiting = [{ ...request, can_decide: true, can_withdraw: false }];
    show({ id: 2, login: 'chk', name: 'Test checker', roles: ['checker'] });
    const forChecker = (await screen.findByText('Waiting for approval: cancel a posted fee run')).closest('.wc-banner');
    expect(within(forChecker).getByRole('button', { name: 'Reject' })).toBeInTheDocument();
    await userEvent.click(within(forChecker).getByRole('button', { name: 'Approve' }));
    const confirm = screen.getByRole('dialog', { name: 'Approve this request?' });
    expect(confirm).toHaveTextContent('Reverse 1 posted invoice, 3,782.47 in all. This is done as soon as you approve');
    await userEvent.click(within(confirm).getByRole('button', { name: 'Approve and do it' }));
    expect(await screen.findByText('Approved and done: Cancel a posted fee run')).toBeInTheDocument();
    expect(await screen.findByText(/This run was cancelled/)).toBeInTheDocument();
    expect(screen.queryByText('Waiting for approval: cancel a posted fee run')).not.toBeInTheDocument();
  });

  it('does not offer approval to the person who created the run', async () => {
    mockFetch({ 'GET /api/fees/runs/3': runWith('draft', { created_by: 7 }) });
    show();
    expect(await screen.findByText(/You created this run, so someone else with the checker role has to approve it/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('reports a failed post and leaves the run as it was', async () => {
    mockFetch({
      'GET /api/fees/runs/3': runWith('approved'),
      'POST /api/fees/runs/3/post': [422, { error: { code: 'business_rule', message: '1 account does not hold enough cash for the invoice: AC001' } }],
    });
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Post to ledger' }));
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Post this fee run to the ledger?' })).getByRole('button', { name: 'Post fee run' }));
    expect(await screen.findByText('1 account does not hold enough cash for the invoice: AC001')).toBeInTheDocument();
    expect(screen.getByText('Approved, not posted')).toBeInTheDocument();
  });
});

describe('fee runs list', () => {
  it('creates a run for the chosen preset, components and coverage', async () => {
    const fetchMock = mockFetch({
      'GET /api/fees/runs': { rows: [runWith('posted')], total: 1 },
      'GET /api/meta/context': { name: 'Sample Capital', base_currency: 'INR', processing_date: '2025-05-14' },
      'POST /api/fees/runs': [422, { error: { code: 'business_rule', message: 'An account has already been billed for an overlapping period: AC001 management fee in INV/2024-25/0001', details: [{ path: 'account.1.management', message: 'Already billed in INV/2024-25/0001' }] } }],
    });
    render(<Providers route="/fees/runs"><FeeRuns /></Providers>);
    expect(await screen.findByText('1 Apr 2024 to 30 Jun 2024')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'New fee run' }));
    const dialog = screen.getByRole('dialog', { name: 'New fee run' });
    expect(within(dialog).getByText('All clients')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Last financial year' }));
    expect(within(dialog).getByRole('radio', { name: 'Last financial year' })).toBeChecked();
    const from = within(dialog).getByLabelText(/^From/);
    expect(from.value).toMatch(/^\d{4}-04-01$/);
    await userEvent.click(within(dialog).getByLabelText('Exit load'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create draft run' }));
    expect(await within(dialog).findByText('The run was not created.')).toBeInTheDocument();
    expect(within(dialog).getByText('Already billed in INV/2024-25/0001')).toBeInTheDocument();
    const body = JSON.parse(fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/api/fees/runs') && init?.method === 'POST')[1].body);
    expect(body).toMatchObject({ scope_kind: 'firm', components: ['management', 'performance', 'entry_load'] });
    expect(body.to).toMatch(/^\d{4}-03-31$/);
  });
});

describe('invoices', () => {
  const posted = { ...invoice, status: 'posted', open_to_credit: '3205.4800' };
  it('lists, filters, opens an invoice and asks for a credit note, which then waits for a second person', async () => {
    const request = {
      id: 41, kind: 'fee_credit_note', kind_label: 'Fee credit note', target_table: 'invoice', target_id: 5, target_label: 'Invoice INV/2024-25/0001 (AC001)',
      summary: 'Credit 1,000.00 of fees and 180.00 of tax back to the account', reason: 'Goodwill', status: 'pending', requested_by: 7, requested_by_name: 'Test operator',
      requested_at: new Date().toISOString(), can_decide: false, can_withdraw: true,
    };
    let waiting = [];
    const fetchMock = mockFetch({
      'GET /api/action-requests': () => ({ rows: waiting, total: waiting.length }),
      'GET /api/fees/invoices': (url) => ({
        rows: url.includes('status=cancelled') ? [] : [posted], total: url.includes('status=cancelled') ? 0 : 1, page: 1, pageSize: 50,
        totals: { subtotal: '3205.4800', tax: '576.9900', total: '3782.4700' },
      }),
      'GET /api/fees/invoices/5': posted,
      'POST /api/fees/invoices/5/credit-notes': () => { waiting = [request]; return [202, { pending_approval: true, action_request: request }]; },
    });
    render(<Providers route="/fees/invoices"><Invoices /></Providers>);
    const row = (await screen.findByText('INV/2024-25/0001')).closest('tr');
    expect(within(row).getByText('AC001')).toBeInTheDocument();
    expect(within(row).getByText('3,782.47')).toBeInTheDocument();
    expect(within(row).getByText('Posted')).toBeInTheDocument();

    await userEvent.click(row);
    const dialog = await screen.findByRole('dialog', { name: 'Invoice INV/2024-25/0001' });
    expect(await within(dialog).findByText('Average daily value: 12,85,714.29')).toBeInTheDocument();
    expect(within(dialog).getByText(/Up to 3,205.48 of fees can still be credited/)).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText(/^Fee to credit/), '1000');
    await userEvent.type(within(dialog).getByLabelText(/^Reason/), 'Goodwill');
    expect(within(dialog).getByText(/The note is issued when someone else with the checker or administrator role approves it/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send for approval' }));
    expect(await screen.findByText('Sent for approval. It happens when someone else approves it.')).toBeInTheDocument();
    const sent = fetchMock.mock.calls.find(([url, init]) => String(url).includes('/credit-notes') && init?.method === 'POST');
    expect(JSON.parse(sent[1].body)).toEqual({ amount: '1000', reason: 'Goodwill' });
    // The invoice now shows the request waiting, and the form is gone until it is decided.
    const banner = (await within(dialog).findByText('Waiting for approval: fee credit note')).closest('.wc-banner');
    expect(banner).toHaveTextContent('Test operator asked just now: Credit 1,000.00 of fees and 180.00 of tax back to the account. Reason: Goodwill');
    expect(within(banner).getByRole('button', { name: 'Withdraw request' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Send for approval' })).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Close' }).pop());

    await userEvent.click(screen.getByRole('button', { name: 'Filter by status' }));
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Cancelled' }));
    expect(await screen.findByText('No invoices match these filters')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('status=cancelled'))).toBe(true);
  });

  it('opens the invoice named in the address, and issues at once when the firm has switched the second approver off', async () => {
    mockFetch({
      'GET /api/fees/invoices': { rows: [posted], total: 1, page: 1, pageSize: 50, totals: { subtotal: '3205.4800', tax: '576.9900', total: '3782.4700' } },
      'GET /api/fees/invoices/5': posted,
      'GET /api/action-requests/settings': { required: false, kinds: [] },
      'GET /api/action-requests': { rows: [], total: 0 },
      'POST /api/fees/invoices/5/credit-notes': [201, { id: 1, number: 'CN/2024-25/0001', amount: '1000.0000', tax: '180.0000', total: '1180.0000' }],
    });
    render(<Providers route="/fees/invoices?invoice=5"><Invoices /></Providers>);
    const dialog = await screen.findByRole('dialog', { name: 'Invoice INV/2024-25/0001' });
    await userEvent.type(await within(dialog).findByLabelText(/^Fee to credit/), '1000');
    await userEvent.type(within(dialog).getByLabelText(/^Reason/), 'Goodwill');
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Issue credit note' }));
    expect(await screen.findByText('Credit note CN/2024-25/0001 issued')).toBeInTheDocument();
  });
});
