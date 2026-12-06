import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { FeeTemplateEditor } from './FeeTemplateEditor.jsx';
import { FeeTemplates } from './FeeTemplates.jsx';

afterEach(() => vi.unstubAllGlobals());

const show = () => render(<Providers route="/fees/templates/new"><FeeTemplateEditor /></Providers>);

describe('fee template editor', () => {
  it('works the example out live from the slab table and checks it with the server', async () => {
    const fetchMock = mockFetch({ 'POST /api/fees/example': { subtotal: '124657.53', tax: '22438.36', total: '147095.89' } });
    show();
    const management = screen.getByRole('heading', { name: 'Management fee' }).closest('section');
    await userEvent.type(within(management).getByLabelText('Rate % a year, slab 1'), '1');

    // 5,00,00,000 x 1% x 91 / 365 = 1,24,657.53; GST 22,438.36
    // the worked example sits in its own card beside the sections
    const example = within(screen.getByRole('region', { name: 'Worked example' })).getByText(/this charges/).closest('.fees-example');
    expect(example).toHaveTextContent('On ₹5,00,00,000.00 for 91 days this charges ₹1,24,657.53 plus GST of ₹22,438.36: ₹1,47,095.89 in all.');
    expect(await within(example).findByText('Checked against the server calculation.', {}, { timeout: 3000 })).toBeInTheDocument();
    const sent = JSON.parse(fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/fees/example')).pop()[1].body);
    expect(sent).toMatchObject({ basis: '50000000', days: 91, slab_mode: 'stepped', slabs: [{ from_value: '0', rate_pct: '1' }] });

    // a second slab changes the figure at once: first 1 crore at 1%, the next 4 crore at 0.5% = 3,00,000 a year x 91 / 365 = 74,794.52
    await userEvent.type(within(management).getByLabelText('To value, slab 1'), '10000000');
    await userEvent.click(within(management).getByRole('button', { name: 'Add slab' }));
    expect(within(management).getByLabelText('From value, slab 2')).toHaveValue('10000000');
    await userEvent.type(within(management).getByLabelText('Rate % a year, slab 2'), '0.5');
    expect(example).toHaveTextContent('this charges ₹74,794.52');

    // flat slabs: the whole 5 crore at 0.5% = 2,50,000 x 91 / 365 = 62,328.77
    await userEvent.click(within(management).getByRole('radio', { name: 'Flat' }));
    expect(example).toHaveTextContent('this charges ₹62,328.77');

    // the example value and days can be changed
    const days = within(example).getByLabelText('Days in the period');
    await userEvent.clear(days);
    await userEvent.type(days, '365');
    expect(example).toHaveTextContent('for 365 days this charges ₹2,50,000.00');
  });

  it('shows the server figure when it differs', async () => {
    mockFetch({ 'POST /api/fees/example': { subtotal: '124657.54', tax: '22438.36', total: '147095.90' } });
    show();
    await userEvent.type(screen.getByLabelText('Rate % a year, slab 1'), '1');
    expect(await screen.findByText(/The server works this out as 1,24,657.54/, {}, { timeout: 3000 })).toBeInTheDocument();
  });

  it('marks overlapping slabs and does not save them', async () => {
    const fetchMock = mockFetch({});
    show();
    await userEvent.type(screen.getByLabelText(/^Name/), 'Standard');
    await userEvent.type(screen.getByLabelText('Rate % a year, slab 1'), '1');
    await userEvent.type(screen.getByLabelText('To value, slab 1'), '1000');
    await userEvent.click(screen.getByRole('button', { name: 'Add slab' }));
    const from = screen.getByLabelText('From value, slab 2');
    await userEvent.clear(from);
    await userEvent.type(from, '500');
    expect(screen.getByText('Overlaps the slab before it')).toBeInTheDocument();
    expect(screen.getByText('Fix the slabs above to see what this template charges.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save fee template' }));
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/api/fees/templates') && init?.method === 'POST')).toBe(false);
  });

  it('saves slabs and performance terms in one payload', async () => {
    const fetchMock = mockFetch({
      'POST /api/fees/example': { subtotal: '0.00', tax: '0.00', total: '0.00' },
      'POST /api/fees/templates': (url, init) => [201, { id: 9, ...JSON.parse(init.body), approval_status: 'pending', account_count: 0 }],
    });
    show();
    await userEvent.type(screen.getByLabelText(/^Name/), 'Standard');
    await userEvent.type(screen.getByLabelText('Rate % a year, slab 1'), '1.25');
    await userEvent.click(screen.getByLabelText('Charge a performance fee'));
    expect(screen.getByText(/of the gain above the high-water mark\./)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Share of gain %, slab 1'), '20');
    await userEvent.selectOptions(screen.getByLabelText('Hurdle'), 'fixed');
    await userEvent.clear(screen.getByLabelText('Hurdle rate % a year'));
    await userEvent.type(screen.getByLabelText('Hurdle rate % a year'), '8');
    expect(screen.getByText(/^20% of the gain above a hurdle of 8% a year/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save fee template' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/api/fees/templates') && init?.method === 'POST')).toBe(true));
    const body = JSON.parse(fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/api/fees/templates') && init?.method === 'POST')[1].body);
    expect(body).toMatchObject({ name: 'Standard', valid_from: '1900-01-01', slab_mode: 'stepped', tax_rate_pct: '18' });
    expect(body.slabs).toEqual([
      { component: 'management', asset_class_id: null, from_value: '0', to_value: null, rate_pct: '1.25', distributor_share_pct: null },
      { component: 'performance', asset_class_id: null, from_value: '0', to_value: null, rate_pct: '20', distributor_share_pct: null },
    ]);
    expect(body.performance_terms).toMatchObject({ hurdle_type: 'fixed', hurdle_rate_pct: '8', high_water_mark: true, charge_frequency: 'annual' });
    expect(await screen.findByText('Fee template saved')).toBeInTheDocument();
  });
});

