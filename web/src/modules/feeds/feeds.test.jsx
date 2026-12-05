import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes, useLocation, useParams } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { FeedHistory } from './FeedHistory.jsx';
import { FeedRun } from './FeedRun.jsx';
import { Feeds } from './Feeds.jsx';
import { FeedSetup } from './FeedSetup.jsx';
import { ProfileForm } from './ProfileForm.jsx';
import { afterCommit, commitConsequence, runStatus } from './util.js';

const nse = {
  code: 'nse_cm_bhavcopy', name: 'NSE equity bhavcopy', group: 'Prices', kind: 'price', template: 'prices', accept: '.csv,.zip', strict: false, options: [],
  description: 'Closing prices of everything traded on the NSE cash market for a day.', file_hint: 'BhavCopy_NSE_CM_0_0_0_YYYYMMDD_F_0000.csv.zip',
  layouts: [{ id: 'udiff', label: 'UDiFF common bhavcopy', version: 'UDiFF, in use since 8 July 2024', verified: 'Checked against the file NSE published for 4 December 2026.' }],
};
const cams = {
  code: 'cams_transactions', name: 'CAMS investor transactions (WBR2)', group: 'Registrar transactions', kind: 'transaction', template: 'transactions', accept: '.csv,.zip', strict: true,
  options: [{ key: 'date_order', label: 'Dates written as', choices: [{ value: 'DMY', label: 'Day first (04/12/2026)' }, { value: 'MDY', label: 'Month first (12/04/2026)' }] }],
  description: 'Purchases, redemptions, switches and dividends.', file_hint: 'the WBR2 report as CSV',
  layouts: [{ id: 'cams_wbr2', label: 'CAMS transaction-wise report (WBR2)', version: 'Column names as used in 2024 to 2026', verified: 'Not checked against a registrar file or specification.' }],
};
const holdingsTemplate = {
  code: 'custodian_holdings', name: 'Custodian holdings statement', target: 'statement', postable: false,
  columns: [{ key: 'account', label: 'Account code or custody client ID', required: true }, { key: 'security', label: 'Security ISIN or code', required: true }, { key: 'quantity', label: 'Quantity', required: true }, { key: 'as_of', label: 'As-of date', required: true }],
};
const connectors = { connectors: [nse, cams], templates: [holdingsTemplate], max_bytes: 25 * 1024 * 1024 };
const profile = { id: 3, name: 'Sample Custody holdings', source_name: 'Sample Custody Services', template_code: 'custodian_holdings', active: true, settings: { skip_lines: 4, delimiter: ';', date_order: 'MDY' }, mapping: { 'Client Id': 'account', 'ISIN Code': 'security', 'Free Qty': 'quantity', 'Stmt Dt': 'as_of' }, constants: {}, translations: {} };

const run = (over = {}) => ({
  id: 12, feed_code: 'nse_cm_bhavcopy', feed_name: 'NSE equity bhavcopy', kind: 'price', strict: false, status: 'preview', origin: 'upload', layout: 'udiff', layout_version: 'UDiFF, in use since 8 July 2024',
  file_name: 'BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv', file_hash: 'ab'.repeat(32), file_size: 1729, date_from: '2026-12-04', date_to: '2026-12-04',
  total_rows: 8, matched_rows: 2, new_rows: 0, unmatched_rows: 6, ignored_rows: 0, skipped_rows: 0, error_rows: 0, template_code: 'prices', batch_id: null, batch_status: null,
  uploaded_at: '2026-12-04T13:30:00.000Z', uploaded_by_name: 'Test operator', has_file: true, stands: true,
  summary: {
    notes: [], columns: ['Security code', 'Date', 'Close', 'Source', 'Line'], layout_label: 'UDiFF common bhavcopy', validation: { valid_rows: 2, error_rows: 0, first_errors: [] },
    sample: [{ 'Security code': 'ALPHAIND', Date: '2026-12-04', Close: '251.4', Source: 'nse', Line: '6' }],
  },
  item_counts: [{ kind: 'instrument', status: 'unmatched', items: 5, lines: 6 }],
  ...over,
});
const unmatchedItems = {
  rows: [
    { id: 71, line_no: 3, kind: 'instrument', status: 'unmatched', key: 'isin:INE467B01029', label: 'TCS (EQ) TATA CONSULTANCY SERV LT', message: 'Not in the security master.', occurrences: 1, data: { draft: { code: 'TCS' } } },
    { id: 72, line_no: 9, kind: 'instrument', status: 'unmatched', key: 'isin:IN0020990025', label: '725GS2035 (GS) GOI LOAN 7.25% 2035', message: 'Not in the security master.', occurrences: 1, data: { cannot_add: 'Series GS is a debt instrument.' } },
  ],
  total: 2, page: 1, pageSize: 50,
};

