// Rows that look like a second copy, and which saved mapping a file was loaded with.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes, useParams } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { BatchDetail } from './BatchDetail.jsx';
import { ImportData } from './ImportData.jsx';

const col = (key, label, required = false) => ({ key, label, type: 'text', required, aliases: [], example: '' });
const batch = (o = {}) => ({
  id: 7, template_code: 'transactions', template_name: 'Transactions', template_target: 'transaction', file_name: 'june-second.csv', status: 'validated',
  requires_approval: true, postable: true, total_rows: 2, valid_rows: 2, error_rows: 0, posted_rows: 0, skipped_rows: 0, duplicate_rows: 1, options: {},
  uploaded_by: 7, uploaded_by_name: 'Test operator', uploaded_at: '2025-04-02T09:30:00Z',
  headers: ['Account', 'Type', 'Amount'], mapping: { Account: 'account', Type: 'type', Amount: 'gross_amount' },
  columns: [col('account', 'Account code', true), col('type', 'Transaction type', true), col('gross_amount', 'Gross amount')],
  first_errors: [], ...o,
});
const copy = { id: 72, row_no: 3, status: 'valid', raw: { Account: 'AC0001', Type: 'DEPOSIT', Amount: '75000' },
  errors: [{ path: '', message: 'Looks the same as row 3 of batch 4 ("june-first.csv"), which is already posted. Check that this is not a second copy before posting.', warning: true, duplicate: true, duplicate_of: { batch_id: 4, row_no: 3 } }] };
const other = { id: 71, row_no: 2, status: 'valid', raw: { Account: 'AC0001', Type: 'DEPOSIT', Amount: '20000' }, errors: [] };
const page = (list) => ({ rows: list, total: list.length, page: 1, pageSize: 50 });

const showBatch = () => render(
  <Providers route="/imports/batches/7">
    <Routes><Route path="/imports/batches/:id" element={<BatchDetail />} /></Routes>
  </Providers>,
);
afterEach(() => vi.unstubAllGlobals());

describe('BatchDetail: possible second copies', () => {
  it('warns before posting, shows the reason on the row, and narrows the list to those rows', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/imports/batches/7': batch(),
      'GET /api/imports/batches/7/rows': (url) => page(new URL(url, 'http://test').searchParams.get('duplicates') ? [copy] : [other, copy]),
      'GET /api/action-requests': { rows: [], total: 0 },
      'GET /api/action-requests/settings': { required: true, kinds: [] },
    });
    showBatch();
    expect(await screen.findByText('1 row looks like a second copy.')).toBeInTheDocument();
    expect(screen.getByText(/It says the same as a row an earlier batch already posted/)).toBeInTheDocument();
    expect(await screen.findByText(/Looks the same as row 3 of batch 4/)).toBeInTheDocument();
    expect(screen.getByText('20000')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show it' }));
    await waitFor(() => expect(screen.queryByText('20000')).not.toBeInTheDocument());
    const asked = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/rows')).at(-1);
    expect(asked).toContain('duplicates=1');
    expect(asked).not.toContain('status=');
    expect(screen.getByRole('button', { name: 'Filter rows' })).toHaveTextContent('Possible second copies');
    expect(screen.queryByRole('button', { name: 'Show it' })).not.toBeInTheDocument();
  });

  it('says nothing once the batch is posted, or when no row is flagged', async () => {
    mockFetch({
      'GET /api/imports/batches/7': batch({ status: 'posted', posted_rows: 2 }),
      'GET /api/imports/batches/7/rows': page([other, copy]),
      'GET /api/action-requests': { rows: [], total: 0 },
      'GET /api/action-requests/settings': { required: true, kinds: [] },
    });
    showBatch();
    await screen.findByText('20000');
    expect(screen.queryByText(/second copy\./)).not.toBeInTheDocument();
  });

  it('names the saved mapping and the version the file was loaded with', async () => {
    mockFetch({
      'GET /api/imports/batches/7': batch({ duplicate_rows: 0, mapping_id: 4, mapping_name: 'Broker file', mapping_version: 3, options: { mapping_adjusted: true } }),
      'GET /api/imports/batches/7/rows': page([other]),
      'GET /api/action-requests': { rows: [], total: 0 },
      'GET /api/action-requests/settings': { required: true, kinds: [] },
    });
    showBatch();
    expect(await screen.findByText('Broker file, version 3 (changed for this file)')).toBeInTheDocument();
  });
});

describe('ImportData: which saved mapping a file is loaded with', () => {
  const prices = {
    code: 'prices', name: 'Prices and NAVs', target: 'price', description: 'Closing prices.', requires_approval: false, postable: true, available: true,
    columns: [col('security', 'Security code or ISIN', true), col('date', 'Date', true), col('close', 'Close', true)],
  };
  const inspected = {
    template_code: 'prices', file_name: 'vendor.csv', headers: ['ISIN', 'Dt', 'Px'], row_count: 1, sample: [{ ISIN: 'INE000A01010', Dt: '31/03/2025', Px: '251.40' }],
    columns: prices.columns, mapping: { ISIN: 'security' }, missing_required: ['date', 'close'], unmapped_headers: ['Dt', 'Px'], duplicate_of: null,
  };
  function Landed() {
    return <p>Batch page {useParams().id}</p>;
  }

  it('lists saved mappings with their version and sends the one that was applied with the file', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/imports/templates': [prices],
      'GET /api/imports/mappings': [{ id: 4, template_code: 'prices', name: 'Vendor feed', version: 3, mapping: { isin: 'security', DT: 'date', px: 'close' } }],
      'POST /api/imports/mappings': [201, { id: 4, version: 3 }],
      'POST /api/imports/inspect': inspected,
      'POST /api/imports/batches': [201, { id: 12, valid_rows: 1, error_rows: 0 }],
    });
    render(
      <Providers route="/imports?template=prices">
        <Routes>
          <Route path="/imports" element={<ImportData />} />
          <Route path="/imports/batches/:id" element={<Landed />} />
        </Routes>
      </Providers>,
    );
    await user.upload(await screen.findByLabelText('File to import'), new File(['ISIN,Dt,Px\nINE000A01010,31/03/2025,251.40\n'], 'vendor.csv', { type: 'text/csv' }));
    const select = await screen.findByLabelText('Saved mapping');
    expect(within(select).getByRole('option', { name: 'Vendor feed (version 3)' })).toBeInTheDocument();
    await user.selectOptions(select, 'Vendor feed (version 3)');
    await user.click(screen.getByRole('button', { name: 'Validate file' }));
    expect(await screen.findByText('Batch page 12')).toBeInTheDocument();
    const upload = fetchMock.mock.calls.find(([url, init]) => url === '/api/imports/batches' && init.method === 'POST');
    expect(upload[1].body.get('mapping_id')).toBe('4');
    expect(JSON.parse(upload[1].body.get('mapping'))).toEqual({ ISIN: 'security', Dt: 'date', Px: 'close' });
  });
});