describe('fee template options', () => {
  it('shows the reduction to the maximum in the example and saves the options', async () => {
    const fetchMock = mockFetch({
      'POST /api/fees/example': { subtotal: '74794.52', tax: '13463.01', total: '88257.53' },
      'POST /api/fees/templates': (url, init) => [201, { id: 9, ...JSON.parse(init.body), approval_status: 'pending', account_count: 0 }],
    });
    show();
    await userEvent.type(screen.getByLabelText(/^Name/), 'Capped');
    await userEvent.type(screen.getByLabelText('Rate % a year, slab 1'), '1');
    // 5,00,00,000 x 1% x 91 / 365 = 1,24,657.53; maximum 3,00,000 x 91 / 365 = 74,794.52: reduction 49,863.01
    await userEvent.type(screen.getByLabelText(/^Maximum fee a year/), '300000');
    const example = within(screen.getByRole('region', { name: 'Worked example' })).getByText(/this charges/).closest('.fees-example');
    expect(example).toHaveTextContent('this charges ₹74,794.52');
    expect(within(example).getByText('Reduction to the maximum').nextSibling).toHaveTextContent('-49,863.01');
    await userEvent.click(screen.getByLabelText('Charge on investments only'));
    await userEvent.click(screen.getByLabelText("Find the slab from the family's combined assets"));
    await userEvent.click(screen.getByRole('button', { name: 'Save fee template' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/api/fees/templates') && init?.method === 'POST')).toBe(true));
    const body = JSON.parse(fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/api/fees/templates') && init?.method === 'POST')[1].body);
    expect(body).toMatchObject({ name: 'Capped', max_annual: '300000', basis_excludes_cash: true, aggregate_family: true });
  });

  it('sends no maximum when the field is empty, and no family slabs when rates are by asset class', async () => {
    const fetchMock = mockFetch({
      'POST /api/fees/example': { subtotal: '0.00', tax: '0.00', total: '0.00' },
      'GET /api/asset-classes': [],
      'POST /api/fees/templates': (url, init) => [201, { id: 9, ...JSON.parse(init.body), approval_status: 'pending', account_count: 0 }],
    });
    show();
    await userEvent.type(screen.getByLabelText(/^Name/), 'By class');
    await userEvent.type(screen.getByLabelText('Rate % a year, slab 1'), '1');
    await userEvent.click(screen.getByLabelText("Find the slab from the family's combined assets"));
    await userEvent.click(screen.getByRole('radio', { name: 'Each asset class' }));
    expect(screen.getByLabelText("Find the slab from the family's combined assets")).toBeDisabled();
    expect(screen.getByText('Available when rates are set for the whole portfolio.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save fee template' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/api/fees/templates') && init?.method === 'POST')).toBe(true));
    const body = JSON.parse(fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/api/fees/templates') && init?.method === 'POST')[1].body);
    expect(body).toMatchObject({ max_annual: null, basis_excludes_cash: false, aggregate_family: false, rate_level: 'asset_class' });
  });
});

describe('fee template list', () => {
  it('lists templates with their rate range and approval state', async () => {
    mockFetch({
      'GET /api/fees/templates': { rows: [
        { id: 1, name: 'Standard', valid_from: '1900-01-01', frequency: 'quarterly', charge_at: 'end', valuation_basis: 'average_daily', min_rate_pct: '1.000000', max_rate_pct: '2.000000', has_performance_fee: true, account_count: 12, approval_status: 'pending', active: true },
      ], total: 1 },
    });
    render(<Providers route="/fees/templates"><FeeTemplates /></Providers>);
    const row = (await screen.findByText('Standard')).closest('tr');
    expect(within(row).getByText('Quarterly, in arrears')).toBeInTheDocument();
    expect(within(row).getByText('1.00% to 2.00%')).toBeInTheDocument();
    expect(within(row).getByText('Pending approval')).toBeInTheDocument();
    expect(within(row).getByText('Always')).toBeInTheDocument();
  });
});