function Landed() {
  const { id } = useParams();
  return <p>Run page {id}{useLocation().search}</p>;
}
const show = (route, element, user) => render(
  <Providers route={route} user={user}>
    <Routes>
      <Route path="/feeds" element={<Feeds />} />
      <Route path="/feeds/runs" element={element?.history ? <FeedHistory /> : <p>History page</p>} />
      <Route path="/feeds/runs/:id" element={element?.landed ? <Landed /> : <FeedRun />} />
      <Route path="/feeds/setup" element={<FeedSetup />} />
      <Route path="/feeds/profiles/new" element={<ProfileForm />} />
      <Route path="/feeds/profiles/:id" element={<ProfileForm />} />
      <Route path="/imports/batches/:id" element={<p>Batch page</p>} />
    </Routes>
  </Providers>,
);
const bodyOf = (mock, method, path) => {
  const call = mock.mock.calls.find(([url, init]) => String(url).split('?')[0] === path && (init?.method || 'GET') === method);
  return call ? call[1].body : undefined;
};
const jsonOf = (mock, method, path) => JSON.parse(bodyOf(mock, method, path));

afterEach(() => vi.unstubAllGlobals());

describe('Feeds', () => {
  it('lists the feeds by what they load, says how each layout was checked, and uploads without a mapping step', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/feeds/connectors': connectors,
      'GET /api/feed-profiles': { rows: [profile], total: 1 },
      'POST /api/feeds/runs': [201, { ...run(), already_loaded: false }],
    });
    show('/feeds', { landed: true });
    await user.click(await screen.findByRole('radio', { name: /NSE equity bhavcopy/ }));
    expect(screen.getByText('Checked against a published file')).toBeInTheDocument();
    expect(screen.getByText('Checked against the file NSE published for 4 December 2026.')).toBeInTheDocument();
    // The firm's own layout profiles are offered beside the published feeds.
    expect(screen.getByRole('radio', { name: /Sample Custody holdings/ })).toBeInTheDocument();

    const input = document.querySelector('input[type="file"]');
    await user.upload(input, new File(['TradDt,BizDt\n'], 'BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv', { type: 'text/csv' }));
    expect(await screen.findByText('Run page 12')).toBeInTheDocument();
    const sent = bodyOf(fetchMock, 'POST', '/api/feeds/runs');
    expect(sent.get('feed_code')).toBe('nse_cm_bhavcopy');
    expect(sent.get('file').name).toBe('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv');
  });

  it('is honest about a layout that could not be checked, and sends the option a registrar file needs', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({ 'GET /api/feeds/connectors': connectors, 'GET /api/feed-profiles': { rows: [], total: 0 }, 'POST /api/feeds/runs': [201, { ...run({ id: 13 }), already_loaded: false }] });
    show('/feeds', { landed: true });
    await user.click(await screen.findByRole('radio', { name: /CAMS investor transactions/ }));
    expect(screen.getByText('Not checked against a published file')).toBeInTheDocument();
    expect(screen.getByText(/Every folio, scheme and transaction type has to be linked or set aside/)).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Dates written as'), 'MDY');
    await user.upload(document.querySelector('input[type="file"]'), new File(['folio_no\n'], 'wbr2.csv', { type: 'text/csv' }));
    await screen.findByText('Run page 13');
    expect(JSON.parse(bodyOf(fetchMock, 'POST', '/api/feeds/runs').get('options'))).toEqual({ date_order: 'MDY' });
  });

  it('takes you to the earlier run when the same file was loaded before, and shows why a file was refused', async () => {
    const user = userEvent.setup();
    let refuse = true;
    mockFetch({
      'GET /api/feeds/connectors': connectors,
      'GET /api/feed-profiles': { rows: [], total: 0 },
      'POST /api/feeds/runs': () => (refuse
        ? [400, { error: { code: 'validation', message: 'This is a BSE cash market file, not the NSE equity bhavcopy. Choose the feed that matches the file.', details: [{ path: 'file', message: 'Src BSE, Sgmt CM' }] } }]
        : [200, { ...run({ id: 9 }), already_loaded: true }]),
    });
    show('/feeds', { landed: true });
    await user.click(await screen.findByRole('radio', { name: /NSE equity bhavcopy/ }));
    await user.upload(document.querySelector('input[type="file"]'), new File(['x'], 'bse.csv', { type: 'text/csv' }));
    expect(await screen.findByText(/This is a BSE cash market file/)).toBeInTheDocument();
    expect(screen.getByText('Src BSE, Sgmt CM')).toBeInTheDocument();
    refuse = false;
    await user.upload(document.querySelector('input[type="file"]'), new File(['y'], 'nse.csv', { type: 'text/csv' }));
    expect(await screen.findByText('Run page 9?already=1')).toBeInTheDocument();
  });

  it('does not let a viewer upload', async () => {
    mockFetch({ 'GET /api/feeds/connectors': connectors, 'GET /api/feed-profiles': { rows: [], total: 0 } });
    const user = userEvent.setup();
    show('/feeds', { landed: true }, { id: 9, login: 'v', name: 'Viewer', roles: ['viewer'] });
    await user.click(await screen.findByRole('radio', { name: /NSE equity bhavcopy/ }));
    expect(screen.getByText('Only operations and administrators can load files.')).toBeInTheDocument();
  });
});

