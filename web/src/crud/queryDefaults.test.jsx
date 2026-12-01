import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { ResourceForm } from './ResourceForm.jsx';
import { Providers, mockFetch } from '../test/helpers.jsx';

const owners = {
  name: 'owners',
  label: 'Owner',
  labelPlural: 'Owners',
  group: 'Clients',
  labelField: 'name',
  approval: false,
  writeRoles: ['admin', 'operations'],
  fields: [
    { name: 'family_group_id', label: 'Family group', type: 'ref', resource: 'family-groups', required: true },
    { name: 'code', label: 'Code', type: 'text', required: true },
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'status', label: 'Status', type: 'text', readOnly: true },
  ],
};

afterEach(() => vi.unstubAllGlobals());

describe('ResourceForm query-string defaults', () => {
  it('prefills a new row from the query string and returns to return_to after saving', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/meta/resources': [owners],
      'GET /api/family-groups/4': { id: 4, name: 'Sample family' },
      'POST /api/owners': [201, { id: 9 }],
    });
    render(
      <Providers route="/r/owners/new?family_group_id=4&name=Sample%20owner&status=closed&return_to=/clients">
        <Routes>
          <Route path="/clients" element={<p>Client directory page</p>} />
          <Route path="/r/:resource" element={<p>List page</p>} />
          <Route path="/r/:resource/new" element={<ResourceForm />} />
        </Routes>
      </Providers>,
    );

    expect(await screen.findByLabelText(/^Name/)).toHaveValue('Sample owner');
    await waitFor(() => expect(screen.getByLabelText(/^Family group/)).toHaveValue('Sample family'));
    expect(screen.getByRole('link', { name: 'Back to the previous page' })).toHaveAttribute('href', '/clients');

    await user.type(screen.getByLabelText(/^Code/), 'OW01');
    await user.click(screen.getByRole('button', { name: 'Save owner' }));

    expect(await screen.findByText('Client directory page')).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([, init]) => init && init.method === 'POST');
    expect(JSON.parse(post[1].body)).toEqual({ family_group_id: 4, code: 'OW01', name: 'Sample owner' });
  });

  it('ignores a return_to that leaves the app', async () => {
    mockFetch({ 'GET /api/meta/resources': [owners] });
    render(
      <Providers route="/r/owners/new?return_to=//elsewhere.example">
        <Routes>
          <Route path="/r/:resource/new" element={<ResourceForm />} />
        </Routes>
      </Providers>,
    );
    expect(await screen.findByRole('link', { name: 'Back to owners' })).toHaveAttribute('href', '/r/owners');
  });
});
