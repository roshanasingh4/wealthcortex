import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes, useParams } from 'react-router-dom';
import { ACTIONS, can } from '../../lib/permissions.js';
import { buildNav } from '../../shell/nav.js';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import definition from './index.jsx';
import { RunList } from './RunList.jsx';
import { RunPage } from './RunPage.jsx';
import { cleanMapping, formatFigure, skippedReasons, unmappedTypes } from './util.js';

// All names, codes and figures below are invented.
const ops = { id: 7, login: 'ops', name: 'Test operator', roles: ['operations'] };
const checker = { id: 2, login: 'chk', name: 'Test checker', roles: ['checker'] };
const compliance = { id: 3, login: 'cmp', name: 'Test compliance', roles: ['compliance'] };
const viewer = { id: 4, login: 'view', name: 'Test viewer', roles: ['viewer'] };
const dealer = { id: 5, login: 'deal', name: 'Test dealer', roles: ['dealer'] };

const field = (name, label, type = 'text', required = false) => ({ name, label, type, required });
const meta = {
  datasets: [
    { code: 'positions', label: 'Opening positions', kind: 'book', help: 'Holdings on the opening date.', fields: [field('account', 'Account', 'text', true), field('security', 'Security', 'text', true), field('quantity', 'Quantity', 'number', true), field('cost', 'Total cost', 'number')] },
    { code: 'transactions', label: 'Transactions', kind: 'book', help: 'Every transaction from the opening date.', fields: [field('account', 'Account', 'text', true)] },
    { code: 'ref_holdings', label: 'Reported holdings', kind: 'reference', help: 'The other system\'s holdings statement.', fields: [field('account', 'Account', 'text', true), field('security', 'Security', 'text', true), field('quantity', 'Quantity', 'number')] },
  ],
  metrics: [
    { code: 'quantity', label: 'Quantity', abs: '0.0005', rel: '0' },
    { code: 'cost', label: 'Cost', abs: '1', rel: '0.00001' },
    { code: 'market_value', label: 'Market value', abs: '1', rel: '0.00001' },
  ],
  causes: { rounding: 'Rounding', price_difference: 'Price difference', lot_method_differs: 'Lot-matching method differs', unexplained: 'Not explained' },
  lot_methods: ['fifo', 'lifo', 'average', 'highest_cost'],
  txn_types: ['BUY', 'DIVIDEND', 'SELL'],
};

const summary = {
  total: 40, matched: 37, breaks: 3, matched_pct: '92.50', accounts: 2,
  by_metric: { quantity: { total: 20, matched: 20, breaks: 0 }, cost: { total: 10, matched: 8, breaks: 2 }, market_value: { total: 10, matched: 9, breaks: 1 } },
  by_cause: { lot_method_differs: 2, price_difference: 1 },
  by_status: { match: 37, break: 3 },
  loaded: { accounts: 2, securities: 6, transactions: 48, prices: 30, accrual_rows: 0, rejected: 1 },
  first_date: '2025-04-01', last_date: '2025-06-30',
};

const baseRun = {
  id: 5, name: 'June quarter against Ledgerline', source_system: 'Ledgerline', opening_date: '2025-04-01', lot_method: 'fifo', status: 'draft',
  tolerances: {}, settings: {}, summary: null, issues: [], files: [], signoffs: [], effective_tolerances: {}, stale: false,
  compared_at: null, compared_by: null, updated_at: '2025-07-02T09:00:00Z',
};
const comparedRun = {
  ...baseRun, status: 'compared', summary, compared_at: '2025-07-02T10:15:00Z', compared_by: 7,
  files: [{ id: 11, dataset: 'positions', file_name: 'opening.csv', sheet: null, header_row: 3, headers: ['Client', 'Scrip', 'Qty'], mapping: { account: 'Client', security: 'Scrip', quantity: 'Qty' }, row_count: 12, skipped: [{ row_no: 16, reason: 'Total or subtotal row' }], errors: [] }],
  issues: [{ dataset: 'transactions', row_no: 9, account: 'AC-001', security: 'Northwind Mills', severity: 'rejected', message: 'The transaction type "Div recd" is not recognised. Map it to a type in the run\'s settings and run again.', unmapped_type: 'Div recd' }],
};

