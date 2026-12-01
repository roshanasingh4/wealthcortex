import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { AccountPage, NomineeTotal } from './AccountPage.jsx';
import { registerAccountTab } from './accountTabs.js';
import { sumDecimals } from './util.js';

const child = (name, label, fields) => ({ name, label, labelPlural: `${label}s`, group: 'Clients', hidden: true, writeRoles: ['admin', 'operations'], fields: [{ name: 'account_id', label: 'Account', type: 'ref', resource: 'accounts', required: true }, ...fields] });
const meta = [
  { name: 'accounts', label: 'Account', labelPlural: 'Accounts', group: 'Clients', approval: true, writeRoles: ['admin', 'operations'], fields: [{ name: 'service_type', label: 'Service type', type: 'select', options: [{ value: 'non_discretionary', label: 'Non-discretionary' }] }] },
  child('account-holders', 'Joint holder', [{ name: 'name', label: 'Name', type: 'text', required: true }]),
  child('account-nominees', 'Nominee', [
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'share_pct', label: 'Share (%)', type: 'decimal', default: '100' },
  ]),
];

const account = (extra = {}) => ({
  id: 5,
  code: 'AC005',
  name: 'Sample growth account',
  status: 'active',
  approval_status: 'approved',
  owner_id: 11,
  owner_name: 'First owner',
  family_group_id: 1,
  family_group_name: 'Sample family one',
  service_type: 'non_discretionary',
  holding_mode: 'single',
  inception_date: '2025-04-01',
  holders: [],
  nominees: [
    { id: 1, account_id: 5, name: 'Nominee one', share_pct: '33.3300' },
    { id: 2, account_id: 5, name: 'Nominee two', share_pct: '46.6700' },
  ],
  banks: [],
  custody: [],
  brokers: [],
  benchmarks: [],
  status_history: [{ id: 1, status: 'active', effective_date: '2025-04-01', reason: null, created_at: '2025-04-01T09:00:00Z' }],
  ...extra,
});

function renderPage(route = '/clients/accounts/5', user) {
  return render(
    <Providers route={route} user={user}>
      <Routes>
        <Route path="/clients/accounts/:id" element={<AccountPage />} />
      </Routes>
    </Providers>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('AccountPage', () => {
  it('shows the header, badges and only the lifecycle actions the status allows', async () => {
    const user = userEvent.setup();
    mockFetch({ 'GET /api/meta/resources': meta, 'GET /api/accounts/5/full': account() });
    renderPage();

    expect(await screen.findByRole('heading', { name: 'Sample growth account' })).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByText('Approved')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Suspend' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Activate' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reopen' })).not.toBeInTheDocument();
    // Closing sits in the overflow menu, with nothing else from the lifecycle beside it.
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menuitem', { name: 'Close account' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /Activate|Reopen|Suspend/ })).not.toBeInTheDocument();
    expect(await screen.findByText('Non-discretionary')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit details' })).toHaveAttribute('href', '/r/accounts/5?return_to=/clients/accounts/5');
  });

  it('hides lifecycle actions from a role that cannot change accounts', async () => {
    mockFetch({ 'GET /api/meta/resources': meta, 'GET /api/accounts/5/full': account() });
    renderPage(undefined, { id: 3, login: 'view', name: 'Test viewer', roles: ['viewer'] });

    const user = userEvent.setup();
    await screen.findByRole('heading', { name: 'Sample growth account' });
    expect(screen.queryByRole('button', { name: 'Suspend' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Close account' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Edit details' })).not.toBeInTheDocument();
  });

  it('suspends the account with an effective date and reason, then reloads', async () => {
    const user = userEvent.setup();
    let status = 'active';
    const fetchMock = mockFetch({
      'GET /api/meta/resources': meta,
      'GET /api/accounts/5/full': () => account({ status }),
      'POST /api/accounts/5/suspend': () => {
        status = 'suspended';
        return account({ status });
      },
    });
    renderPage();

    await user.click(await screen.findByRole('button', { name: 'Suspend' }));
    const dialog = screen.getByRole('dialog', { name: 'Suspend account' });
    const date = within(dialog).getByLabelText(/Effective date/);
    await user.clear(date);
    await user.type(date, '2026-03-31');
    await user.type(within(dialog).getByLabelText(/Reason/), 'Client request');
    await user.click(within(dialog).getByRole('button', { name: 'Suspend account' }));

    expect(await screen.findByText('Account suspended')).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([url, init]) => init?.method === 'POST' && String(url).endsWith('/suspend'));
    expect(JSON.parse(post[1].body)).toEqual({ effective_date: '2026-03-31', reason: 'Client request' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByRole('button', { name: 'Activate' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Suspend' })).not.toBeInTheDocument();
  });

  it('shows a business-rule error from the server inside the dialog and keeps it open', async () => {
    const user = userEvent.setup();
    mockFetch({
      'GET /api/meta/resources': meta,
      'GET /api/accounts/5/full': account(),
      'POST /api/accounts/5/close': [422, { error: { code: 'business_rule', message: 'The account still has holdings and cannot be closed', details: [] } }],
    });
    renderPage();

    await user.click(await screen.findByRole('button', { name: 'More actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Close account' }));
    const dialog = screen.getByRole('dialog', { name: 'Close account' });
    await user.click(within(dialog).getByRole('button', { name: 'Close account' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The account still has holdings and cannot be closed');
    expect(screen.getByRole('dialog', { name: 'Close account' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Suspend' })).toBeInTheDocument();
  });

  it('shows the nominee share total on the holders and nominees tab', async () => {
    mockFetch({ 'GET /api/meta/resources': meta, 'GET /api/accounts/5/full': account() });
    renderPage('/clients/accounts/5?tab=holders');

    expect(await screen.findByText('Nominee two')).toBeInTheDocument();
    const foot = screen.getByText(/Nominee shares total/);
    expect(foot).toHaveTextContent('Nominee shares total 80.00% of 100.00%. 20.00% is not assigned to anyone.');
  });

  it('renders tabs registered by other modules', async () => {
    const user = userEvent.setup();
    const unregister = registerAccountTab({ key: 'holdings', label: 'Holdings', render: ({ account: a }) => <p>Holdings of {a.code}</p> });
    mockFetch({ 'GET /api/meta/resources': meta, 'GET /api/accounts/5/full': account() });
    renderPage();

    await user.click(await screen.findByRole('tab', { name: 'Holdings' }));
    expect(screen.getByText('Holdings of AC005')).toBeInTheDocument();
    unregister();
  });
});

describe('nominee total', () => {
  it('adds decimal strings exactly', () => {
    expect(sumDecimals(['33.33', '33.33', '33.34'])).toBe('100');
    expect(sumDecimals(['0.1', '0.2'])).toBe('0.3');
    expect(sumDecimals([])).toBe('0');
  });

  it('says nothing is unassigned at exactly 100%', () => {
    render(<NomineeTotal nominees={[{ share_pct: '60.0000' }, { share_pct: '40.0000' }]} />);
    expect(screen.getByText(/Nominee shares total/)).toHaveTextContent('Nominee shares total 100.00% of 100.00%.');
    expect(screen.queryByText(/not assigned/)).not.toBeInTheDocument();
  });
});
