import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { useCoverage } from '../../lib/coverage.jsx';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { ClientDirectory } from './ClientDirectory.jsx';

const tree = {
  groups: [
    {
      id: 1,
      code: 'FG01',
      name: 'Sample family one',
      owners: [
        {
          id: 11,
          code: 'OW11',
          name: 'First owner',
          accounts: [
            { id: 101, code: 'AC101', name: 'Growth account', status: 'active' },
            { id: 102, code: 'AC102', name: 'Income account', status: 'pending' },
          ],
        },
        { id: 12, code: 'OW12', name: 'Second owner', accounts: [] },
      ],
    },
    { id: 2, code: 'FG02', name: 'Sample family two', owners: [{ id: 21, code: 'OW21', name: 'Third owner', accounts: [{ id: 201, code: 'AC201', name: 'Trust account', status: 'closed' }] }] },
  ],
  account_count: 3,
  truncated: false,
};

function CoverageProbe() {
  const coverage = useCoverage();
  return <p data-testid="coverage">{`${coverage.scope_kind}:${coverage.scope_id}:${coverage.scope_label}`}</p>;
}

function renderDirectory() {
  return render(
    <Providers route="/clients">
      <CoverageProbe />
      <Routes>
        <Route path="/clients" element={<ClientDirectory />} />
        <Route path="/clients/accounts/:id" element={<p>Account page</p>} />
        <Route path="/r/:resource/:id" element={<p>Generic form</p>} />
      </Routes>
    </Providers>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('ClientDirectory', () => {
  it('renders the tree with levels, counts and account status', async () => {
    mockFetch({ 'GET /api/clients/tree': tree });
    renderDirectory();

    const groupRow = (await screen.findByText('Sample family one')).closest('tr');
    expect(within(groupRow).getByText('FG01')).toBeInTheDocument();
    expect(within(groupRow).getByText('2 owners, 2 accounts')).toBeInTheDocument();
    expect(within(screen.getByText('First owner').closest('tr')).getByText('2 accounts')).toBeInTheDocument();
    expect(within(screen.getByText('Growth account').closest('tr')).getByText('Active')).toBeInTheDocument();
    expect(within(screen.getByText('Income account').closest('tr')).getByText('Pending')).toBeInTheDocument();
    expect(screen.getByText('2 family groups, 3 accounts')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Add owner to Sample family one' })).toHaveAttribute('href', '/r/owners/new?family_group_id=1&return_to=%2Fclients');
    expect(screen.getByRole('link', { name: 'Add account for First owner' })).toHaveAttribute('href', '/r/accounts/new?owner_id=11&return_to=%2Fclients');
  });

  it('collapses and expands a node', async () => {
    const user = userEvent.setup();
    mockFetch({ 'GET /api/clients/tree': tree });
    renderDirectory();

    await screen.findByText('Growth account');
    await user.click(screen.getByRole('button', { name: 'Collapse First owner' }));
    expect(screen.queryByText('Growth account')).not.toBeInTheDocument();
    expect(screen.getByText('Trust account')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Expand First owner' }));
    expect(screen.getByText('Growth account')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Collapse all' }));
    expect(screen.queryByText('First owner')).not.toBeInTheDocument();
    expect(screen.getByText('Sample family two')).toBeInTheDocument();
  });

  it('sends the search text to the server and shows the matches', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/clients/tree': (url) => (url.includes('q=trust') ? { groups: [tree.groups[1]], account_count: 1, truncated: false } : tree),
    });
    renderDirectory();

    await screen.findByText('Sample family one');
    await user.type(screen.getByRole('searchbox', { name: 'Search clients' }), 'trust');

    await waitFor(() => expect(screen.queryByText('Sample family one')).not.toBeInTheDocument());
    expect(screen.getByText('Trust account')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/clients/tree?q=trust')).toBe(true);
  });

  it('sets the coverage to the chosen node', async () => {
    const user = userEvent.setup();
    mockFetch({ 'GET /api/clients/tree': tree });
    renderDirectory();

    await screen.findByText('Growth account');
    expect(screen.getByTestId('coverage')).toHaveTextContent('firm:null:All clients');

    await user.click(screen.getByRole('button', { name: 'Use Growth account as coverage' }));
    expect(screen.getByTestId('coverage')).toHaveTextContent('account:101:AC101 - Growth account');
    expect(await screen.findByText('Coverage set to AC101 - Growth account')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Use Sample family two as coverage' }));
    expect(screen.getByTestId('coverage')).toHaveTextContent('family_group:2:Sample family two');
  });

  it('opens the account page for an account and the generic form for an owner', async () => {
    const user = userEvent.setup();
    mockFetch({ 'GET /api/clients/tree': tree });
    const { unmount } = renderDirectory();

    await user.click(await screen.findByText('Growth account'));
    expect(await screen.findByText('Account page')).toBeInTheDocument();
    unmount();

    renderDirectory();
    await user.click(await screen.findByText('Second owner'));
    expect(await screen.findByText('Generic form')).toBeInTheDocument();
  });
});
