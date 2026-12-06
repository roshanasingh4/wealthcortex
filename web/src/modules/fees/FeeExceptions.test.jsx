import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { FeeExceptions } from './FeeExceptions.jsx';
import { workingOf } from './LineDetail.jsx';

afterEach(() => vi.unstubAllGlobals());

const HOLIDAY = { id: 3, account_id: 12, date_from: '2025-05-01', date_to: '2025-05-31', reason: 'Waived after the transfer in' };
const EXCLUSION = { id: 8, account_id: 12, security_id: 44, security_name: 'Alpha Industries', valid_from: null, valid_to: '2025-12-31', reason: 'Held outside the mandate' };
const show = (user) => render(<Providers user={user}><FeeExceptions accountId={12} /></Providers>);
const sent = (fetchMock, method, path) => fetchMock.mock.calls.filter(([url, init]) => String(url).split('?')[0].endsWith(path) && (init?.method || 'GET') === method);

describe('fee holidays and holdings left out of the fee', () => {
  it('lists both for the account, with the days of each holiday', async () => {
    const fetchMock = mockFetch({ 'GET /api/fees/holidays': { rows: [HOLIDAY] }, 'GET /api/fees/basis-exclusions': { rows: [EXCLUSION] } });
    show();
    const holidays = (await screen.findByText('Waived after the transfer in')).closest('tr');
    expect(within(holidays).getByText('31')).toBeInTheDocument();
    const excluded = (await screen.findByText('Alpha Industries')).closest('tr');
    expect(within(excluded).getByText('The start')).toBeInTheDocument();
    expect(String(sent(fetchMock, 'GET', '/api/fees/holidays')[0][0])).toMatch(/scope_kind=account&scope_id=12/);
  });

  it('says so when there is nothing, and hides the actions from a user who cannot change fees', async () => {
    mockFetch({ 'GET /api/fees/holidays': { rows: [] }, 'GET /api/fees/basis-exclusions': { rows: [] } });
    show({ id: 9, login: 'rm', name: 'Reader', roles: ['relationship_manager'] });
    expect(await screen.findByText('No fee holidays')).toBeInTheDocument();
    expect(await screen.findByText('Nothing is left out')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add fee holiday' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Leave a holding out' })).not.toBeInTheDocument();
  });

  it('adds a fee holiday, and will not send a last day before the first', async () => {
    const fetchMock = mockFetch({
      'GET /api/fees/holidays': { rows: [] }, 'GET /api/fees/basis-exclusions': { rows: [] },
      'POST /api/fees/holidays': (url, init) => [201, { id: 4, ...JSON.parse(init.body) }],
    });
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Add fee holiday' }));
    const dialog = screen.getByRole('dialog');
    const add = within(dialog).getByRole('button', { name: 'Add fee holiday' });
    expect(add).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/^First day/), { target: { value: '2025-05-10' } });
    fireEvent.change(within(dialog).getByLabelText(/^Last day/), { target: { value: '2025-05-01' } });
    expect(within(dialog).getByText('Choose a day on or after the first day')).toBeInTheDocument();
    expect(add).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/^Last day/), { target: { value: '2025-05-31' } });
    await userEvent.type(within(dialog).getByLabelText(/^Reason/), 'Agreed with the client');
    await userEvent.click(add);
    await waitFor(() => expect(sent(fetchMock, 'POST', '/api/fees/holidays')).toHaveLength(1));
    expect(JSON.parse(sent(fetchMock, 'POST', '/api/fees/holidays')[0][1].body)).toEqual({ account_id: 12, date_from: '2025-05-10', date_to: '2025-05-31', reason: 'Agreed with the client' });
    expect(await screen.findByText('Fee holiday added')).toBeInTheDocument();
  });

  it('shows what the server says when a holiday overlaps another', async () => {
    mockFetch({
      'GET /api/fees/holidays': { rows: [HOLIDAY] }, 'GET /api/fees/basis-exclusions': { rows: [] },
      'POST /api/fees/holidays': [422, { error: { code: 'business_rule', message: 'AC1 already has a fee holiday from 2025-05-01 to 2025-05-31. Remove it or choose other dates', details: [{ path: 'date_from', message: 'Overlaps another fee holiday' }] } }],
    });
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Add fee holiday' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/^First day/), { target: { value: '2025-05-20' } });
    fireEvent.change(within(dialog).getByLabelText(/^Last day/), { target: { value: '2025-06-05' } });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add fee holiday' }));
    expect(await within(dialog).findByText('Overlaps another fee holiday')).toBeInTheDocument();
  });

  it('removes an excluded holding after asking', async () => {
    const fetchMock = mockFetch({
      'GET /api/fees/holidays': { rows: [] }, 'GET /api/fees/basis-exclusions': { rows: [EXCLUSION] },
      'DELETE /api/fees/basis-exclusions/8': [204, null],
    });
    show();
    const row = (await screen.findByText('Alpha Industries')).closest('tr');
    await userEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    const confirm = screen.getByRole('dialog');
    expect(within(confirm).getByText(/Alpha Industries counts towards the management fee again from the next fee run/)).toBeInTheDocument();
    await userEvent.click(within(confirm).getByRole('button', { name: 'Charge it again' }));
    await waitFor(() => expect(sent(fetchMock, 'DELETE', '/api/fees/basis-exclusions/8')).toHaveLength(1));
  });
});

describe('the working shown under an invoice line', () => {
  it('explains a reduction to the maximum fee', () => {
    const steps = workingOf({ amount: '-12465.7500', days: 91, distributor_share: '0', detail: { kind: 'cap', max_annual: '150000.0000', maximum_for_period: '37397.26', slab_fee: '49863.01' } });
    expect(steps).toEqual(['Maximum 1,50,000.00 a year for 91 days = 37,397.26', 'The fee from the slabs is 49,863.01, so it is reduced by 12,465.75']);
  });

  it('explains a fee holiday and a share of the family fee', () => {
    const steps = workingOf({
      amount: '24931.5000', basis_amount: '10000000.0000', days: 60, distributor_share: '0',
      detail: { kind: 'slab_fee', valuation_basis: 'average_daily', slab_mode: 'stepped', day_basis: '365', annual_fee: '100000.0000', tranches: [], holiday_days: 31, period_days: 91,
        family: { basis: '30000000.0000', accounts: 3, share_pct: '33.333333', rounding_adjustment: '-0.01' } },
    });
    expect(steps[0]).toBe('Family assets on this template: 3,00,00,000.00 across 3 accounts; this account is 33.333333% of it and pays that share of the fee on the whole');
    expect(steps).toContain('Fee holiday: 31 of the 91 days are not charged');
    expect(steps[steps.length - 1]).toBe("Includes -0.01 so that the family's fees add up to the fee on the whole");
  });
});
