import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { AuditChange, AuditLog } from './AuditLog.jsx';
import { diffAudit } from './auditDiff.js';

const admin = { id: 1, login: 'admin', name: 'Test admin', roles: ['admin'] };
const base = { id: 1, at: '2026-03-12T08:35:00Z', user_id: 7, user_name: 'Test operator', user_login: 'ops', entity: 'broker', entity_id: 12 };

const broker = { id: 12, code: 'NB01', name: 'Northfield Broking', active: true, brokerage_rate: '0.25', notes: null, tags: ['equity'], updated_at: '2026-03-01T00:00:00Z', updated_by: 3 };
const updateRow = { ...base, action: 'update', before: broker, after: { ...broker, name: 'Northfield Broking Ltd', active: false, notes: 'Renamed', tags: ['equity'], updated_at: '2026-03-12T08:35:00Z', updated_by: 7 } };
const createRow = { ...base, id: 2, action: 'create', before: null, after: { id: 13, code: 'SB02', name: 'Southbank Securities', active: true, notes: null } };
const deleteRow = { ...base, id: 3, action: 'delete', before: { id: 14, code: 'OLD', name: 'Old Broker', active: false }, after: null };

const cells = (row) => within(row).getAllByRole('cell').map((cell) => cell.textContent);
const fieldRow = (name) => screen.getByRole('rowheader', { name }).closest('tr');
const headers = () => screen.getAllByRole('columnheader').map((th) => th.textContent);

afterEach(() => vi.unstubAllGlobals());

describe('diffAudit', () => {
  it('keeps only fields whose value differs, ignoring the update stamps', () => {
    const { kind, changes } = diffAudit(updateRow.before, updateRow.after);
    expect(kind).toBe('update');
    expect(changes).toEqual([
      { field: 'name', before: 'Northfield Broking', after: 'Northfield Broking Ltd' },
      { field: 'active', before: true, after: false },
      { field: 'notes', before: null, after: 'Renamed' },
    ]);
  });

  it('treats equal objects with a different key order, and null against missing, as unchanged', () => {
    expect(diffAudit({ limits: { a: 1, b: 2 }, note: null }, { limits: { b: 2, a: 1 } }).changes).toEqual([]);
  });

  it('reports a field that exists on only one side', () => {
    expect(diffAudit({ roles: ['viewer'] }, { roles: ['viewer'], email: 'a@example.test' }).changes).toEqual([{ field: 'email', before: undefined, after: 'a@example.test' }]);
  });

  it('classifies create, delete and actions with no recorded values', () => {
    expect(diffAudit(null, { name: 'A' }).kind).toBe('create');
    expect(diffAudit({ name: 'A' }, null).kind).toBe('delete');
    expect(diffAudit(null, null)).toEqual({ kind: 'none', changes: [] });
  });
});

