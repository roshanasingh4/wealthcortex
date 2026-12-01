import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes, useParams } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { ImportData } from './ImportData.jsx';

const col = (key, label, required = false, extra = {}) => ({ key, label, type: 'text', required, aliases: [], example: '', ...extra });
const prices = {
  code: 'prices', name: 'Prices and NAVs', target: 'price', description: 'Closing prices or NAVs by security and date.', requires_approval: false, postable: true, available: true,
  columns: [col('security', 'Security code or ISIN', true), col('date', 'Date', true), col('close', 'Close', true, { example: '251.40' }), col('source', 'Source')],
};
const transactions = { code: 'transactions', name: 'Transactions', target: 'transaction', description: 'Trades and other transactions.', requires_approval: true, postable: true, available: true, columns: [] };
const corporate = { code: 'corporate_actions', name: 'Corporate actions', target: 'corporate_action', description: 'Announced corporate actions.', requires_approval: true, postable: true, available: false, unavailable_reason: 'Corporate actions are not available: the module is not installed.', columns: [] };
const holdings = { code: 'custodian_holdings', name: 'Custodian holdings statement', target: 'statement', description: 'Holdings as reported by the custodian.', requires_approval: false, postable: false, available: true, columns: [] };

const inspected = {
  template_code: 'prices', file_name: 'vendor.csv', headers: ['ISIN', 'Dt', 'Px', 'Remarks'], row_count: 2,
  sample: [{ ISIN: 'INE000A01010', Dt: '31/03/2025', Px: '251.40', Remarks: 'ok' }],
  columns: prices.columns, mapping: { ISIN: 'security' }, missing_required: ['date', 'close'], unmapped_headers: ['Dt', 'Px', 'Remarks'], duplicate_of: null,
};

function Landed() {
  return <p>Batch page {useParams().id}</p>;
}
const show = (route = '/imports', user) => render(
  <Providers route={route} user={user}>
    <Routes>
      <Route path="/imports" element={<ImportData />} />
      <Route path="/imports/batches/:id" element={<Landed />} />
    </Routes>
  </Providers>,
);
const file = () => new File(['ISIN,Dt,Px,Remarks\nINE000A01010,31/03/2025,251.40,ok\n'], 'vendor.csv', { type: 'text/csv' });

afterEach(() => vi.unstubAllGlobals());