const resultRows = [
  { id: 301, metric: 'cost', metric_label: 'Cost', account: 'AC-001', security: 'Northwind Mills', as_of: '2025-06-30', period_from: null, reference: '152340.0000', computed: '151990.0000', difference: '-350.0000', status: 'break', cause: 'lot_method_differs', cause_label: 'Lot-matching method differs', cause_detail: 'The cost agrees when sales are matched to the highest-cost lots first.' },
  { id: 302, metric: 'market_value', metric_label: 'Market value', account: 'AC-002', security: 'Harbour Foods', as_of: '2025-06-30', period_from: null, reference: '98000.0000', computed: '98420.0000', difference: '420.0000', status: 'break', cause: 'price_difference', cause_label: 'Price difference', cause_detail: 'The other system valued it at 245.00, the price loaded here is 246.05.' },
];
const drill = {
  result: resultRows[0],
  reference: { dataset: 'ref_holdings', rows: [{ row_no: 14, raw: { Client: 'AC-001', Scrip: 'Northwind Mills', 'Book value': '1,52,340.00' } }] },
  computed: {
    kind: 'holding',
    lots: [{ lot_id: 1, acquired_date: '2024-11-05', quantity: '400.000000', cost_per_unit: '379.9750', cost: '151990.0000', price: '410.0000', market_value: '164000.0000', unrealized_gain: '12010.0000' }],
    lot_totals: { cost: '151990.0000', market_value: '164000.0000', unrealized_gain: '12010.0000' },
    transactions: [{ id: 71, trade_date: '2025-05-12', type_code: 'SELL', type_name: 'Sell', quantity: '100.000000', price: '402.0000', net_amount: '40150.0000', narration: 'Part sale' }],
    prices: [{ date: '2025-06-30', close: '410.0000' }],
  },
  stale: false,
};

function Landed() {
  return <p>Run page {useParams().id}</p>;
}
const showList = (user = ops) => render(
  <Providers route="/parallel-run" user={user}>
    <Routes>
      <Route path="/parallel-run" element={<RunList />} />
      <Route path="/parallel-run/:id" element={<Landed />} />
    </Routes>
  </Providers>,
);
const showRun = (tab, user = ops) => render(
  <Providers route={`/parallel-run/5?tab=${tab}`} user={user}>
    <Routes>
      <Route path="/parallel-run/:id" element={<RunPage />} />
      <Route path="/parallel-run" element={<p>Run list</p>} />
    </Routes>
  </Providers>,
);
const csv = () => new File(['Holdings report\n\nClient,Scrip,Qty,Book value\nAC-001,Northwind Mills,400,"1,52,340.00"\n'], 'opening.csv', { type: 'text/csv' });
const calls = (fetchMock, method, path) => fetchMock.mock.calls.filter(([url, init = {}]) => String(url).split('?')[0] === path && (init.method || 'GET').toUpperCase() === method);

afterEach(() => vi.unstubAllGlobals());

describe('helpers', () => {
  it('formats a figure by its kind and tidies mappings', () => {
    expect(formatFigure('quantity', '400.000000')).toBe('400');
    expect(formatFigure('twr', '4.5')).toBe('4.50%');
    expect(formatFigure('cost', '-350', { sign: true })).toBe('-350.00');
    expect(cleanMapping({ account: 'Client', cost: '' })).toEqual({ account: 'Client' });
    expect(skippedReasons([{ row_no: 1, reason: 'a' }, { row_no: 2, reason: 'b' }, { row_no: 3, reason: 'b' }])).toEqual([['b', 2], ['a', 1]]);
    expect([...unmappedTypes([{ unmapped_type: 'Div recd' }, { unmapped_type: 'div recd' }, { message: 'x' }]).entries()]).toEqual([['div recd', 'Div recd']]);
  });
});

describe('who sees parallel run', () => {
  const link = definition.nav[0];
  const labels = (user) => buildNav(definition.nav, [], user).flatMap((g) => g.links.map((l) => l.label));

  it('is in Operations for operations, checkers, compliance and administrators only', () => {
    expect(link).toMatchObject({ group: 'Operations', label: 'Parallel run', path: '/parallel-run', permission: 'parallelRun.read' });
    expect(ACTIONS['parallelRun.read']).toEqual({ roles: ['operations', 'checker', 'compliance'], firmWide: true });
    for (const user of [ops, checker, compliance, { id: 1, roles: ['admin'] }]) expect(labels(user)).toEqual(['Parallel run']);
    for (const user of [viewer, dealer]) expect(labels(user)).toEqual([]);
  });

  it('guards both routes with the same rule, and refuses users limited to some clients', () => {
    expect(definition.routes.map((r) => r.path)).toEqual(['/parallel-run', '/parallel-run/:id']);
    for (const route of definition.routes) {
      expect(can(viewer, route.permission).allowed).toBe(false);
      expect(can(dealer, route.permission).allowed).toBe(false);
      expect(can(checker, route.permission).allowed).toBe(true);
      expect(can(ops, route.permission, { restricted: true }).allowed).toBe(false);
    }
  });
});

