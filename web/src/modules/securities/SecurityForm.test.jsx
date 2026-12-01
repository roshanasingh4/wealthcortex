import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { SecurityForm } from './SecurityForm.jsx';

const f = (name, label, type = 'text', extra = {}) => ({ name, label, type, ...extra });
const securitiesMeta = {
  name: 'securities',
  label: 'Security',
  labelPlural: 'Securities',
  group: 'Securities',
  approval: true,
  writeRoles: ['admin', 'operations'],
  fields: [
    f('code', 'Code', 'text', { required: true }),
    f('name', 'Name', 'text', { required: true }),
    f('isin', 'ISIN'),
    f('security_type_id', 'Security type', 'ref', { resource: 'security-types', required: true }),
    f('security_subtype_id', 'Detailed type', 'ref', { resource: 'security-subtypes' }),
    f('face_value', 'Face value', 'decimal'),
    f('lot_size', 'Lot size', 'decimal', { default: '1' }),
    f('currency', 'Currency', 'text', { default: 'INR' }),
    f('active', 'Active', 'boolean', { default: true }),
    f('coupon_rate', 'Coupon rate (%)', 'decimal'),
    f('coupon_frequency', 'Coupon frequency', 'select', { options: [{ value: 0, label: 'At maturity' }, { value: 2, label: 'Half-yearly' }] }),
    f('day_count', 'Day count', 'select', { options: [{ value: 'ACT/365', label: 'ACT/365' }] }),
    f('issue_date', 'Issue date', 'date'),
    f('maturity_date', 'Maturity date', 'date'),
    f('redemption_value', 'Redemption value', 'decimal'),
    f('underlying_id', 'Underlying', 'ref', { resource: 'securities' }),
    f('derivative_kind', 'Derivative kind', 'select', { options: [{ value: 'future', label: 'Future' }, { value: 'call', label: 'Call option' }, { value: 'put', label: 'Put option' }] }),
    f('expiry_date', 'Expiry date', 'date'),
    f('strike', 'Strike', 'decimal'),
    f('multiplier', 'Multiplier', 'decimal'),
    f('fund_plan', 'Fund plan'),
    f('fund_option', 'Fund option', 'select', { options: [{ value: 'growth', label: 'Growth' }, { value: 'payout', label: 'Payout' }] }),
  ],
};

const types = [
  { id: 1, code: 'EQ', name: 'Equity share', family: 'equity' },
  { id: 2, code: 'BOND', name: 'Bond', family: 'debt' },
  { id: 3, code: 'OPT', name: 'Stock option', family: 'option' },
  { id: 4, code: 'MF', name: 'Mutual fund', family: 'fund' },
];

const routes = (extra = {}) => ({
  'GET /api/meta/resources': [securitiesMeta],
  'GET /api/security-types': { rows: types, total: 4, page: 1, pageSize: 500 },
  'GET /api/security-subtypes': (url) => ({ rows: url.includes('security_type_id=2') ? [{ id: 21, name: 'Corporate bond', security_type_id: 2 }] : [], total: 1, page: 1, pageSize: 500 }),
  ...extra,
});

function renderForm(route = '/securities/new') {
  return render(
    <Providers route={route}>
      <Routes>
        <Route path="/securities/new" element={<SecurityForm />} />
        <Route path="/securities/:id/edit" element={<SecurityForm />} />
        <Route path="/securities/:id" element={<p>Security page</p>} />
      </Routes>
    </Providers>,
  );
}

const label = (text) => screen.queryByLabelText(new RegExp(`^${text}`));

afterEach(() => vi.unstubAllGlobals());

describe('SecurityForm', () => {
  it('shows nothing but the type until a type is chosen', async () => {
    mockFetch(routes());
    renderForm();

    expect(await screen.findByLabelText(/^Security type/)).toBeInTheDocument();
    expect(label('Code')).not.toBeInTheDocument();
    expect(label('Coupon rate')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/^Detailed type/)).toBeDisabled();
  });

  it('shows only the fields that apply to the family of the chosen type', async () => {
    const user = userEvent.setup();
    mockFetch(routes());
    renderForm();
    const type = await screen.findByLabelText(/^Security type/);

    await user.selectOptions(type, 'Equity share (Equity)');
    expect(label('Code')).toBeInTheDocument();
    for (const hidden of ['Coupon rate', 'Maturity date', 'Strike', 'Underlying', 'Fund option']) expect(label(hidden)).not.toBeInTheDocument();

    await user.selectOptions(type, 'Bond (Debt)');
    for (const shown of ['Coupon rate', 'Coupon frequency', 'Day count', 'Maturity date']) expect(label(shown)).toBeInTheDocument();
    for (const hidden of ['Strike', 'Underlying', 'Expiry date', 'Fund option']) expect(label(hidden)).not.toBeInTheDocument();
    expect(await screen.findByRole('option', { name: 'Corporate bond' })).toBeInTheDocument();

    await user.selectOptions(type, 'Stock option (Option)');
    for (const shown of ['Underlying', 'Derivative kind', 'Expiry date', 'Strike']) expect(label(shown)).toBeInTheDocument();
    for (const hidden of ['Coupon rate', 'Maturity date', 'Fund option']) expect(label(hidden)).not.toBeInTheDocument();
    // An option is a call or a put, never a future.
    expect(screen.queryByRole('option', { name: 'Future' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Call option' })).toBeInTheDocument();

    await user.selectOptions(type, 'Mutual fund (Fund)');
    for (const shown of ['Fund plan', 'Fund option']) expect(label(shown)).toBeInTheDocument();
    for (const hidden of ['Coupon rate', 'Strike', 'Expiry date']) expect(label(hidden)).not.toBeInTheDocument();
  });

  it('sends the visible terms, clears the others and shows server field errors', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch(
      routes({
        'POST /api/securities': [400, { error: { code: 'validation', message: 'Some fields are not valid', details: [{ path: 'maturity_date', message: 'Must be after the issue date' }] } }],
      }),
    );
    renderForm();

    await user.selectOptions(await screen.findByLabelText(/^Security type/), 'Bond (Debt)');
    await user.type(screen.getByLabelText(/^Code/), 'BD001');
    await user.type(screen.getByLabelText(/^Name/), 'Sample 8% bond 2030');
    await user.click(screen.getByRole('button', { name: 'Save security' }));

    // The family's required terms are checked before anything is sent.
    expect(await screen.findByText('Enter a coupon rate (%).')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);

    await user.type(screen.getByLabelText(/^Coupon rate/), '8');
    await user.selectOptions(screen.getByLabelText(/^Coupon frequency/), 'Half-yearly');
    await user.type(screen.getByLabelText(/^Maturity date/), '2030-03-31');
    await user.click(screen.getByRole('button', { name: 'Save security' }));

    expect(await screen.findByText('Must be after the issue date')).toBeInTheDocument();
    expect(screen.getByText('The security was not saved.')).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    const body = JSON.parse(post[1].body);
    expect(body).toMatchObject({ code: 'BD001', security_type_id: 2, security_subtype_id: null, coupon_rate: '8', coupon_frequency: 2, maturity_date: '2030-03-31', currency: 'INR', active: true });
    expect(body).toMatchObject({ strike: null, underlying_id: null, expiry_date: null, derivative_kind: null, fund_option: null, fund_plan: null });
  });
});
