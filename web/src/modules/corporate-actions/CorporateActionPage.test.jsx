import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { CorporateActionPage } from './CorporateActionPage.jsx';

const action = (o = {}) => ({
  id: 31, kind: 'dividend', kind_label: 'Cash dividend', security_id: 4, security_code: 'COBALT', security_name: 'Cobalt Foods', new_security_id: null,
  ex_date: '2025-01-15', payment_date: '2025-01-31', holding_date: '2025-01-14', posting_date: '2025-01-31', rate: '2.500000', rate_is_percent: false, tds_rate: '10.000000',
  taxable: true, fraction_handling: 'drop', payload: {}, status: 'approved', approval_status: 'approved', created_by: 3, updated_by: 3, accounts_applied: 0, accounts_failed: 0, ...o,
});
const entitlementRows = [
  { account_id: 1, account_code: 'AC001', account_name: 'Meridian Trust', holding: '200.000000', entitled_quantity: '0.000000', cash: '500.0000', tds: '50.0000', net_cash: '450.0000', fraction: '0.000000', fraction_cash: '0.0000', application_status: null },
  { account_id: 2, account_code: 'AC002', account_name: 'Lakeside Family', holding: '40.000000', entitled_quantity: '0.000000', cash: '100.0000', tds: '10.0000', net_cash: '90.0000', fraction: '0.000000', fraction_cash: '0.0000', application_status: null },
];
const totals = { accounts: 2, applied: 0, to_apply: 2, holding: '240.000000', entitled_quantity: '0.000000', cash: '600.0000', tds: '60.0000', net_cash: '540.0000', fraction_cash: '0.0000' };

function setup({ row = action(), applications = [], extra = {} } = {}) {
  const state = { row, applications };
  const fetchMock = mockFetch({
    'GET /api/corporate-actions/31/full': () => state.row,
    'GET /api/corporate-actions/31/entitlements': { corporate_action: state.row, holding_date: '2025-01-14', posting_date: '2025-01-31', rows: entitlementRows, totals },
    'GET /api/corporate-actions/31/applications': () => ({ rows: state.applications }),
    ...extra,
  });
  return { state, fetchMock };
}