describe('RunList', () => {
  it('lists the runs with their outcome', async () => {
    mockFetch({ 'GET /api/parallel-runs': { rows: [comparedRun, { ...baseRun, id: 6, name: 'Dry run' }] }, 'GET /api/parallel-runs/meta': meta });
    showList();
    const row = (await screen.findByText('June quarter against Ledgerline')).closest('tr');
    expect(within(row).getByText('Ledgerline')).toBeInTheDocument();
    expect(within(row).getByText('Compared')).toBeInTheDocument();
    expect(within(row).getByText('92.50%')).toBeInTheDocument();
    expect(within(row).getByText('3')).toBeInTheDocument();
    expect(within(row).getByText('Waiting for sign-off')).toBeInTheDocument();
    expect(within(screen.getByText('Dry run').closest('tr')).getByText('Not compared yet')).toBeInTheDocument();
    expect(screen.getByText(/never touches live accounts/)).toBeInTheDocument();
  });

  it('creates a run after checking the name, and opens it', async () => {
    const fetchMock = mockFetch({ 'GET /api/parallel-runs': { rows: [] }, 'GET /api/parallel-runs/meta': meta, 'POST /api/parallel-runs': [201, { ...baseRun, id: 9 }] });
    showList();
    expect(await screen.findByText('No parallel runs yet')).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: 'New run' })[0]);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save run' }));
    expect(within(dialog).getByText(/Give the run a name/)).toBeInTheDocument();
    expect(calls(fetchMock, 'POST', '/api/parallel-runs')).toHaveLength(0);

    await userEvent.type(within(dialog).getByLabelText(/^Name/), 'June quarter against Ledgerline');
    await userEvent.type(within(dialog).getByLabelText(/^Other system/), 'Ledgerline');
    await userEvent.selectOptions(within(dialog).getByLabelText(/^Lot-matching method/), 'Average cost');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save run' }));
    expect(await screen.findByText('Run page 9')).toBeInTheDocument();
    const [post] = calls(fetchMock, 'POST', '/api/parallel-runs');
    expect(JSON.parse(post[1].body)).toEqual({ name: 'June quarter against Ledgerline', source_system: 'Ledgerline', opening_date: null, lot_method: 'average' });
  });

  it('offers no New run button to a checker', async () => {
    mockFetch({ 'GET /api/parallel-runs': { rows: [] } });
    showList(checker);
    expect(await screen.findByText('No parallel runs yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New run' })).not.toBeInTheDocument();
  });
});

