import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { ChildTable } from './ChildTable.jsx';
import { ResourceForm } from './ResourceForm.jsx';
import { ResourceList } from './ResourceList.jsx';
import { isMasked, maskedValueErrors, withoutUnchangedSensitive } from './sensitive.jsx';
import { Providers, mockFetch, testUser } from '../test/helpers.jsx';

const holders = {
  name: 'account-holders',
  label: 'Account holder',
  labelPlural: 'Account holders',
  labelField: 'name',
  approval: false,
  writeRoles: ['admin', 'operations'],
  fields: [
    { name: 'account_id', label: 'Account', type: 'ref', resource: 'accounts', required: true },
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'tax_id', label: 'Tax ID', type: 'text', sensitive: true },
    { name: 'date_of_birth', label: 'Date of birth', type: 'date', sensitive: true },
  ],
};
const owners = { ...holders, name: 'owners', label: 'Owner', labelPlural: 'Owners', fields: holders.fields.slice(1) };

const LIST_ROW = { id: 5, account_id: 9, name: 'Asha Sample', tax_id: '••••••234F', date_of_birth: null };
const FULL_ROW = { id: 5, account_id: 9, name: 'Asha Sample', tax_id: 'ZZZPS1234F', date_of_birth: '1980-02-03' };
const viewer = { id: 8, login: 'viewer', name: 'Viewer', roles: ['viewer'] };

const bodyOf = (fetchMock, method, path) => {
  const call = fetchMock.mock.calls.find(([url, init]) => String(url).split('?')[0] === path && (init?.method || 'GET') === method);
  return call ? JSON.parse(call[1].body) : undefined;
};

describe('sensitive helpers', () => {
  it('drops sensitive fields that were not changed and keeps the ones that were', () => {
    const body = { name: 'Asha', tax_id: '••••••234F', date_of_birth: null };
    expect(withoutUnchangedSensitive(holders.fields, body, LIST_ROW)).toEqual({ name: 'Asha' });
    expect(withoutUnchangedSensitive(holders.fields, { ...body, tax_id: 'ZZZPS9999Q' }, LIST_ROW)).toEqual({ name: 'Asha', tax_id: 'ZZZPS9999Q' });
    expect(withoutUnchangedSensitive(holders.fields, { name: 'Asha', tax_id: 'ZZZPS1234F', date_of_birth: null }, FULL_ROW)).toEqual({ name: 'Asha', date_of_birth: null });
    // A new row has nothing to compare with: everything is sent.
    expect(withoutUnchangedSensitive(holders.fields, body, null)).toEqual(body);
  });

  it('refuses a value that still holds mask characters', () => {
    expect(isMasked('••••1234')).toBe(true);
    expect(isMasked('ZZZPS1234F')).toBe(false);
    expect(maskedValueErrors(holders.fields, { tax_id: '••••12345' })).toEqual({ tax_id: 'Enter the full tax id, without the dots.' });
    expect(maskedValueErrors(holders.fields, { name: '•' })).toEqual({});
  });
});