describe('ImportData', () => {
  it('lists the templates with what happens after validation, and holds back one that is not available', async () => {
    mockFetch({ 'GET /api/imports/templates': [prices, transactions, corporate, holdings] });
    show();
    const row = (await screen.findByText('Prices and NAVs')).closest('.imports-template');
    expect(within(row).getByText('Posted without approval')).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Download sample file for Prices and NAVs' })).toBeInTheDocument();
    expect(within(screen.getByText('Transactions').closest('.imports-template')).getByText('Posted after a checker approves')).toBeInTheDocument();
    expect(within(screen.getByText('Custodian holdings statement').closest('.imports-template')).getByText('Compared in reconciliation, never posted')).toBeInTheDocument();
    const off = screen.getByText('Corporate actions').closest('.imports-template');
    expect(within(off).getByText(/not available/)).toBeInTheDocument();
    expect(within(off).getByRole('radio', { name: 'Use template Corporate actions' })).toBeDisabled();
    expect(within(row).getByRole('radio', { name: 'Use template Prices and NAVs' })).toBeEnabled();
    // The file can only be chosen once a template is.
    expect(screen.queryByLabelText('File to import')).not.toBeInTheDocument();
  });

  it('preselects headings that matched, warns about required fields without one, and loads the file once they are mapped', async () => {
    const fetchMock = mockFetch({
      'GET /api/imports/templates': [prices, transactions],
      'GET /api/imports/mappings': [],
      'POST /api/imports/inspect': inspected,
      'POST /api/imports/mappings': [201, { id: 4 }],
      'POST /api/imports/batches': [201, { id: 31, valid_rows: 2, error_rows: 0 }],
    });
    show();
    await userEvent.click(await screen.findByRole('radio', { name: 'Use template Prices and NAVs' }));
    expect(screen.getByRole('radio', { name: 'Use template Prices and NAVs' })).toBeChecked();
    await userEvent.upload(screen.getByLabelText('File to import'), file());

    // The match the server found is already chosen, and says so.
    const matched = await screen.findByLabelText('File heading for Security code or ISIN');
    expect(matched).toHaveValue('ISIN');
    expect(within(matched.closest('tr')).getByText('Auto-matched')).toBeInTheDocument();
    expect(screen.getByText('INE000A01010')).toBeInTheDocument(); // first value from the file
    // Required fields with no heading are highlighted and block the upload.
    const dateSelect = screen.getByLabelText('File heading for Date');
    expect(dateSelect).toHaveValue('');
    expect(dateSelect).toHaveAttribute('aria-invalid', 'true');
    expect(within(dateSelect.closest('tr')).getByText('Missing')).toBeInTheDocument();
    expect(screen.getAllByText('No heading matched this required field. Choose the heading that holds it.')).toHaveLength(2);
    expect(screen.getByRole('alert')).toHaveTextContent('2 required fields have no heading yet: Date, Close.');
    const optional = screen.getByLabelText('File heading for Source').closest('tr'); // optional
    expect(within(optional).queryByText('Missing')).not.toBeInTheDocument();
    expect(within(optional).getByText('Not mapped')).toBeInTheDocument();
    const validate = screen.getByRole('button', { name: 'Validate file' });
    expect(validate).toBeDisabled();

    await userEvent.selectOptions(dateSelect, 'Dt');
    expect(within(dateSelect.closest('tr')).getByText('Chosen')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('One required field has no heading yet: Close.');
    await userEvent.selectOptions(screen.getByLabelText('File heading for Close'), 'Px');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Not used from the file: Remarks.')).toBeInTheDocument();
    expect(validate).toBeEnabled();

    await userEvent.type(screen.getByLabelText('Save this mapping as'), 'Vendor feed');
    await userEvent.click(validate);
    expect(await screen.findByText('Batch page 31')).toBeInTheDocument();

    const mapping = { ISIN: 'security', Dt: 'date', Px: 'close', Remarks: '' };
    const saved = fetchMock.mock.calls.find(([url, init]) => url === '/api/imports/mappings' && init.method === 'POST');
    expect(JSON.parse(saved[1].body)).toEqual({ template_code: 'prices', name: 'Vendor feed', mapping });
    const upload = fetchMock.mock.calls.find(([url]) => url === '/api/imports/batches');
    expect(upload[1].body.get('template_code')).toBe('prices');
    expect(JSON.parse(upload[1].body.get('mapping'))).toEqual(mapping);
    expect(upload[1].body.get('file').name).toBe('vendor.csv');
    expect(upload[1].body.get('options')).toBeNull();
  });

  it('flags a heading chosen for two fields', async () => {
    mockFetch({ 'GET /api/imports/templates': [prices], 'GET /api/imports/mappings': [], 'POST /api/imports/inspect': { ...inspected, mapping: { ISIN: 'security', Dt: 'date', Px: 'close' }, missing_required: [] } });
    show('/imports?template=prices');
    await userEvent.upload(await screen.findByLabelText('File to import'), file());
    await userEvent.selectOptions(await screen.findByLabelText('File heading for Source'), 'Px');
    expect(screen.getAllByText('This heading is chosen for more than one field.')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Validate file' })).toBeDisabled();
  });

  it('applies a saved mapping', async () => {
    mockFetch({
      'GET /api/imports/templates': [prices],
      'GET /api/imports/mappings': [{ id: 4, template_code: 'prices', name: 'Vendor feed', mapping: { isin: 'security', DT: 'date', px: 'close' } }],
      'POST /api/imports/inspect': inspected,
    });
    show('/imports?template=prices');
    await userEvent.upload(await screen.findByLabelText('File to import'), file());
    await userEvent.selectOptions(await screen.findByLabelText('Saved mapping'), 'Vendor feed');
    expect(screen.getByLabelText('File heading for Date')).toHaveValue('Dt');
    expect(screen.getByLabelText('File heading for Close')).toHaveValue('Px');
    expect(screen.getByRole('button', { name: 'Validate file' })).toBeEnabled();
    expect(screen.getByLabelText('Save this mapping as')).toHaveValue('Vendor feed');
  });

  it('stops a file that was loaded before, unless an administrator chooses to load it again', async () => {
    const routes = {
      'GET /api/imports/templates': [prices], 'GET /api/imports/mappings': [],
      'POST /api/imports/inspect': { ...inspected, mapping: { ISIN: 'security', Dt: 'date', Px: 'close' }, missing_required: [], duplicate_of: { id: 12, file_name: 'vendor.csv', status: 'posted' } },
      'POST /api/imports/batches': [201, { id: 32, valid_rows: 2, error_rows: 0 }],
    };
    mockFetch(routes);
    const first = show('/imports?template=prices');
    await userEvent.upload(await screen.findByLabelText('File to import'), file());
    expect(await screen.findByRole('alert')).toHaveTextContent('This exact file was already loaded as batch 12 (vendor.csv), which is posted. Delete that batch first, or ask an administrator to load the file again.');
    expect(screen.getByRole('button', { name: 'Validate file' })).toBeDisabled();
    expect(screen.queryByLabelText('Load this file again anyway')).not.toBeInTheDocument();
    first.unmount();

    const fetchMock = mockFetch(routes);
    show('/imports?template=prices', { id: 1, login: 'adm', name: 'Test admin', roles: ['admin'] });
    await userEvent.upload(await screen.findByLabelText('File to import'), file());
    await userEvent.click(await screen.findByLabelText('Load this file again anyway'));
    await userEvent.click(screen.getByRole('button', { name: 'Validate file' }));
    expect(await screen.findByText('Batch page 32')).toBeInTheDocument();
    const upload = fetchMock.mock.calls.find(([url]) => url === '/api/imports/batches');
    expect(JSON.parse(upload[1].body.get('options'))).toEqual({ force: true });
  });

  it('says why a file could not be read and lets the user pick another', async () => {
    mockFetch({ 'GET /api/imports/templates': [prices], 'POST /api/imports/inspect': [400, { error: { code: 'validation', message: 'Old .xls workbooks are not supported. Save the file as .xlsx or .csv and upload it again.' } }] });
    show('/imports?template=prices');
    await userEvent.upload(await screen.findByLabelText('File to import'), new File(['x'], 'old.xls'), { applyAccept: false });
    expect(await screen.findByRole('alert')).toHaveTextContent('Old .xls workbooks are not supported.');
    expect(screen.getByLabelText('File to import')).toBeEnabled();
  });
});