describe('Files', () => {
  const inspected = {
    dataset: 'positions', fields: meta.datasets[0].fields, sheets: [], sheet: null, header_row: 3, headers: ['Client', 'Scrip', 'Qty', 'Book value'],
    mapping: { account: 'Client', security: 'Scrip' }, suggested: { account: 'Client', security: 'Scrip' }, unmapped_required: ['quantity'], rows: 1,
    preview: [{ row_no: 4, account: 'AC-001', security: 'Northwind Mills', bad: false }], skipped: [{ row_no: 5, reason: 'Total or subtotal row' }], skipped_count: 1, errors: [], error_count: 0,
  };

  it('shows the two groups with what is loaded', async () => {
    mockFetch({ 'GET /api/parallel-runs/5': comparedRun, 'GET /api/parallel-runs/meta': meta });
    showRun('files');
    expect(await screen.findByRole('heading', { name: 'The book' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Reported results' })).toBeInTheDocument();
    const loaded = screen.getByRole('list', { name: 'Files loaded for Opening positions' });
    expect(within(loaded).getByText('opening.csv')).toBeInTheDocument();
    expect(within(loaded).getByText(/12 rows · headings on row 3 · 1 row skipped/)).toBeInTheDocument();
    expect(within(loaded).getByText('1 row skipped: Total or subtotal row')).toBeInTheDocument();
    expect(screen.getByText(/negatives in brackets and dates written dd\/mm\/yyyy/)).toBeInTheDocument();
  });

  it('inspects a file, maps its headings, saves the mapping and loads it with the right fields', async () => {
    const fetchMock = mockFetch({
      'GET /api/parallel-runs/5': baseRun, 'GET /api/parallel-runs/meta': meta, 'GET /api/parallel-runs/profiles': [],
      'POST /api/parallel-runs/inspect': inspected,
      'POST /api/parallel-runs/profiles': [201, { id: 3, name: 'Ledgerline holdings' }],
      'POST /api/parallel-runs/5/files': [201, { id: 12, dataset: 'positions', file_name: 'opening.csv', row_count: 1 }],
    });
    showRun('files');
    await userEvent.click(await screen.findByRole('button', { name: 'Add file for Opening positions' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.upload(within(dialog).getByLabelText(/^File/), csv());

    // What the server recognised is chosen already; the required field without a heading blocks the upload.
    expect(await within(dialog).findByLabelText('File heading for Account')).toHaveValue('Client');
    expect(within(dialog).getByLabelText('Heading row')).toHaveValue('3');
    const quantity = within(dialog).getByLabelText('File heading for Quantity');
    expect(quantity).toHaveValue('');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('One required field has no heading yet: Quantity.');
    const load = within(dialog).getByRole('button', { name: 'Load file' });
    expect(load).toBeDisabled();
    expect(within(dialog).getByText('1 row will be loaded, 1 skipped.')).toBeInTheDocument();
    expect(within(dialog).getByText('Northwind Mills')).toBeInTheDocument(); // preview of the first row as read

    const [first] = calls(fetchMock, 'POST', '/api/parallel-runs/inspect');
    expect(first[1].body.get('dataset')).toBe('positions');
    expect(first[1].body.get('file').name).toBe('opening.csv');
    expect(first[1].body.get('mapping')).toBeNull();

    await userEvent.selectOptions(quantity, 'Qty');
    await userEvent.selectOptions(within(dialog).getByLabelText('File heading for Total cost'), 'Book value');
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(load).toBeEnabled();
    await userEvent.type(within(dialog).getByLabelText(/^Save this mapping as/), 'Ledgerline holdings');
    await userEvent.click(load);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const mapping = { account: 'Client', security: 'Scrip', quantity: 'Qty', cost: 'Book value' };
    const [profile] = calls(fetchMock, 'POST', '/api/parallel-runs/profiles');
    expect(JSON.parse(profile[1].body)).toEqual({ name: 'Ledgerline holdings', dataset: 'positions', mapping, options: { header_row: 3 } });
    const [upload] = calls(fetchMock, 'POST', '/api/parallel-runs/5/files');
    expect(upload[1].body.get('dataset')).toBe('positions');
    expect(JSON.parse(upload[1].body.get('mapping'))).toEqual(mapping);
    expect(JSON.parse(upload[1].body.get('options'))).toEqual({ header_row: 3 });
    expect(upload[1].body.get('replace')).toBe('true');
    expect(upload[1].body.get('profile_id')).toBeNull();
    expect(upload[1].body.get('file').name).toBe('opening.csv');
  });

  it('asks which row holds the headings when none is recognised, and reads the file again from that row', async () => {
    let asked = 0;
    const fetchMock = mockFetch({
      'GET /api/parallel-runs/5': baseRun, 'GET /api/parallel-runs/meta': meta, 'GET /api/parallel-runs/profiles': [],
      'POST /api/parallel-runs/inspect': () => {
        asked += 1;
        return asked === 1
          ? { dataset: 'positions', fields: meta.datasets[0].fields, sheets: ['Holdings', 'Notes'], sheet: 'Holdings', header_row: null, headers: [], mapping: {}, preview: [], skipped: [], errors: [], unmapped_required: ['account', 'security', 'quantity'], rows: 0, first_lines: [{ row_no: 1, cells: ['Holdings report'] }, { row_no: 2, cells: ['A/c', 'Name of scrip', 'Nos'] }] }
          : { ...inspected, sheets: ['Holdings', 'Notes'], sheet: 'Holdings', header_row: 2, headers: ['A/c', 'Name of scrip', 'Nos'], mapping: {}, suggested: {} };
      },
    });
    showRun('files');
    await userEvent.click(await screen.findByRole('button', { name: 'Add file for Opening positions' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.upload(within(dialog).getByLabelText(/^File/), csv());
    expect(await within(dialog).findByText('Which row holds the headings?')).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/^Sheet/)).toHaveValue('Holdings');
    expect(within(dialog).getByRole('button', { name: 'Load file' })).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Use row 2 as the headings' }));
    expect(await within(dialog).findByLabelText('File heading for Account')).toHaveValue('');
    const again = calls(fetchMock, 'POST', '/api/parallel-runs/inspect')[1];
    expect(JSON.parse(again[1].body.get('options'))).toEqual({ sheet: 'Holdings', header_row: 2 });
  });

  it('gives a checker no way to add or remove files', async () => {
    mockFetch({ 'GET /api/parallel-runs/5': comparedRun, 'GET /api/parallel-runs/meta': meta });
    showRun('files', checker);
    expect(await screen.findByText('opening.csv')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add file/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Run again|Run comparison/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument();
  });
});

describe('Run comparison', () => {
  it('says the results are out of date and runs the comparison again', async () => {
    let finish;
    const fetchMock = mockFetch({
      'GET /api/parallel-runs/5': { ...comparedRun, stale: true }, 'GET /api/parallel-runs/meta': meta,
      'GET /api/parallel-runs/5/results': { rows: resultRows, total: 2, page: 1, pageSize: 50 },
      'POST /api/parallel-runs/5/run': () => new Promise((resolve) => { finish = () => resolve(comparedRun); }),
    });
    showRun('files');
    expect(await screen.findByText('The results are out of date')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Run again' });
    await userEvent.click(button);
    expect(await screen.findByText('Comparing')).toBeInTheDocument();
    expect(button).toBeDisabled();
    finish();
    // It lands on the results, and the warning is gone.
    expect(await screen.findByText('Figures compared')).toBeInTheDocument();
    expect(screen.queryByText('The results are out of date')).not.toBeInTheDocument();
    expect(calls(fetchMock, 'POST', '/api/parallel-runs/5/run')).toHaveLength(1);
  });

  it('shows the server\'s reason when the comparison cannot run', async () => {
    mockFetch({ 'GET /api/parallel-runs/5': baseRun, 'GET /api/parallel-runs/meta': meta, 'POST /api/parallel-runs/5/run': [422, { error: { code: 'rule', message: 'Load the book first: opening positions or transactions.' } }] });
    showRun('files');
    await userEvent.click(await screen.findByRole('button', { name: 'Run comparison' }));
    expect(await screen.findByText('Load the book first: opening positions or transactions.')).toBeInTheDocument();
  });
});

describe('Settings', () => {
  it('saves tolerances and the type chosen for a wording the comparison could not place', async () => {
    const fetchMock = mockFetch({ 'GET /api/parallel-runs/5': { ...comparedRun, settings: { default_account: 'AC-001' } }, 'GET /api/parallel-runs/meta': meta, 'PUT /api/parallel-runs/5': { ...comparedRun, stale: true } });
    showRun('settings');
    const wording = (await screen.findByText('Div recd')).closest('tr');
    expect(within(wording).getByText('Needs a type')).toBeInTheDocument();
    await userEvent.selectOptions(within(wording).getByLabelText('Transaction type for Div recd'), 'Dividend');
    expect(screen.getByLabelText('Absolute tolerance for Cost')).toHaveAttribute('placeholder', '1');
    await userEvent.type(screen.getByLabelText('Absolute tolerance for Cost'), '5');
    await userEvent.selectOptions(screen.getByLabelText(/^Lot-matching method/), 'Highest cost first');
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(calls(fetchMock, 'PUT', '/api/parallel-runs/5')).toHaveLength(1));
    expect(JSON.parse(calls(fetchMock, 'PUT', '/api/parallel-runs/5')[0][1].body)).toEqual({
      lot_method: 'highest_cost', opening_date: '2025-04-01', tolerances: { cost: { abs: '5' } }, settings: { default_account: 'AC-001', type_map: { 'div recd': 'DIVIDEND' } },
    });
  });

  it('is read only for compliance', async () => {
    mockFetch({ 'GET /api/parallel-runs/5': comparedRun, 'GET /api/parallel-runs/meta': meta });
    showRun('settings', compliance);
    expect(await screen.findByLabelText('Absolute tolerance for Cost')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save settings' })).not.toBeInTheDocument();
  });
});

describe('Results', () => {
  const routes = () => ({
    'GET /api/parallel-runs/5': comparedRun, 'GET /api/parallel-runs/meta': meta,
    'GET /api/parallel-runs/5/results': { rows: resultRows, total: 2, page: 1, pageSize: 50 },
    'GET /api/parallel-runs/5/results/301': drill,
  });
  const lastQuery = (fetchMock) => new URL(calls(fetchMock, 'GET', '/api/parallel-runs/5/results').pop()[0], 'http://test').searchParams;

  it('shows the summary, the breakdowns, the rows that were rejected and the differences', async () => {
    const fetchMock = mockFetch(routes());
    showRun('results');
    expect(await screen.findByText('Figures compared')).toBeInTheDocument();
    expect(screen.getByText('92.50%')).toBeInTheDocument();
    expect(screen.getByText('37 of 40 within tolerance')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Cost\s*8 \/ 10/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Lot-matching method differs\s*2/ })).toBeInTheDocument();
    expect(screen.getByText('1 row rejected')).toBeInTheDocument();
    expect(screen.getByText(/The transaction type "Div recd" is not recognised/)).toBeInTheDocument();

    const table = await screen.findByRole('table', { name: 'Compared figures' });
    const first = (await within(table).findByText('AC-001')).closest('tr');
    expect(within(first).getByText('1,52,340.00')).toBeInTheDocument();
    expect(within(first).getByText('1,51,990.00')).toBeInTheDocument();
    expect(within(first).getByText('-350.00')).toBeInTheDocument();
    expect(within(first).getByText('-350.00').closest('td')).toHaveClass('is-right');
    expect(within(first).getByText('Differs')).toBeInTheDocument();
    expect(within(first).getByText('Lot-matching method differs')).toBeInTheDocument();
    // The table starts on the differences.
    expect(lastQuery(fetchMock).get('status')).toBe('breaks');
  });

  it('filters by cause from the breakdown and by search, and exports', async () => {
    const fetchMock = mockFetch({ ...routes(), 'GET /api/parallel-runs/5/export': { ok: true } });
    URL.createObjectURL = vi.fn(() => 'blob:parallel-run');
    URL.revokeObjectURL = vi.fn();
    showRun('results');
    await userEvent.click(await screen.findByRole('button', { name: /Lot-matching method differs\s*2/ }));
    await waitFor(() => expect(lastQuery(fetchMock).get('cause')).toBe('lot_method_differs'));
    expect(screen.getByRole('button', { name: /Lot-matching method differs\s*2/ })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.type(screen.getByLabelText('Search account or security'), 'North');
    await waitFor(() => expect(lastQuery(fetchMock).get('q')).toBe('North'));
    expect(lastQuery(fetchMock).get('page')).toBe('1');
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(lastQuery(fetchMock).get('cause')).toBeNull());
    expect(lastQuery(fetchMock).get('status')).toBe('breaks');

    await userEvent.click(screen.getByRole('button', { name: 'Export XLSX' }));
    await waitFor(() => expect(calls(fetchMock, 'GET', '/api/parallel-runs/5/export')).toHaveLength(1));
    expect(calls(fetchMock, 'GET', '/api/parallel-runs/5/export')[0][0]).toContain('format=xlsx');
  });

  it('opens both sides of a figure', async () => {
    mockFetch(routes());
    showRun('results');
    const table = await screen.findByRole('table', { name: 'Compared figures' });
    await userEvent.click(await within(table).findByText('AC-001'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Why: Lot-matching method differs')).toBeInTheDocument();
    expect(within(dialog).getByText('The cost agrees when sales are matched to the highest-cost lots first.')).toBeInTheDocument();
    const theirs = await within(dialog).findByRole('region', { name: 'In the other system\'s file' });
    expect(within(theirs).getByText('Reported holdings')).toBeInTheDocument();
    expect(within(theirs).getByText('14')).toBeInTheDocument();
    expect(within(theirs).getByText('1,52,340.00')).toBeInTheDocument(); // as written in the file
    const ours = within(dialog).getByRole('region', { name: 'In WealthCortex' });
    expect(within(ours).getByRole('heading', { name: 'Open lots' })).toBeInTheDocument();
    expect(within(ours).getByText('5 Nov 2024')).toBeInTheDocument();
    expect(within(ours).getByText('Part sale')).toBeInTheDocument();
    expect(within(ours).getByRole('heading', { name: 'Latest prices' })).toBeInTheDocument();
  });

  it('says what to do before anything has been compared', async () => {
    mockFetch({ 'GET /api/parallel-runs/5': baseRun, 'GET /api/parallel-runs/meta': meta });
    showRun('results');
    expect(await screen.findByText('No comparison yet')).toBeInTheDocument();
  });
});

describe('Sign-off', () => {
  const signed = { id: 1, data_version: 4, signed_by: 2, signed_by_name: 'Test checker', signed_at: '2025-07-02T11:00:00Z', comment: 'Reviewed all three differences; lot method explains them.', summary, superseded: false };

  it('needs a comment, then records the sign-off', async () => {
    const fetchMock = mockFetch({ 'GET /api/parallel-runs/5': comparedRun, 'GET /api/parallel-runs/meta': meta, 'POST /api/parallel-runs/5/sign-off': [201, { ...comparedRun, status: 'signed_off', signoffs: [signed] }] });
    showRun('sign-off', checker);
    expect(await screen.findByText('Not signed off yet')).toBeInTheDocument();
    expect(screen.getByText(/The person who ran the comparison cannot sign it off, unless the firm allows/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sign off' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/92.50% matched, 3 of 40 figures differ/)).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText(/^Comment/), 'ok');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign off' }));
    expect(within(dialog).getByText(/at least 10 characters/)).toBeInTheDocument();
    expect(calls(fetchMock, 'POST', '/api/parallel-runs/5/sign-off')).toHaveLength(0);

    await userEvent.type(within(dialog).getByLabelText(/^Comment/), ' Reviewed all three differences; lot method explains them.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign off' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(JSON.parse(calls(fetchMock, 'POST', '/api/parallel-runs/5/sign-off')[0][1].body)).toEqual({ comment: 'ok Reviewed all three differences; lot method explains them.' });
    const row = (await screen.findByText('Test checker')).closest('tr');
    expect(within(row).getByText('92.50%')).toBeInTheDocument();
    expect(within(row).getByText('Current')).toBeInTheDocument();
  });

  it('shows the server\'s refusal as it is', async () => {
    mockFetch({ 'GET /api/parallel-runs/5': comparedRun, 'GET /api/parallel-runs/meta': meta, 'POST /api/parallel-runs/5/sign-off': [422, { error: { code: 'rule', message: 'The comparison must be signed off by someone other than the person who ran it.' } }] });
    showRun('sign-off', checker);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign off' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/^Comment/), 'Reviewed every difference.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign off' }));
    expect(await within(dialog).findByText('The comparison must be signed off by someone other than the person who ran it.')).toBeInTheDocument();
  });

  it('holds the button back while the comparison is out of date, or was run by the same person', async () => {
    mockFetch({ 'GET /api/parallel-runs/5': { ...comparedRun, stale: true, signoffs: [{ ...signed, superseded: true }] }, 'GET /api/parallel-runs/meta': meta });
    const first = showRun('sign-off', checker);
    const stale = await screen.findByRole('button', { name: 'Sign off' });
    expect(stale).toHaveAttribute('aria-disabled', 'true');
    expect(stale).toHaveAccessibleDescription(/run again before it can be signed off/);
    expect(screen.getByText('Superseded')).toBeInTheDocument();
    await userEvent.click(stale);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    first.unmount();

    mockFetch({ 'GET /api/parallel-runs/5': { ...comparedRun, compared_by: 1 }, 'GET /api/parallel-runs/meta': meta });
    showRun('sign-off', { id: 1, login: 'adm', name: 'Test admin', roles: ['admin'] });
    expect(await screen.findByRole('button', { name: 'Sign off' })).toHaveAccessibleDescription('You ran this comparison, so someone else has to sign it off.');
  });

  it('offers no Sign off button to operations', async () => {
    mockFetch({ 'GET /api/parallel-runs/5': comparedRun, 'GET /api/parallel-runs/meta': meta });
    showRun('sign-off', ops);
    expect(await screen.findByText('Only checkers and administrators can sign off.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign off' })).not.toBeInTheDocument();
  });
});