describe('ChildTable with sensitive fields', () => {
  const setup = (user) => {
    const fetchMock = mockFetch({
      'GET /api/meta/resources': [holders],
      'GET /api/account-holders/5': FULL_ROW,
      'PUT /api/account-holders/5': FULL_ROW,
    });
    render(
      <Providers user={user}>
        <ChildTable resource="account-holders" parent={{ account_id: 9 }} rows={[LIST_ROW]} title="Joint holders" itemLabel="joint holder" />
      </Providers>,
    );
    return fetchMock;
  };

  it('fills the edit dialog from the record, not from the list row, and sends only what changed', async () => {
    const fetchMock = setup();
    expect(await screen.findByText('••••••234F')).toHaveClass('mono');
    await userEvent.click(screen.getByRole('button', { name: 'Edit joint holder Asha Sample' }));
    const dialog = await screen.findByRole('dialog');
    const taxId = await within(dialog).findByLabelText('Tax ID');
    expect(taxId).toHaveValue('ZZZPS1234F');
    expect(within(dialog).getByLabelText('Date of birth')).toHaveValue('1980-02-03');
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/account-holders/5')).toBe(true);

    await userEvent.clear(within(dialog).getByLabelText(/^Name/));
    await userEvent.type(within(dialog).getByLabelText(/^Name/), 'Asha Changed');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save joint holder' }));
    await waitFor(() => expect(bodyOf(fetchMock, 'PUT', '/api/account-holders/5')).toBeDefined());
    // Neither the tax id nor the date of birth is sent: the user did not touch them.
    expect(bodyOf(fetchMock, 'PUT', '/api/account-holders/5')).toEqual({ name: 'Asha Changed' });
  });

  it('sends a sensitive field the user did change', async () => {
    const fetchMock = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit joint holder Asha Sample' }));
    const dialog = await screen.findByRole('dialog');
    const taxId = await within(dialog).findByLabelText('Tax ID');
    await userEvent.clear(taxId);
    await userEvent.type(taxId, 'ZZZPS0000A');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save joint holder' }));
    await waitFor(() => expect(bodyOf(fetchMock, 'PUT', '/api/account-holders/5')).toBeDefined());
    expect(bodyOf(fetchMock, 'PUT', '/api/account-holders/5')).toEqual({ name: 'Asha Sample', tax_id: 'ZZZPS0000A' });
  });

  it('cannot save when the record could not be fetched', async () => {
    const fetchMock = mockFetch({ 'GET /api/meta/resources': [holders], 'GET /api/account-holders/5': [500, { error: { code: 'internal', message: 'Something went wrong' } }] });
    render(
      <Providers>
        <ChildTable resource="account-holders" parent={{ account_id: 9 }} rows={[LIST_ROW]} itemLabel="joint holder" />
      </Providers>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Edit joint holder Asha Sample' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('This joint holder could not be loaded.')).toBeInTheDocument();
    expect(within(dialog).queryByLabelText('Tax ID')).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Save joint holder' })).toBeDisabled();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it('reveals the full value on request for a user who may edit, and offers nothing to one who may not', async () => {
    setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Reveal tax id' }));
    expect(await screen.findByText('ZZZPS1234F')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Hide tax id' }));
    expect(screen.getByText('••••••234F')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reveal date of birth' }));
    expect(await screen.findByText('3 Feb 1980')).toBeInTheDocument();
  });

  it('shows only the mask to a viewer', async () => {
    setup(viewer);
    expect(await screen.findByText('••••••234F')).toBeInTheDocument();
    expect(screen.getByText('Hidden')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reveal/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Edit joint holder/ })).not.toBeInTheDocument();
  });
});

describe('ResourceForm with sensitive fields', () => {
  const at = (route, user = testUser) =>
    render(
      <Providers route={route} user={user}>
        <Routes>
          <Route path="/r/:resource" element={<p>List page</p>} />
          <Route path="/r/:resource/:id" element={<ResourceForm />} />
        </Routes>
      </Providers>,
    );

  it('never sends back a mask or a hidden date of birth', async () => {
    // The record route answered masked (it does for anyone it does not trust with the value).
    const fetchMock = mockFetch({ 'GET /api/meta/resources': [owners], 'GET /api/owners/5': LIST_ROW, 'PUT /api/owners/5': LIST_ROW });
    at('/r/owners/5');
    const name = await screen.findByLabelText(/^Name/);
    await userEvent.clear(name);
    await userEvent.type(name, 'Asha Renamed');
    await userEvent.click(screen.getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(bodyOf(fetchMock, 'PUT', '/api/owners/5')).toBeDefined());
    expect(bodyOf(fetchMock, 'PUT', '/api/owners/5')).toEqual({ name: 'Asha Renamed' });
  });

  it('asks for the full value when a mask was edited by hand', async () => {
    const fetchMock = mockFetch({ 'GET /api/meta/resources': [owners], 'GET /api/owners/5': LIST_ROW });
    at('/r/owners/5');
    await userEvent.type(await screen.findByLabelText('Tax ID'), '9');
    await userEvent.click(screen.getByRole('button', { name: /^Save/ }));
    expect(await screen.findByText('Enter the full tax id, without the dots.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it('tells a viewer why the value is cut short', async () => {
    mockFetch({ 'GET /api/meta/resources': [owners], 'GET /api/owners/5': LIST_ROW });
    at('/r/owners/5', viewer);
    expect(await screen.findByText('Your role sees the last four characters only.')).toBeInTheDocument();
    expect(screen.getByText('Hidden for your role.')).toBeInTheDocument();
  });
});

describe('ResourceList with sensitive fields', () => {
  it('does not sort on a sensitive column, even when the address asks for it', async () => {
    const fetchMock = mockFetch({ 'GET /api/meta/resources': [owners], 'GET /api/owners': { rows: [LIST_ROW], total: 1, page: 1, pageSize: 50 }, 'GET /api/owners/5': FULL_ROW });
    render(
      <Providers route="/r/owners?sort=tax_id&dir=desc">
        <Routes>
          <Route path="/r/:resource" element={<ResourceList />} />
        </Routes>
      </Providers>,
    );
    expect(await screen.findByText('••••••234F')).toBeInTheDocument();
    const listCall = fetchMock.mock.calls.find(([url]) => String(url).startsWith('/api/owners?'));
    expect(listCall[0]).not.toContain('sort=');
    const table = screen.getByRole('table');
    expect(within(table).queryByRole('button', { name: /Tax ID/ })).not.toBeInTheDocument();
    expect(within(table).getByRole('button', { name: /Name/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reveal tax id' }));
    expect(await screen.findByText('ZZZPS1234F')).toBeInTheDocument();
  });
});
