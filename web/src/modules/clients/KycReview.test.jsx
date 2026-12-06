import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { KycReview, dueText } from './KycReview.jsx';

const REVIEW = {
  as_of: '2026-12-06',
  within_days: 30,
  rows: [
    { account_id: 4, code: 'AC004', name: 'Growth account', owner_code: 'OW002', owner_name: 'Asha Rao', status: 'active', kyc_status: 'verified', kyc_verified_on: '2024-12-01', kyc_valid_until: '2026-12-03', days_left: -3, review: 'lapsed' },
    { account_id: 9, code: 'AC009', name: 'Income account', owner_code: 'OW005', owner_name: 'Dev Shah', status: 'active', kyc_status: 'verified', kyc_verified_on: '2025-01-10', kyc_valid_until: '2026-12-18', days_left: 12, review: 'due' },
    { account_id: 11, code: 'AC011', name: 'New account', owner_code: 'OW007', owner_name: 'Ila Sen', status: 'pending', kyc_status: 'pending', kyc_verified_on: null, kyc_valid_until: null, days_left: null, review: 'pending' },
  ],
  totals: { pending: 1, expired: 0, lapsed: 1, due: 1 },
};

describe('KycReview', () => {
  it('words the due date', () => {
    expect(dueText(-3)).toBe('Passed 3 days ago');
    expect(dueText(-1)).toBe('Passed 1 day ago');
    expect(dueText(0)).toBe('Today');
    expect(dueText(12)).toBe('In 12 days');
    expect(dueText(null)).toBe('');
  });

  it('lists the accounts and expires the lapsed ones after a confirmation', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/clients/kyc-review': REVIEW,
      'POST /api/clients/kyc-expire': { as_of: '2026-12-06', expired: [{ account_id: 4, code: 'AC004', kyc_valid_until: '2026-12-03' }] },
    });
    render(
      <Providers>
        <KycReview />
      </Providers>,
    );
    const row = (await screen.findByRole('link', { name: 'AC004' })).closest('tr');
    expect(within(row).getByText('Validity passed')).toBeInTheDocument();
    expect(within(row).getByText('Passed 3 days ago')).toBeInTheDocument();
    expect(screen.getByText('Due soon', { selector: 'td *' })).toBeInTheDocument();
    expect(screen.getByText('In 12 days')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Mark lapsed as expired' }));
    expect(screen.getByText('Mark 1 account as expired?')).toBeInTheDocument();
    expect(screen.getByText(/does not go back for approval/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Mark as expired' }));
    expect(await screen.findByText('1 account marked as expired')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/clients/kyc-review')).length).toBeGreaterThan(1));
  });

  it('offers no action to someone who cannot change accounts, or when nothing has lapsed', async () => {
    mockFetch({ 'GET /api/clients/kyc-review': REVIEW });
    const { unmount } = render(
      <Providers user={{ id: 3, login: 'rm', name: 'Viewer', roles: ['viewer'] }}>
        <KycReview />
      </Providers>,
    );
    expect(await screen.findByRole('link', { name: 'AC009' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark lapsed as expired' })).not.toBeInTheDocument();
    unmount();

    mockFetch({ 'GET /api/clients/kyc-review': { as_of: '2026-12-06', within_days: 30, rows: [], totals: { pending: 0, expired: 0, lapsed: 0, due: 0 } } });
    render(
      <Providers>
        <KycReview />
      </Providers>,
    );
    expect(await screen.findByText('Nothing to review')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark lapsed as expired' })).not.toBeInTheDocument();
  });
});