describe('AuditChange', () => {
  it('shows old and new values for the changed fields of an update, and nothing else', () => {
    render(<AuditChange row={updateRow} />);
    expect(headers()).toEqual(['Field', 'Before', 'After']);
    expect(cells(fieldRow('Name'))).toEqual(['Northfield Broking', 'Northfield Broking Ltd']);
    expect(cells(fieldRow('Active'))).toEqual(['Yes', 'No']);
    expect(cells(fieldRow('Notes'))).toEqual(['—', 'Renamed']);
    expect(screen.getAllByRole('rowheader')).toHaveLength(3);
    expect(screen.queryByRole('rowheader', { name: 'Code' })).not.toBeInTheDocument();
    expect(screen.queryByRole('rowheader', { name: 'Updated at' })).not.toBeInTheDocument();
    expect(screen.getByText('Only the fields that changed are listed.')).toBeInTheDocument();
  });

  it('shows the new values only when the record was created', () => {
    render(<AuditChange row={createRow} />);
    expect(headers()).toEqual(['Field', 'Value']);
    expect(cells(fieldRow('Name'))).toEqual(['Southbank Securities']);
    expect(cells(fieldRow('Active'))).toEqual(['Yes']);
    expect(screen.queryByRole('rowheader', { name: 'Notes' })).not.toBeInTheDocument(); // empty on create
    expect(screen.getByText('This record was created with these values.')).toBeInTheDocument();
  });

  it('shows the last values only when the record was deleted', () => {
    render(<AuditChange row={deleteRow} />);
    expect(headers()).toEqual(['Field', 'Value when deleted']);
    expect(cells(fieldRow('Name'))).toEqual(['Old Broker']);
    expect(cells(fieldRow('Active'))).toEqual(['No']);
    expect(screen.getByText('This record was deleted. These were its last values.')).toBeInTheDocument();
  });

  it('says so when an action recorded no values', () => {
    render(<AuditChange row={{ ...base, entity: 'app_user', action: 'reset_password', before: null, after: null }} />);
    expect(screen.getByText('No field values were recorded for this action.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByText('Reset password')).toBeInTheDocument();
  });
});

describe('AuditLog', () => {
  const routes = {
    'GET /api/meta/resources': [{ name: 'brokers', label: 'Broker', fields: [] }],
    'GET /api/admin/audit-log/entities': ['app_user', 'broker'],
    'GET /api/admin/users/lookup': [{ id: 7, label: 'Test operator (ops)', login: 'ops', name: 'Test operator', active: true }],
    'GET /api/admin/audit-log/actions': ['create', 'delete', 'set_scopes', 'update'],
    'GET /api/admin/audit-log': { rows: [updateRow, createRow, deleteRow], total: 3, page: 1, pageSize: 50 },
  };
  const show = (user = admin) =>
    render(
      <Providers route="/admin/audit-log" user={user}>
        <AuditLog />
      </Providers>,
    );
  /** Opens a filter chip and picks one of its options. */
  const choose = async (filter, option) => {
    await userEvent.click(screen.getByRole('button', { name: `Filter by ${filter}` }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: option }));
  };
  const asked = (fetchMock, query) => fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/admin/audit-log?') && String(url).includes(query));

  it('lists changes and opens the comparison for a row', async () => {
    mockFetch(routes);
    show();

    const row = (await screen.findByRole('cell', { name: 'Update' })).closest('tr');
    expect(within(row).getByText('Test operator')).toBeInTheDocument();
    expect(within(row).getByText('Broker')).toBeInTheDocument();
    expect(within(row).getByText('12')).toBeInTheDocument();
    // A broker is a generic resource: the record id links to its page.
    expect(await within(row).findByRole('link', { name: 'Open broker 12' })).toHaveAttribute('href', '/r/brokers/12');

    await userEvent.click(within(row).getByRole('cell', { name: 'Update' }));
    const dialog = screen.getByRole('dialog', { name: 'Change details' });
    expect(within(dialog).getByRole('rowheader', { name: 'Name' })).toBeInTheDocument();
    expect(within(dialog).getByText('Northfield Broking Ltd')).toBeInTheDocument();
  });

  it('sends the filters to the server and returns to the first page', async () => {
    const fetchMock = mockFetch(routes);
    show();
    await screen.findByRole('cell', { name: 'Update' });

    await choose('record type', 'Broker');
    await waitFor(() => expect(asked(fetchMock, 'entity=broker')).toBe(true));
    await choose('action', 'Delete');
    await choose('user', 'Test operator (ops)');
    await waitFor(() => expect(asked(fetchMock, 'entity=broker&action=delete&user_id=7&page=1&pageSize=50')).toBe(true));
    expect(screen.getByRole('button', { name: 'Filter by record type' })).toHaveTextContent('Broker');

    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByRole('button', { name: 'Filter by record type' })).not.toHaveTextContent('Broker');
    await waitFor(() => expect(fetchMock.mock.calls.at(-1)[0]).toBe('/api/admin/audit-log?page=1&pageSize=50'));
  });

  it('lets compliance filter by user and offers the actions the server has recorded', async () => {
    const fetchMock = mockFetch(routes);
    show({ id: 5, login: 'comp', name: 'Test compliance', roles: ['compliance'] });
    await screen.findByRole('cell', { name: 'Update' });
    await userEvent.click(screen.getByRole('button', { name: 'Filter by action' }));
    expect(await screen.findByRole('menuitemradio', { name: 'Set scopes' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    // The names come from the lookup; the administrators' user list is never asked for.
    expect(fetchMock.mock.calls.some(([url]) => String(url).split('?')[0] === '/api/admin/users')).toBe(false);
    await choose('user', 'Test operator (ops)');
    await waitFor(() => expect(asked(fetchMock, 'user_id=7')).toBe(true));
    // Choosing a record type asks for that type's actions.
    await choose('record type', 'Broker');
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/admin/audit-log/actions?entity=broker'))).toBe(true));
  });

  it('does not ask for the log when the role cannot read it', () => {
    const fetchMock = mockFetch(routes);
    show({ id: 7, login: 'ops', name: 'Test operator', roles: ['operations'] });
    expect(screen.getByText('You do not have access to the audit log')).toBeInTheDocument();
    expect(screen.getByText('Only compliance and administrators can read it.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/admin/'))).toBe(false);
  });
});
