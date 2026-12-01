import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { Complaints } from './Complaints.jsx';
import { Disclosure } from './Disclosure.jsx';
import { Filing } from './Filing.jsx';
import { Filings } from './Filings.jsx';
import { lastFinancialYear, lastHalfYear, lastQuarter } from './periods.js';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const money = (key, label) => ({ key, label, type: 'money' });
const snapshot = {
  kind: 'portfolio_manager', period_from: '2024-10-01', period_to: '2025-03-31', accounts: 3, generated_at: '2025-04-05T09:00:00Z',
  sections: [
    {
      key: 'client-assets', title: 'Clients and assets',
      tables: [
        {
          title: 'Clients and assets by client category, 2025-03-31',
          columns: [{ key: 'category', label: 'Client category', type: 'text' }, { key: 'clients', label: 'Clients', type: 'integer' }, money('assets', 'Assets'), { key: 'pct', label: '% of assets', type: 'percent' }],
          rows: [{ category: 'Resident individual', clients: 1, assets: '1240935.00', pct: '60.80' }, { category: 'Non-resident', clients: 1, assets: '300000.00', pct: '14.70' }],
          totals: { clients: 2, assets: '1540935.00', pct: '100.00' },
        },
      ],
      notes: ['Opening assets + inflows - outflows + market movement = closing assets.'],
    },
    {
      key: 'turnover', title: 'Portfolio turnover',
      tables: [{ title: 'Turnover by strategy', columns: [{ key: 'strategy', label: 'Strategy', type: 'text' }, { key: 'turnover_pct', label: 'Turnover', type: 'percent' }], rows: [{ strategy: 'Core Equity', turnover_pct: '4.08' }], totals: null }],
      notes: ['Turnover = the lesser of purchases and sales in the period / average assets.'],
    },
  ],
};
const filing = (status, extra = {}) => ({
  id: 6, kind: 'portfolio_manager', kind_label: 'Portfolio manager periodic report', period_from: '2024-10-01', period_to: '2025-03-31', strategy_id: null, strategy_name: null, status,
  prepared_by: 3, prepared_by_name: 'Preparer User', reviewed_by: null, reviewed_by_name: null, reviewed_at: null, filed_on: null, filed_by_name: null, notes: 'Half-year pack', created_at: '2025-04-05T09:00:00Z',
  snapshot, ...extra,
});
const list = { rows: [filing('draft'), { ...filing('filed'), id: 5, period_from: '2024-04-01', period_to: '2024-09-30', filed_on: '2024-10-20' }].map(({ snapshot: _s, ...f }) => f), kinds: [{ value: 'portfolio_manager', label: 'Portfolio manager periodic report' }, { value: 'alternative_fund', label: 'Alternative fund periodic report' }] };
const compliance = { id: 7, login: 'comp', name: 'Compliance User', roles: ['compliance'] };
const showFiling = (user = compliance) => render(
  <Providers route="/regulatory/filings/6" user={user}>
    <Routes><Route path="/regulatory/filings/:id" element={<Filing />} /><Route path="/regulatory/filings" element={<Filings />} /></Routes>
  </Providers>,
);
// Rebuild and delete sit in the "More actions" menu, the two exports in the "Export" menu.
const openMenu = (name) => userEvent.click(screen.getByRole('button', { name }));
const closeMenu = () => userEvent.keyboard('{Escape}');
const posts = (fetchMock) => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => [String(url).split('/api')[1], JSON.parse(init.body ?? 'null')]);

describe('period presets', () => {
  it('give the last complete quarter, half-year and financial year', () => {
    expect(lastQuarter('2025-04-05')).toEqual({ from: '2025-01-01', to: '2025-03-31' });
    expect(lastQuarter('2025-02-10')).toEqual({ from: '2024-10-01', to: '2024-12-31' });
    expect(lastQuarter('2025-12-31')).toEqual({ from: '2025-07-01', to: '2025-09-30' });
    expect(lastHalfYear('2025-04-05')).toEqual({ from: '2024-10-01', to: '2025-03-31' });
    expect(lastHalfYear('2025-11-15')).toEqual({ from: '2025-04-01', to: '2025-09-30' });
    expect(lastHalfYear('2025-02-01')).toEqual({ from: '2024-04-01', to: '2024-09-30' });
    expect(lastFinancialYear('2025-04-05')).toEqual({ from: '2024-04-01', to: '2025-03-31' });
    expect(lastFinancialYear('2025-03-31')).toEqual({ from: '2023-04-01', to: '2024-03-31' });
  });
});