function show(user) {
  return render(
    <Providers route="/corporate-actions/31" user={user}>
      <Routes>
        <Route path="/corporate-actions/:id" element={<CorporateActionPage />} />
      </Routes>
    </Providers>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('CorporateActionPage', () => {
  it('shows the terms, the explanation and the entitlement of each account', async () => {
    setup();
    show();
    expect(await screen.findByRole('heading', { name: 'Cash dividend: Cobalt Foods' })).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('Each holder receives 2.50 a share on the shares held at the close of the day before the ex-date, paid on 31 Jan 2025.');
    expect(screen.getByText('Holders as of').nextElementSibling).toHaveTextContent('14 Jan 2025');

    const row = (await screen.findByText('Meridian Trust')).closest('tr');
    expect(within(row).getByText('200')).toBeInTheDocument();
    expect(within(row).getByText('500.00')).toBeInTheDocument();
    expect(within(row).getByText('50.00')).toBeInTheDocument();
    expect(within(row).getByText('Not applied')).toBeInTheDocument();
    expect(screen.getByText('2 accounts')).toBeInTheDocument();
    expect(screen.getByText('600.00')).toBeInTheDocument();
  });

  it('asks before applying, summarising accounts and totals, then shows the results', async () => {
    const user = userEvent.setup();
    let applied = false;
    const { state, fetchMock } = setup({
      extra: {
        'POST /api/corporate-actions/31/apply': () => {
          applied = true;
          state.row = action({ accounts_applied: 1, accounts_failed: 1 });
          state.applications = [
            { id: 1, account_id: 1, account_code: 'AC001', account_name: 'Meridian Trust', status: 'applied', entitled_quantity: '0.000000', txn_ids: [11, 12], result: { cash: '500.0000' }, error: null },
            { id: 2, account_id: 2, account_code: 'AC002', account_name: 'Lakeside Family', status: 'failed', entitled_quantity: '0.000000', txn_ids: [], result: null, error: 'Account AC002 is suspended; only active accounts can transact' },
          ];
          return { corporate_action_id: 31, status: 'approved', applied: 1, skipped: 0, failed: 1, already_applied: 0, results: [] };
        },
      },
    });
    show();
    await screen.findByText('Meridian Trust');
    await user.click(screen.getByRole('button', { name: 'Apply to all accounts' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Apply to 2 accounts?' })).toBeInTheDocument();
    expect(within(dialog).getByText('Accounts to apply').nextElementSibling).toHaveTextContent('2');
    expect(within(dialog).getByText('Total holding').nextElementSibling).toHaveTextContent('240');
    expect(within(dialog).getByText('Cash received').nextElementSibling).toHaveTextContent('600.00');
    expect(within(dialog).getByText('Tax deducted').nextElementSibling).toHaveTextContent('60.00');
    expect(within(dialog).getByText('Transactions dated').nextElementSibling).toHaveTextContent('31 Jan 2025');
    expect(within(dialog).queryByText('Units received')).not.toBeInTheDocument();
    expect(applied).toBe(false);

    await user.click(within(dialog).getByRole('button', { name: 'Apply to all accounts' }));
    expect(await screen.findByText(/applied to 1 account; 1 failed/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url, init]) => init?.method === 'POST' && String(url).endsWith('/corporate-actions/31/apply'))).toHaveLength(1);

    // The results tab opens with the reason the second account failed.
    expect(screen.getByRole('tab', { name: /Results by account/ })).toHaveAttribute('aria-selected', 'true');
    const failedRow = (await screen.findByText('Lakeside Family')).closest('tr');
    expect(within(failedRow).getByText('Failed')).toBeInTheDocument();
    expect(within(failedRow).getByText('Account AC002 is suspended; only active accounts can transact')).toBeInTheDocument();
    const okRow = screen.getByText('Meridian Trust').closest('tr');
    expect(within(okRow).getByText('Applied')).toBeInTheDocument();
    expect(within(okRow).getByText('500.00')).toBeInTheDocument();
    expect(screen.getByText(/1 account could not be applied\. Fix the problem shown and apply again/)).toBeInTheDocument();
    expect(await screen.findByText('Partly applied')).toBeInTheDocument();
  });

  it('reverses only with a reason', async () => {
    const user = userEvent.setup();
    let body = null;
    const { state } = setup({
      row: action({ status: 'applied', accounts_applied: 2 }),
      extra: {
        'POST /api/corporate-actions/31/reverse': (url, init) => {
          body = JSON.parse(init.body);
          state.row = action({ status: 'reversed', reversed_at: '2025-02-03T10:00:00Z', reversal_reason: body.reason });
          return { corporate_action_id: 31, status: 'reversed', reversed: 2, failed: 0, results: [] };
        },
      },
    });
    show();
    await screen.findByRole('heading', { name: 'Cash dividend: Cobalt Foods' });
    expect(screen.queryByRole('button', { name: 'Apply to all accounts' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reverse' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/Every transaction it posted is reversed with a linked entry, for 2 accounts/)).toBeInTheDocument();
    const confirm = within(dialog).getByRole('button', { name: 'Reverse corporate action' });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/^Reason/), 'Wrong rate announced');
    await user.click(confirm);
    expect(await screen.findByText('Corporate action reversed')).toBeInTheDocument();
    expect(body).toEqual({ reason: 'Wrong rate announced' });
    const notice = (await screen.findByText('Reversed on 3 Feb 2025')).closest('[role="status"]');
    expect(notice).toHaveTextContent('Wrong rate announced');
  });

  it('lets a checker approve a draft and hides apply until then', async () => {
    const user = userEvent.setup();
    const { state } = setup({
      row: action({ status: 'draft', approval_status: 'pending' }),
      extra: { 'POST /api/corporate-actions/31/approve': () => { state.row = action(); return state.row; } },
    });
    show({ id: 8, login: 'chk', name: 'Test checker', roles: ['checker'] });
    expect(await screen.findByText('Pending approval')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply to all accounts' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Corporate action approved')).toBeInTheDocument();
    // A checker cannot apply; that needs operations or admin.
    expect(screen.queryByRole('button', { name: 'Apply to all accounts' })).not.toBeInTheDocument();
  });

  it('a viewer sees the preview but no actions', async () => {
    setup();
    show({ id: 9, login: 'view', name: 'Test viewer', roles: ['viewer'] });
    expect(await screen.findByText('Meridian Trust')).toBeInTheDocument();
    for (const name of ['Apply to all accounts', 'Reverse', 'Approve']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  });
});
