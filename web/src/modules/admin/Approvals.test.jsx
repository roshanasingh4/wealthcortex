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
    mockFetch({ 'GET /api/approvals/pending': { rows: [], total: 0 } });
    show();
    expect(await screen.findByText('Nothing is waiting for approval')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });
});
