import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { RoleHome } from './RoleHome.jsx';

const ROLES = [{ role: 'operations', label: 'Operations' }, { role: 'compliance', label: 'Compliance' }];
const operations = {
  as_of: '2025-05-15', roles: ROLES, role: 'operations', label: 'Operations',
  cards: [
    { key: 'processing', label: 'Processed up to', value: '2025-05-14', format: 'date', link: '/processing', hint: 'Behind: the last business day was 2025-05-15', tone: 'warning' },
    { key: 'pending_imports', label: 'Import batches to approve or post', value: 2, format: 'count', link: '/imports/batches', hint: null, tone: 'warning' },
    { key: 'recon_breaks', label: 'Open reconciliation breaks', value: 0, format: 'count', link: '/reconciliation', hint: null, tone: null },
  ],
};
const compliance = {
  as_of: '2025-05-15', roles: ROLES, role: 'compliance', label: 'Compliance',
  cards: [{ key: 'breaches', label: 'Open constraint breaches', value: 1250, format: 'count', link: '/constraints/breaches', hint: null, tone: 'warning' }],
};
const fundManager = {
  as_of: '2025-05-15', roles: [{ role: 'fund_manager', label: 'Fund manager' }], role: 'fund_manager', label: 'Fund manager',
  cards: [
    { key: 'cash_to_deploy', label: 'Cash to deploy', value: '1695000.0000', format: 'money', link: '/portfolio/holdings', hint: '82.4% of assets', tone: null },
    { key: 'drift', label: 'Drift from model', value: 'Open the report', format: 'text', link: '/rebalance/drift', hint: null, tone: null },
  ],
};

const show = () => render(<Providers><RoleHome currency="INR" /></Providers>);
afterEach(() => vi.unstubAllGlobals());

describe('RoleHome', () => {
  it('shows the figures of the user\'s role, each a link to its screen', async () => {
    mockFetch({ 'GET /api/dashboard/role-home': operations });
    show();
    const section = await screen.findByRole('region', { name: 'Operations today' });
    expect(within(section).getByText('14 May 2025')).toBeInTheDocument();
    expect(within(section).getByText(/Behind: the last business day/)).toBeInTheDocument();
    expect(within(section).getByText('Import batches to approve or post')).toBeInTheDocument();
    const links = within(section).getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(links).toEqual(['/processing', '/imports/batches', '/reconciliation']);
  });

  it('lets a user with several roles switch between their views', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({ 'GET /api/dashboard/role-home': (url) => (new URL(url, 'http://test').searchParams.get('role') === 'compliance' ? compliance : operations) });
    show();
    await screen.findByRole('region', { name: 'Operations today' });
    await user.click(screen.getByRole('radio', { name: 'Compliance' }));
    const section = await screen.findByRole('region', { name: 'Compliance today' });
    expect(within(section).getByText('1,250')).toBeInTheDocument();
    await waitFor(() => expect(String(fetchMock.mock.calls.at(-1)[0])).toContain('role=compliance'));
  });

  it('shows money in whole rupees and has no switch for a single role', async () => {
    mockFetch({ 'GET /api/dashboard/role-home': fundManager });
    show();
    const section = await screen.findByRole('region', { name: 'Your portfolios' });
    expect(within(section).getByText('₹16,95,000')).toBeInTheDocument();
    expect(within(section).getByText('82.4% of assets')).toBeInTheDocument();
    expect(within(section).getByText('Open the report')).toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  });

  it('draws nothing for a user with none of the roles, or when the figures cannot be read', async () => {
    const fetchMock = mockFetch({ 'GET /api/dashboard/role-home': { as_of: '2025-05-15', roles: [], role: null, label: null, cards: [] } });
    const { container, unmount } = show();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container.querySelector('section')).toBeNull();
    unmount();
    const failing = mockFetch({});
    const again = show();
    await waitFor(() => expect(failing).toHaveBeenCalled());
    expect(again.container.querySelector('section')).toBeNull();
  });
});
