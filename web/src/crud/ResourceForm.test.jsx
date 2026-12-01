import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { ResourceForm } from './ResourceForm.jsx';
import { Providers, mockFetch, testUser } from '../test/helpers.jsx';

const brokers = {
  name: 'brokers',
  label: 'Broker',
  labelPlural: 'Brokers',
  group: 'Reference',
  labelField: 'name',
  approval: false,
  writeRoles: ['admin', 'operations'],
  fields: [
    { name: 'code', label: 'Code', type: 'text', required: true, unique: true },
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'active', label: 'Active', type: 'boolean', default: true },
    { name: 'exchange_id', label: 'Exchange', type: 'ref', resource: 'exchanges' },
    { name: 'kind', label: 'Kind', type: 'select', options: [{ value: 'full', label: 'Full service' }, { value: 'discount', label: 'Discount' }] },
    { name: 'brokerage_rate', label: 'Brokerage rate', type: 'decimal', help: 'Percent of trade value' },
    { name: 'settlement_days', label: 'Settlement days', type: 'integer' },
    { name: 'registered_on', label: 'Registered on', type: 'date' },
    { name: 'notes', label: 'Notes', type: 'textarea' },
    { name: 'reference_codes', label: 'Reference codes', type: 'json' },
  ],
};

const strategies = {
  name: 'strategies',
  label: 'Strategy',
  labelPlural: 'Strategies',
  group: 'Reference',
  labelField: 'name',
  approval: true,
  writeRoles: ['admin', 'operations'],
  fields: [{ name: 'name', label: 'Name', type: 'text', required: true }],
};

function renderAt(route, user) {
  return render(
    <Providers route={route} user={user}>
      <Routes>
        <Route path="/r/:resource" element={<p>List page</p>} />
        <Route path="/r/:resource/new" element={<ResourceForm />} />
        <Route path="/r/:resource/:id" element={<ResourceForm />} />
      </Routes>
    </Providers>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('ResourceForm', () => {
  it('renders a control for every field type in the metadata', async () => {
    mockFetch({ 'GET /api/meta/resources': [brokers] });
    renderAt('/r/brokers/new');

    expect(await screen.findByRole('heading', { name: 'New broker' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /^Code/ })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /^Name/ })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Active' })).toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Exchange' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Kind' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Full service' })).toBeInTheDocument();
    expect(screen.getByLabelText('Brokerage rate')).toHaveAttribute('inputmode', 'decimal');
    expect(screen.getByText('Percent of trade value')).toBeInTheDocument();
    expect(screen.getByLabelText('Settlement days')).toHaveAttribute('inputmode', 'numeric');
    expect(screen.getByLabelText('Registered on')).toHaveAttribute('type', 'date');
    expect(screen.getByLabelText('Notes').tagName).toBe('TEXTAREA');
    expect(screen.getByLabelText('Reference codes').tagName).toBe('TEXTAREA');
    expect(screen.getByRole('button', { name: 'Save broker' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete broker' })).not.toBeInTheDocument();
  });

  it('checks required fields before calling the server', async () => {
    const fetchMock = mockFetch({ 'GET /api/meta/resources': [brokers] });
    renderAt('/r/brokers/new');
    await userEvent.click(await screen.findByRole('button', { name: 'Save broker' }));
    expect(screen.getByText('Enter a code.')).toBeInTheDocument();
    expect(screen.getByText('Enter a name.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init && init.method === 'POST')).toBe(false);
  });

  it('shows server validation details next to the matching field', async () => {
    const fetchMock = mockFetch({
      'GET /api/meta/resources': [brokers],
      'POST /api/brokers': [400, { error: { code: 'validation', message: 'Some values are not valid.', details: [{ path: 'code', message: 'This code is already used by another broker' }] } }],
    });
    renderAt('/r/brokers/new');

    await userEvent.type(await screen.findByRole('textbox', { name: /^Code/ }), 'NB01');
    await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), 'Northfield Broking');
    await userEvent.type(screen.getByLabelText('Brokerage rate'), '0.25');
    await userEvent.type(screen.getByLabelText('Settlement days'), '1');
    await userEvent.click(screen.getByRole('button', { name: 'Save broker' }));

    const message = await screen.findByText('This code is already used by another broker');
    const code = screen.getByRole('textbox', { name: /^Code/ });
    expect(code).toHaveAttribute('aria-invalid', 'true');
    expect(code.getAttribute('aria-describedby')).toContain(message.id);
    expect(screen.getByText(/Some values are not valid\./)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /^Name/ })).not.toHaveAttribute('aria-invalid');

    const post = fetchMock.mock.calls.find(([, init]) => init && init.method === 'POST');
    expect(JSON.parse(post[1].body)).toEqual({
      code: 'NB01',
      name: 'Northfield Broking',
      active: true,
      exchange_id: null,
      kind: null,
      brokerage_rate: '0.25',
      settlement_days: 1,
      registered_on: null,
      notes: null,
      reference_codes: null,
    });
  });

  it('saves and returns to the list', async () => {
    mockFetch({
      'GET /api/meta/resources': [brokers],
      'GET /api/brokers/5': { id: 5, code: 'HS', name: 'Harbour Securities', active: true, exchange_id: null, kind: 'full', updated_at: '2026-03-01T10:00:00Z' },
      'PUT /api/brokers/5': (url, init) => ({ id: 5, ...JSON.parse(init.body) }),
    });
    renderAt('/r/brokers/5');
    const name = await screen.findByRole('textbox', { name: /^Name/ });
    await waitFor(() => expect(name).toHaveValue('Harbour Securities'));
    expect(screen.getByRole('heading', { name: 'Harbour Securities' })).toBeInTheDocument();
    await userEvent.clear(name);
    await userEvent.type(name, 'Harbour Securities Ltd');
    await userEvent.click(screen.getByRole('button', { name: 'Save broker' }));
    expect(await screen.findByText('List page')).toBeInTheDocument();
    expect(screen.getByText('Broker saved')).toBeInTheDocument();
  });

  it('is read-only for users without a write role', async () => {
    mockFetch({ 'GET /api/meta/resources': [brokers], 'GET /api/brokers/5': { id: 5, code: 'HS', name: 'Harbour Securities', active: true } });
    renderAt('/r/brokers/5', { ...testUser, roles: ['viewer'] });
    const name = await screen.findByRole('textbox', { name: /^Name/ });
    expect(name).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save broker' })).not.toBeInTheDocument();
  });

  it('lets a checker who is not the maker approve a pending record', async () => {
    const fetchMock = mockFetch({
      'GET /api/meta/resources': [strategies],
      'GET /api/strategies/9': { id: 9, name: 'Balanced growth', approval_status: 'pending', created_by: 3, updated_by: 3 },
      'POST /api/strategies/9/approve': { id: 9, name: 'Balanced growth', approval_status: 'approved' },
    });
    renderAt('/r/strategies/9', { id: 7, login: 'chk', name: 'Test checker', roles: ['checker'] });
    expect(await screen.findByText('Pending approval')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => String(url) === '/api/strategies/9/approve' && init.method === 'POST')).toBe(true));
    expect(await screen.findByText('Strategy approved')).toBeInTheDocument();
  });

  it('hides approve and reject from the maker', async () => {
    mockFetch({
      'GET /api/meta/resources': [strategies],
      'GET /api/strategies/9': { id: 9, name: 'Balanced growth', approval_status: 'pending', created_by: 7, updated_by: 7 },
    });
    renderAt('/r/strategies/9', { id: 7, login: 'chk', name: 'Test checker', roles: ['checker', 'operations'] });
    expect(await screen.findByText(/a different checker has to approve it/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });
});