describe('filings list', () => {
  it('lists filings and prepares one from a period preset', async () => {
    vi.useFakeTimers({ now: new Date('2025-04-05T10:00:00'), toFake: ['Date'] });
    const fetchMock = mockFetch({ 'GET /api/regulatory/filings': list, 'POST /api/regulatory/filings': [201, filing('draft', { id: 9 })], 'GET /api/regulatory/filings/9': filing('draft', { id: 9 }) });
    render(
      <Providers route="/regulatory/filings" user={compliance}>
        <Routes><Route path="/regulatory/filings" element={<Filings />} /><Route path="/regulatory/filings/:id" element={<Filing />} /></Routes>
      </Providers>,
    );
    const row = (await screen.findByText('Filing 6')).closest('tr');
    expect(within(row).getByText('Draft, awaiting review')).toBeInTheDocument();
    expect(within(row).getByText('1 Oct 2024 to 31 Mar 2025')).toBeInTheDocument();
    expect(within(screen.getByText('Filing 5').closest('tr')).getByText('Filed')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Prepare filing' }));
    const dialog = screen.getByRole('dialog', { name: 'Prepare filing' });
    expect(within(dialog).getByLabelText(/^From/)).toHaveValue('2025-01-01');
    expect(within(dialog).getByLabelText(/^To/)).toHaveValue('2025-03-31');
    await userEvent.selectOptions(within(dialog).getByLabelText('Period'), 'half_year');
    expect(within(dialog).getByLabelText(/^From/)).toHaveValue('2024-10-01');
    await userEvent.selectOptions(within(dialog).getByLabelText('Period'), 'financial_year');
    expect(within(dialog).getByLabelText(/^From/)).toHaveValue('2024-04-01');
    expect(within(dialog).getByLabelText(/^To/)).toHaveValue('2025-03-31');
    fireEvent.change(within(dialog).getByLabelText(/^To/), { target: { value: '2024-03-01' } });
    expect(within(dialog).getByLabelText('Period')).toHaveValue('custom');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Prepare filing' }));
    expect(within(dialog).getByText('The period cannot end before it starts.')).toBeInTheDocument();
    await userEvent.selectOptions(within(dialog).getByLabelText('Period'), 'half_year');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Prepare filing' }));
    expect(await screen.findByRole('heading', { name: 'Filing 9' })).toBeInTheDocument();
    expect(posts(fetchMock)).toEqual([['/regulatory/filings', { kind: 'portfolio_manager', period_from: '2024-10-01', period_to: '2025-03-31' }]]);
  });

  it('hides preparing from roles that cannot', async () => {
    mockFetch({ 'GET /api/regulatory/filings': list });
    render(<Providers route="/regulatory/filings" user={{ id: 2, login: 'chk', name: 'Checker', roles: ['checker'] }}><Filings /></Providers>);
    expect(await screen.findByText('Filing 6')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Prepare filing' })).not.toBeInTheDocument();
  });
});

describe('filing page', () => {
  it('shows one tab per section with ledger tables and footnotes', async () => {
    mockFetch({ 'GET /api/regulatory/filings/6': filing('draft'), 'GET /api/regulatory/filings': list });
    showFiling();
    expect(await screen.findByRole('heading', { name: 'Filing 6' })).toBeInTheDocument();
    expect(screen.getByText('Draft, awaiting review')).toBeInTheDocument();
    expect(screen.getByText(/not an official format/)).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['1. Clients and assets', '2. Portfolio turnover']);
    const table = screen.getByRole('table', { name: 'Clients and assets by client category, 2025-03-31' });
    expect(within(table).getByText('Resident individual').closest('tr')).toHaveTextContent('12,40,935.00');
    expect(within(table).getByText('60.80%')).toBeInTheDocument();
    expect(within(table).getByText('Total').closest('tr')).toHaveTextContent('15,40,935.00');
    expect(screen.getByText('Opening assets + inflows - outflows + market movement = closing assets.')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: '2. Portfolio turnover' }));
    expect(screen.getByRole('table', { name: 'Turnover by strategy' })).toHaveTextContent('4.08%');
    expect(screen.getByText(/lesser of purchases and sales/)).toBeInTheDocument();
    expect(screen.queryByText('Resident individual')).not.toBeInTheDocument();
  });

  it('offers review to compliance but never to the preparer, and filing only once reviewed', async () => {
    const fetchMock = mockFetch({
      'GET /api/regulatory/filings/6': filing('draft'), 'GET /api/regulatory/filings': list,
      'POST /api/regulatory/filings/6/review': filing('reviewed', { reviewed_by: 7, reviewed_by_name: 'Compliance User', reviewed_at: '2025-04-06T09:00:00Z' }),
      'POST /api/regulatory/filings/6/file': filing('filed', { reviewed_by_name: 'Compliance User', reviewed_at: '2025-04-06T09:00:00Z', filed_on: '2025-04-20', filed_by_name: 'Compliance User' }),
    });
    showFiling();
    expect(await screen.findByRole('button', { name: 'Mark reviewed' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark filed' })).not.toBeInTheDocument();
    await openMenu('More actions');
    expect(screen.getByRole('menuitem', { name: 'Rebuild figures' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Delete draft' })).toBeInTheDocument();
    await closeMenu();

    await userEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }));
    let dialog = screen.getByRole('dialog', { name: 'Mark this filing reviewed?' });
    expect(dialog).toHaveTextContent('You confirm that you have checked the figures for 1 Oct 2024 to 31 Mar 2025.');
    expect(dialog).toHaveTextContent('If the figures are rebuilt later it goes back to draft');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Mark reviewed' }));
    expect(await screen.findByText('Filing marked reviewed')).toBeInTheDocument();
    expect(screen.getByText('Reviewed, not filed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark reviewed' })).not.toBeInTheDocument();
    await openMenu('More actions');
    expect(screen.getByRole('menuitem', { name: 'Rebuild figures' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Delete draft' })).not.toBeInTheDocument();
    await closeMenu();

    await userEvent.click(screen.getByRole('button', { name: 'Mark filed' }));
    dialog = screen.getByRole('dialog', { name: 'Mark this filing filed?' });
    expect(dialog).toHaveTextContent('From then on the figures and notes are frozen: they cannot be rebuilt, edited or deleted');
    fireEvent.change(within(dialog).getByLabelText(/^Filed on/), { target: { value: '2025-04-20' } });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Mark filed' }));
    expect(await screen.findByText('Filing marked filed')).toBeInTheDocument();
    expect(screen.getByText('Filed on 20 Apr 2025. The figures are a record of what was filed and can no longer change.')).toBeInTheDocument();
    for (const name of ['Mark filed', 'Mark reviewed', 'More actions']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    await openMenu('Export');
    for (const name of ['Rebuild figures', 'Delete draft']) expect(screen.queryByRole('menuitem', { name })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Export PDF' })).toBeInTheDocument();
    expect(posts(fetchMock)).toEqual([['/regulatory/filings/6/review', null], ['/regulatory/filings/6/file', { filed_on: '2025-04-20' }]]);
  });

  it('tells the preparer that someone else has to review, and shows operations no review button', async () => {
    mockFetch({ 'GET /api/regulatory/filings/6': filing('draft'), 'GET /api/regulatory/filings': list });
    const view = showFiling({ id: 3, login: 'prep', name: 'Preparer User', roles: ['compliance'] });
    expect(await screen.findByText('You prepared this filing, so someone else with the compliance role has to review it.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark reviewed' })).not.toBeInTheDocument();
    await openMenu('More actions');
    expect(screen.getByRole('menuitem', { name: 'Rebuild figures' })).toBeInTheDocument();
    view.unmount();
    showFiling({ id: 8, login: 'ops', name: 'Ops', roles: ['operations'] });
    await userEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menuitem', { name: 'Rebuild figures' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark reviewed' })).not.toBeInTheDocument();
  });

  it('exports and compares with another filing', async () => {
    const fetchMock = mockFetch({
      'GET /api/regulatory/filings/6': filing('reviewed'), 'GET /api/regulatory/filings': list, 'GET /api/regulatory/filings/6/export': { ok: true },
      'GET /api/regulatory/filings/6/compare/5': {
        a: { id: 6, period_from: '2024-10-01', period_to: '2025-03-31' }, b: { id: 5, period_from: '2024-04-01', period_to: '2024-09-30' }, changed: 1,
        sections: [{
          key: 'client-assets', title: 'Clients and assets', changed: 1,
          tables: [{
            title: 'Assets reconciliation', changed: 1, columns: [money('closing', 'Closing assets'), money('opening', 'Opening assets')],
            rows: [
              { label: 'Discretionary', status: 'both', changed: true, values: { closing: { a: '1240935.00', b: '1019800.00', diff: '-221135.00' }, opening: { a: '1019800.00', b: '1019800.00', diff: '0.00' } } },
              { label: 'Advisory', status: 'both', changed: false, values: { closing: { a: '0.00', b: '0.00', diff: '0.00' }, opening: { a: '0.00', b: '0.00', diff: '0.00' } } },
            ],
          }],
        }],
      },
    });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }));
    showFiling();
    await userEvent.click(await screen.findByRole('button', { name: 'Export' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Export Excel' }));
    await openMenu('Export');
    await userEvent.click(screen.getByRole('menuitem', { name: 'Export PDF' }));
    const urls = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/export'));
    expect(urls).toEqual(['/api/regulatory/filings/6/export?format=xlsx', '/api/regulatory/filings/6/export?format=pdf']);

    await userEvent.selectOptions(screen.getByLabelText('Compare with'), '5');
    const cmp = await screen.findByRole('region', { name: 'Comparison' });
    expect(cmp).toHaveTextContent('1 row differs between this filing');
    const row = within(cmp).getByText('Discretionary').closest('tr');
    expect(row).toHaveTextContent('Closing assets');
    expect(row).toHaveTextContent('12,40,935.00');
    expect(row).toHaveTextContent('10,19,800.00');
    expect(row).toHaveTextContent('-2,21,135.00');
    expect(within(cmp).queryByText('Advisory')).not.toBeInTheDocument();
    expect(within(cmp).queryByText('Opening assets')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
  });
});

describe('complaints register', () => {
  const complaint = (extra = {}) => ({
    id: 4, received_date: '2025-03-01', complainant_name: 'Kiran Sample', account_code: 'AC001', category: 'service', description: 'Statement not received', status: 'open',
    resolved_date: null, resolution: null, days_open: 42, age: 'Over 30 days', ...extra,
  });
  const register = (rows) => ({
    as_of: '2025-04-12', rows, open: rows.filter((r) => r.status === 'open').length, resolved: rows.filter((r) => r.status === 'resolved').length,
    ageing: [{ age: '0-7 days', count: 0 }, { age: '8-21 days', count: 0 }, { age: '22-30 days', count: 0 }, { age: 'Over 30 days', count: rows.filter((r) => r.status === 'open').length }],
  });

  it('adds a complaint after validating it and shows its age', async () => {
    let rows = [];
    const fetchMock = mockFetch({
      'GET /api/regulatory/complaints': () => register(rows),
      'POST /api/complaints': () => { rows = [complaint()]; return [201, rows[0]]; },
    });
    render(<Providers route="/regulatory/complaints" user={compliance}><Complaints /></Providers>);
    expect(await screen.findByText('No complaints in the register')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'New complaint' }));
    const dialog = screen.getByRole('dialog', { name: 'New complaint' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save complaint' }));
    expect(within(dialog).getByText('Enter who made the complaint.')).toBeInTheDocument();
    expect(within(dialog).getByText('Describe the complaint.')).toBeInTheDocument();
    expect(posts(fetchMock)).toEqual([]);
    fireEvent.change(within(dialog).getByLabelText(/^Received on/), { target: { value: '2025-03-01' } });
    await userEvent.type(within(dialog).getByLabelText(/^Complainant/), 'Kiran Sample');
    await userEvent.type(within(dialog).getByLabelText(/^Complaint /), 'Statement not received');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save complaint' }));
    expect(await screen.findByText('Complaint added')).toBeInTheDocument();
    expect(posts(fetchMock)).toEqual([['/complaints', { received_date: '2025-03-01', complainant_name: 'Kiran Sample', category: 'service', description: 'Statement not received' }]]);
    const row = (await screen.findByText('Kiran Sample')).closest('tr');
    expect(within(row).getByText('42 open')).toBeInTheDocument();
    expect(within(row).getByText('Open')).toBeInTheDocument();
    expect(screen.getByText('Open over 30 days').parentElement).toHaveTextContent('1');
  });

  it('resolves a complaint with a date and a resolution', async () => {
    let rows = [complaint()];
    const fetchMock = mockFetch({
      'GET /api/regulatory/complaints': () => register(rows),
      'POST /api/regulatory/complaints/4/resolve': () => { rows = [complaint({ status: 'resolved', resolved_date: '2025-04-10', resolution: 'Statement sent again', days_open: 40, age: null })]; return rows[0]; },
    });
    render(<Providers route="/regulatory/complaints" user={compliance}><Complaints /></Providers>);
    await userEvent.click(await screen.findByRole('button', { name: 'Resolve' }));
    const dialog = screen.getByRole('dialog', { name: 'Resolve complaint' });
    expect(dialog).toHaveTextContent('Kiran Sample, received 1 Mar 2025: Statement not received');
    fireEvent.change(within(dialog).getByLabelText(/^Resolved on/), { target: { value: '2025-02-20' } });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Resolve complaint' }));
    expect(within(dialog).getByText('This is before the complaint was received.')).toBeInTheDocument();
    expect(within(dialog).getByText('Say how the complaint was resolved.')).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText(/^Resolved on/), { target: { value: '2025-04-10' } });
    await userEvent.type(within(dialog).getByLabelText(/^Resolution/), 'Statement sent again');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Resolve complaint' }));
    expect(await screen.findByText('Complaint resolved')).toBeInTheDocument();
    expect(posts(fetchMock)).toEqual([['/regulatory/complaints/4/resolve', { resolved_date: '2025-04-10', resolution: 'Statement sent again' }]]);
    const row = (await screen.findByText('40 to resolve')).closest('tr');
    expect(within(row).getByText('Resolved')).toBeInTheDocument();
    expect(within(row).getByText('Statement sent again')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resolve' })).not.toBeInTheDocument();
  });

  it('is read-only for roles that cannot write', async () => {
    mockFetch({ 'GET /api/regulatory/complaints': register([complaint()]) });
    render(<Providers route="/regulatory/complaints" user={{ id: 2, login: 'chk', name: 'Checker', roles: ['checker'] }}><Complaints /></Providers>);
    expect(await screen.findByText('Kiran Sample')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New complaint' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resolve' })).not.toBeInTheDocument();
  });
});

describe('investor disclosure statement', () => {
  it('previews one account and generates statements for the coverage', async () => {
    vi.useFakeTimers({ now: new Date('2025-04-05T10:00:00'), toFake: ['Date'] });
    const fetchMock = mockFetch({
      'GET /api/accounts': [{ id: 12, label: 'AC001 - Sample Account' }],
      'GET /api/accounts/12': { id: 12, name: 'Sample Account' },
      'GET /api/reports/investor-disclosure-statement/run': {
        title: 'Investor disclosure statement: AC001 Sample Account',
        sections: [{ title: 'Portfolio value', columns: [{ key: 'item', label: 'Item', type: 'text' }, money('amount', 'Amount')], rows: [{ item: 'Closing value, 2025-03-31', amount: '1240935.00', _style: 'subtotal' }], totals: null }],
        notes: ['Returns are time-weighted and after all fees and expenses.', 'Past performance is not a guarantee of future returns.'],
      },
      'POST /api/regulatory/disclosure/generate-all': [201, { job_run_id: 1, accounts: 3, generated: 3, failed: [], runs: [] }],
    });
    render(<Providers route="/regulatory/disclosure" user={compliance}><Disclosure /></Providers>);
    expect(screen.getByLabelText('From')).toHaveValue('2025-01-01');
    await userEvent.click(screen.getByRole('button', { name: 'Preview statement' }));
    expect(screen.getByText('Choose an account.')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Account'), 'AC');
    await userEvent.click(await screen.findByText('AC001 - Sample Account'));
    await userEvent.click(screen.getByRole('button', { name: 'Preview statement' }));
    const article = await screen.findByRole('article', { name: 'Investor disclosure statement: AC001 Sample Account' });
    expect(within(article).getByText('Closing value, 2025-03-31').closest('tr')).toHaveTextContent('12,40,935.00');
    expect(within(article).getByText('Past performance is not a guarantee of future returns.')).toBeInTheDocument();
    const run = fetchMock.mock.calls.map(([url]) => String(url)).find((url) => url.includes('/investor-disclosure-statement/run'));
    expect(run).toBe('/api/reports/investor-disclosure-statement/run?scope_kind=account&scope_id=12&from=2025-01-01&to=2025-03-31');

    await userEvent.click(screen.getByRole('button', { name: 'Generate for all accounts in coverage' }));
    const dialog = screen.getByRole('dialog', { name: 'Generate statements for every account?' });
    expect(dialog).toHaveTextContent('for each account in the coverage: All clients');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Generate statements' }));
    expect(await screen.findByText('3 statements generated')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'report library' })).toHaveAttribute('href', '/reports/library');
    expect(posts(fetchMock)).toEqual([['/regulatory/disclosure/generate-all', { scope_kind: 'firm', from: '2025-01-01', to: '2025-03-31' }]]);
  });
});