describe('FeedRun', () => {
  it('shows the preview: counts, the rows that will be loaded and every instrument that did not match', async () => {
    mockFetch({ 'GET /api/feeds/runs/12': run(), 'GET /api/feeds/runs/12/items': unmatchedItems });
    show('/feeds/runs/12?already=1');
    expect(await screen.findByRole('heading', { name: 'NSE equity bhavcopy' })).toBeInTheDocument();
    expect(screen.getByText('Waiting to be loaded')).toBeInTheDocument();
    expect(screen.getByText(/This exact file was loaded before/)).toBeInTheDocument();
    expect(within(screen.getByText('Rows in the file').closest('.wc-metric, .wc-stat, dl > *') || document.body).getByText('8')).toBeInTheDocument();
    expect(screen.getByText('ALPHAIND')).toBeInTheDocument();
    expect(await screen.findByText('TCS (EQ) TATA CONSULTANCY SERV LT')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load 2 rows' })).toBeEnabled();
    expect(screen.getByText(/2 prices will be saved straight away/)).toBeInTheDocument();
  });

  it('links an unmatched instrument to a security and sets another aside', async () => {
    const user = userEvent.setup();
    let current = run();
    const fetchMock = mockFetch({
      'GET /api/feeds/runs/12': () => current,
      'GET /api/feeds/runs/12/items': unmatchedItems,
      'GET /api/securities': [{ id: 44, label: 'Tata Consultancy Services' }],
      'POST /api/feeds/runs/12/resolve': () => (current = run({ matched_rows: 3, unmatched_rows: 5 })),
    });
    show('/feeds/runs/12');
    const row = (await screen.findByText('TCS (EQ) TATA CONSULTANCY SERV LT')).closest('tr');
    await user.click(within(row).getByRole('button', { name: 'Link' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Save link' })).toBeDisabled();
    await user.type(within(dialog).getByRole('combobox'), 'tata');
    await user.click(await screen.findByRole('option', { name: /Tata Consultancy Services/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Save link' }));
    await waitFor(() => expect(jsonOf(fetchMock, 'POST', '/api/feeds/runs/12/resolve')).toEqual({ resolutions: [{ item_id: 71, action: 'map', security_id: 44 }] }));
    expect(await screen.findByRole('button', { name: 'Load 3 rows' })).toBeInTheDocument();
  });

  it('loads the file after a confirmation that says what will happen, then shows the batch', async () => {
    const user = userEvent.setup();
    let current = run();
    const fetchMock = mockFetch({
      'GET /api/feeds/runs/12': () => current,
      'GET /api/feeds/runs/12/items': unmatchedItems,
      'POST /api/feeds/runs/12/commit': () => (current = run({ status: 'committed', batch_id: 31, batch_status: 'posted', batch_posted_rows: 2, has_file: false })),
    });
    show('/feeds/runs/12');
    await user.click(await screen.findByRole('button', { name: 'Load 2 rows' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/2 prices will be saved straight away/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Load file' }));
    expect(await screen.findByText('Loaded as import batch 31')).toBeInTheDocument();
    expect(screen.getByText('2 rows posted.')).toBeInTheDocument();
    expect(jsonOf(fetchMock, 'POST', '/api/feeds/runs/12/commit')).toEqual({ accept_errors: false, include_new: 'none', update_existing: false });
    expect(screen.queryByRole('button', { name: /^Load/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the batch' })).toHaveAttribute('href', '/imports/batches/31');
  });

  it('holds a registrar file until every row is matched, and unreadable lines until they are accepted', async () => {
    const user = userEvent.setup();
    const strict = run({ id: 14, feed_name: 'CAMS investor transactions (WBR2)', kind: 'transaction', strict: true, template_code: 'transactions', matched_rows: 5, unmatched_rows: 1, error_rows: 0, item_counts: [{ kind: 'account', status: 'unmatched', items: 1, lines: 1 }] });
    mockFetch({ 'GET /api/feeds/runs/14': strict, 'GET /api/feeds/runs/14/items': { rows: [], total: 0 }, 'GET /api/txn-types': [] });
    const first = show('/feeds/runs/14');
    expect(await screen.findByText(/1 row still has to be linked or set aside/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load 5 rows' })).toBeDisabled();
    first.unmount();

    const fetchMock = mockFetch({
      'GET /api/feeds/runs/12': run({ error_rows: 2, item_counts: [{ kind: 'row', status: 'error', items: 2, lines: 2 }] }),
      'GET /api/feeds/runs/12/items': { rows: [{ id: 5, line_no: 6, kind: 'row', status: 'error', key: '', field: 'ClsPric', message: 'expected a closing price, found "two fifty"', occurrences: 1, data: {} }], total: 1 },
      'POST /api/feeds/runs/12/commit': run({ status: 'committed', batch_id: 40, batch_status: 'posted', batch_posted_rows: 2 }),
    });
    show('/feeds/runs/12');
    expect(await screen.findByText('expected a closing price, found "two fifty"')).toBeInTheDocument();
    expect(screen.getByText('ClsPric')).toBeInTheDocument();
    const load = screen.getByRole('button', { name: 'Load 2 rows' });
    expect(load).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'Load the rest without the 2 lines that could not be read' }));
    await user.click(load);
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Load file' }));
    await waitFor(() => expect(jsonOf(fetchMock, 'POST', '/api/feeds/runs/12/commit').accept_errors).toBe(true));
  });

  it('gives a viewer the record without the actions', async () => {
    mockFetch({ 'GET /api/feeds/runs/12': run(), 'GET /api/feeds/runs/12/items': unmatchedItems });
    show('/feeds/runs/12', undefined, { id: 9, login: 'v', name: 'Viewer', roles: ['viewer'] });
    expect(await screen.findByText('TCS (EQ) TATA CONSULTANCY SERV LT')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Load/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Link' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'What was not loaded' })).toBeInTheDocument();
  });
});

describe('FeedHistory and FeedSetup', () => {
  it('lists runs with who read each file and what came of it', async () => {
    mockFetch({
      'GET /api/feeds/connectors': connectors,
      'GET /api/feeds/runs': { rows: [run({ status: 'committed', batch_id: 31, batch_status: 'pending_approval' }), run({ id: 11, origin: 'download', uploaded_by_name: null, file_name: 'NAVAll.txt', feed_name: 'AMFI daily NAV' })], total: 2, page: 1, pageSize: 50 },
    });
    show('/feeds/runs', { history: true });
    expect(await screen.findByText('Awaiting approval')).toBeInTheDocument();
    expect(screen.getByText('by Test operator')).toBeInTheDocument();
    expect(screen.getByText('by the scheduled download')).toBeInTheDocument();
    expect(screen.getByText('AMFI daily NAV · downloaded')).toBeInTheDocument();
  });

  it('shows downloading as switched off by default, and the saved links with a way to remove one', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/feed-profiles': { rows: [profile], total: 1 },
      'GET /api/feeds/aliases': { rows: [{ id: 6, kind: 'instrument', scheme: 'isin', value: 'INE467B01029', action: 'map', security_code: 'TATACS', security_name: 'Tata Consultancy Services', note: 'TCS (EQ)', updated_at: '2026-12-04T13:31:00.000Z', updated_by_name: 'Test operator' }], total: 1 },
      'GET /api/feeds/download': { auto_download: false, download_after: '19:30', sources: [{ id: 1, feed_code: 'amfi_nav', feed_name: 'AMFI daily NAV', url_template: 'https://portal.amfiindia.com/spages/NAVAll.txt', enabled: false, auto_commit: false, last_attempt_at: null }] },
      'DELETE /api/feeds/aliases/6': [204, null],
    });
    show('/feeds/setup');
    expect(await screen.findByText('Sample Custody holdings')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Downloads' }));
    expect(await screen.findByText('Downloading is switched off')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Download now' })).not.toBeInTheDocument();
    expect(screen.getByText('Never')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Saved links' }));
    expect(await screen.findByText('TATACS · Tata Consultancy Services')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove the link for INE467B01029' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove link' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/api/feeds/aliases/6') && init.method === 'DELETE')).toBe(true));
  });
});

describe('ProfileForm', () => {
  it('builds a profile from headings and fixed values, and will not save until every required field has a source', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({ 'GET /api/feeds/connectors': connectors, 'POST /api/feed-profiles': [201, { id: 8 }], 'GET /api/feed-profiles': { rows: [], total: 0 }, 'GET /api/feeds/aliases': { rows: [], total: 0 } });
    show('/feeds/profiles/new');
    await user.type(await screen.findByLabelText(/^Name/), 'Sample Custody holdings');
    await user.selectOptions(screen.getByLabelText(/^Loads into/), 'custodian_holdings');
    const save = screen.getByRole('button', { name: 'Save profile' });
    expect(save).toBeDisabled();
    expect(screen.getByText(/Still needed: Account code or custody client ID, Security ISIN or code, Quantity, As-of date/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Heading in the file for Account code or custody client ID'), 'Client Id');
    await user.type(screen.getByLabelText('Heading in the file for Security ISIN or code'), 'ISIN Code');
    await user.type(screen.getByLabelText('Heading in the file for Quantity'), 'Free Qty');
    await user.type(screen.getByLabelText('Fixed value for As-of date'), '2026-03-31');
    await user.type(screen.getByLabelText(/^Lines before the heading row/), '4');
    await user.selectOptions(screen.getByLabelText(/^Dates are written/), 'MDY');
    expect(save).toBeEnabled();
    await user.click(save);
    await waitFor(() => expect(bodyOf(fetchMock, 'POST', '/api/feed-profiles')).toBeTruthy());
    expect(jsonOf(fetchMock, 'POST', '/api/feed-profiles')).toEqual({
      name: 'Sample Custody holdings', source_name: null, template_code: 'custodian_holdings', settings: { date_order: 'MDY', skip_lines: 4 },
      mapping: { 'Client Id': 'account', 'ISIN Code': 'security', 'Free Qty': 'quantity' }, constants: { as_of: '2026-03-31' }, translations: {}, active: true, notes: null,
    });
  });

  it('opens an existing profile with its headings filled in', async () => {
    mockFetch({ 'GET /api/feeds/connectors': connectors, 'GET /api/feed-profiles/3': profile });
    show('/feeds/profiles/3');
    expect(await screen.findByDisplayValue('Sample Custody holdings')).toBeInTheDocument();
    expect(screen.getByLabelText('Heading in the file for Quantity')).toHaveValue('Free Qty');
    expect(screen.getByLabelText(/^Lines before the heading row/)).toHaveValue('4');
    expect(screen.getByRole('button', { name: 'Delete profile' })).toBeInTheDocument();
  });
});

describe('words', () => {
  it('describes where a run stands and what loading it does', () => {
    expect(runStatus({ status: 'preview' })).toEqual({ status: 'pending', label: 'Waiting to be loaded' });
    expect(runStatus({ status: 'committed', batch_status: 'pending_approval' })).toEqual({ status: 'pending_approval', label: 'Awaiting approval' });
    expect(runStatus({ status: 'committed', batch_status: null })).toEqual({ status: 'committed', label: 'Loaded' });
    expect(commitConsequence({ kind: 'transaction' }, 5)).toMatch(/^5 transactions will wait for a checker/);
    expect(commitConsequence({ kind: 'corporate_action' }, 1)).toMatch(/^1 corporate action will be created as drafts/);
    expect(afterCommit({ batch_status: 'validated', template_target: 'statement', batch_valid_rows: 2 }).text).toMatch(/ready to compare with the books/);
    expect(afterCommit({ batch_status: 'validated', template_target: 'master', batch_error_rows: 2 }).text).toMatch(/2 rows of the batch need completing/);
  });
});
