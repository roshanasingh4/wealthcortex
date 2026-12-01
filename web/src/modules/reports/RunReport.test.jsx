import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes, useLocation } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { appraisalResult, catalogue, gainsResult } from './fixtures.js';
import { defaultHint, initialParams } from './ParamForm.jsx';
import { formatValue, labelledTotals } from './ReportResult.jsx';
import { RunReport } from './RunReport.jsx';

afterEach(() => vi.unstubAllGlobals());

function Where() {
  const location = useLocation();
  return <output data-testid="where">{location.pathname + location.search}</output>;
}

const show = (route) => render(
  <Providers route={route}>
    <Routes>
      <Route path="/reports/:code" element={<><RunReport /><Where /></>} />
    </Routes>
  </Providers>,
);

const bodyOf = (call) => JSON.parse(call[1].body);
const callsTo = (fetchMock, method, path) => fetchMock.mock.calls.filter(([url, init = {}]) => (init.method || 'GET') === method && String(url).split('?')[0] === path);

describe('parameter form helpers', () => {
  it('starts from the query string, then literal defaults; date defaults stay empty for the server to resolve', () => {
    const [appraisal] = catalogue.categories[0].reports;
    expect(initialParams(appraisal.params, new URLSearchParams('group_by=sector&top_n=5&detail=true'))).toEqual({ as_of: '', group_by: 'sector', top_n: '5', detail: true });
    expect(initialParams(appraisal.params, {})).toEqual({ as_of: '', group_by: 'asset_class', top_n: '', detail: false });
  });

  it('explains what an empty date means', () => {
    const asOf = { name: 'as_of', type: 'date', default: 'processing_date' };
    expect(defaultHint(asOf, catalogue.defaults)).toBe('Leave empty to use 31 Mar 2025, the processing date.');
    expect(defaultHint({ name: 'from', type: 'date', default: 'fy_start' }, catalogue.defaults)).toBe('Leave empty to use 1 Apr 2024, the start of the financial year.');
    expect(defaultHint(asOf, catalogue.defaults, '2025-02-28')).toBe('Leave empty to use 28 Feb 2025, the date in the bar at the top.');
    expect(defaultHint({ name: 'note', type: 'text', help: 'Free text' }, catalogue.defaults)).toBe('Free text');
  });

  it('formats values by column type and labels totals', () => {
    expect(formatValue('7200000.0000', 'money')).toBe('72,00,000.00');
    expect(formatValue('12.500000', 'quantity')).toBe('12.5');
    expect(formatValue('10.123400', 'price')).toBe('10.1234');
    expect(formatValue('200.000000', 'price')).toBe('200.00');
    expect(formatValue('71.6696', 'percent')).toBe('71.67%');
    expect(formatValue(1236, 'integer')).toBe('1,236');
    expect(formatValue('2024-12-02', 'date')).toBe('2 Dec 2024');
    expect(formatValue(null, 'money')).toBe('');
    expect(formatValue('2 lots', 'integer')).toBe('2 lots');
    const cols = [{ key: 'name', type: 'text' }, { key: 'gain', type: 'money' }];
    expect(labelledTotals({ columns: cols, totals: { gain: '5' } })).toEqual({ name: 'Total', gain: '5' });
    expect(labelledTotals({ columns: cols, totals: { name: 'Net profit', gain: '5' } })).toEqual({ name: 'Net profit', gain: '5' });
    expect(labelledTotals({ columns: cols, totals: null })).toBeUndefined();
  });
});

describe('RunReport', () => {
  it('builds the form from the report parameters', async () => {
    mockFetch({ 'GET /api/reports': catalogue });
    show('/reports/portfolio-appraisal');
    expect(await screen.findByRole('heading', { level: 1, name: 'Portfolio appraisal' })).toBeInTheDocument();
    expect(screen.getByText('Holdings grouped by asset class, security type or sector.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to report catalogue' })).toHaveAttribute('href', '/reports');

    const asOf = screen.getByLabelText(/^As of/);
    expect(asOf).toHaveAttribute('type', 'date');
    expect(asOf).toHaveValue('');
    expect(screen.getByText('Leave empty to use 31 Mar 2025, the processing date.')).toBeInTheDocument();
    const groupBy = screen.getByLabelText(/^Group by/);
    expect(groupBy).toHaveValue('asset_class');
    expect(within(groupBy).getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose one', 'Asset class', 'Sector']);
    expect(screen.getByLabelText('Number of holdings')).toHaveAttribute('inputmode', 'numeric');
    expect(screen.getByRole('checkbox', { name: 'Show lots' })).not.toBeChecked();
    // a splittable report offers one statement per entity; coverage comes from the bar
    expect(within(screen.getByLabelText('Separate statement for')).getAllByRole('option').map((o) => o.textContent)).toEqual(
      ['The whole coverage together', 'Each account', 'Each owner', 'Each family group', 'Each strategy']);
    expect(screen.getByText('All clients', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run report' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Export' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['PDF', 'Excel', 'CSV']);
    await userEvent.keyboard('{Escape}');
    expect(screen.getByText('Nothing run yet')).toBeInTheDocument();
  });

  it('runs the report and renders sections, subtotals, totals and footnotes', async () => {
    const fetchMock = mockFetch({ 'GET /api/reports': catalogue, 'POST /api/reports/portfolio-appraisal/run': appraisalResult });
    show('/reports/portfolio-appraisal');
    await userEvent.selectOptions(await screen.findByLabelText(/^Group by/), 'sector');
    await userEvent.type(screen.getByLabelText('Number of holdings'), '5');
    await userEvent.click(screen.getByRole('button', { name: 'Run report' }));

    const result = await screen.findByRole('article', { name: 'Portfolio appraisal by asset class' });
    const [call] = callsTo(fetchMock, 'POST', '/api/reports/portfolio-appraisal/run');
    expect(bodyOf(call)).toEqual({ group_by: 'sector', top_n: '5', scope_kind: 'firm' });
    expect(within(result).getByText('As of 31 Mar 2025')).toBeInTheDocument();
    expect(within(result).getByText('All clients', { selector: 'strong' })).toBeInTheDocument();
    expect(within(result).getByText('6 rows')).toBeInTheDocument();
    expect(within(result).getByText(/^Generated \d/)).toBeInTheDocument();

    const table = within(result).getByRole('table');
    expect(within(table).getAllByRole('columnheader').map((th) => th.textContent)).toEqual(['Security', 'Quantity', 'Price', 'Market value', 'Unrealized gain', 'Weight']);
    const alpha = within(table).getByText('Alpha Industries').closest('tr');
    expect(within(alpha).getAllByRole('cell').map((td) => td.textContent)).toEqual(['Alpha Industries', '360', '200.00', '72,00,000.00', '31,20,000.00', '71.67%']);
    // numerals are right-aligned and gains are coloured by sign
    const cells = within(alpha).getAllByRole('cell');
    expect(cells[0]).not.toHaveClass('is-right');
    expect(cells[3]).toHaveClass('is-right');
    expect(cells[4]).toHaveClass('num-pos');
    expect(cells[3]).not.toHaveClass('num-pos');
    const beta = within(table).getByText('Beta Mills').closest('tr');
    expect(within(beta).getByText('-40.50').closest('td')).toHaveClass('num-neg');
    expect(within(beta).getByText('10.1234')).toBeInTheDocument();

    // group headings and subtotals are marked rows in the body
    expect(within(table).getByText('Equity')).toHaveClass('reports-cell--heading');
    const subtotal = within(table).getByText('Total equity');
    expect(subtotal).toHaveClass('reports-cell--subtotal');
    expect(within(subtotal.closest('tr')).getByText('72,00,126.54')).toHaveClass('reports-cell--subtotal');
    // totals in the foot
    const foot = table.querySelector('tfoot tr');
    expect(within(foot).getAllByRole('cell').map((td) => td.textContent)).toEqual(['Net value', '', '', '1,00,46,126.54', '31,19,959.50', '100.00%']);
    expect(within(result).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['The same security held in several accounts is shown once.', 'Weight is the share of net value.']);

    // the run is written to the address bar so it can be shared
    expect(screen.getByTestId('where')).toHaveTextContent('/reports/portfolio-appraisal?group_by=sector&top_n=5&run=1');
  });

  it('renders one group of sections per entity, with empty sections saying so', async () => {
    mockFetch({ 'GET /api/reports': catalogue, 'POST /api/reports/capital-gains/run': gainsResult });
    show('/reports/capital-gains?consolidate_by=account&run=1');
    const result = await screen.findByRole('article', { name: 'Capital gains statement' });
    expect(within(result).getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Capital gains statement', 'AC01 - Account A', 'AC02 - Account B']);
    expect(within(result).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Short term', 'Long term', 'Short term']);
    const tables = within(result).getAllByRole('table');
    expect(tables).toHaveLength(3);
    expect(within(tables[0]).getByText('2 Dec 2024')).toBeInTheDocument();
    expect(within(tables[0]).getByText('1,236')).toBeInTheDocument();
    expect([...tables[0].querySelectorAll('tfoot td')].map((td) => td.textContent)).toEqual(['Total', '', '55,720.00', '']);
    expect(within(tables[1]).getByText('No rows for this selection')).toBeInTheDocument();
    expect(tables[1].querySelector('tfoot')).toBeNull();
    expect(within(tables[2]).getAllByText('-3,200.00')[0].closest('td')).toHaveClass('num-neg');
    expect([...tables[2].querySelectorAll('tfoot td')].map((td) => td.textContent)).toEqual(['Total short term', '-3,200.00']);
  });

  it('opens a deep link with its parameters and runs it straight away', async () => {
    const fetchMock = mockFetch({ 'GET /api/reports': catalogue, 'POST /api/reports/capital-gains/run': gainsResult });
    show('/reports/capital-gains?from=2024-10-01&to=2024-12-31&consolidate_by=owner&scope_kind=owner&scope_id=7&scope_label=Asha%20Meridian&run=1');
    await screen.findByRole('article', { name: 'Capital gains statement' });
    expect(screen.getByLabelText(/^From/)).toHaveValue('2024-10-01');
    expect(screen.getByLabelText(/^To/)).toHaveValue('2024-12-31');
    expect(screen.getByLabelText('Separate statement for')).toHaveValue('owner');
    expect(within(screen.getByRole('group', { name: 'Coverage for this report' })).getByLabelText('Cover by')).toHaveValue('owner');
    const [call] = callsTo(fetchMock, 'POST', '/api/reports/capital-gains/run');
    expect(bodyOf(call)).toEqual({ from: '2024-10-01', to: '2024-12-31', consolidate_by: 'owner', scope_kind: 'owner', scope_id: 7 });
    // without run=1 nothing is requested until the user asks
    expect(callsTo(fetchMock, 'POST', '/api/reports/capital-gains/run')).toHaveLength(1);
  });

  it('does not run a plain link until asked, and lets the report use another coverage', async () => {
    const fetchMock = mockFetch({ 'GET /api/reports': catalogue, 'POST /api/reports/holdings/run': { ...appraisalResult, title: 'Holdings statement' } });
    show('/reports/holdings?as_of=2025-02-28');
    expect(await screen.findByLabelText(/^As of/)).toHaveValue('2025-02-28');
    expect(callsTo(fetchMock, 'POST', '/api/reports/holdings/run')).toHaveLength(0);

    await userEvent.click(screen.getByRole('button', { name: 'Use another coverage for this report' }));
    const group = screen.getByRole('group', { name: 'Coverage for this report' });
    await userEvent.selectOptions(within(group).getByLabelText('Cover by'), 'firm');
    await userEvent.click(screen.getByRole('button', { name: 'Run report' }));
    await screen.findByRole('article', { name: 'Holdings statement' });
    expect(bodyOf(callsTo(fetchMock, 'POST', '/api/reports/holdings/run')[0])).toEqual({ as_of: '2025-02-28', scope_kind: 'firm' });
    await userEvent.click(within(group).getByRole('button', { name: 'Use the coverage bar again' }));
    expect(screen.getByRole('button', { name: 'Use another coverage for this report' })).toBeInTheDocument();
  });

  it('keeps the last result on screen while the report runs again', async () => {
    let release;
    let calls = 0;
    mockFetch({
      'GET /api/reports': catalogue,
      'POST /api/reports/portfolio-appraisal/run': () => {
        calls += 1;
        if (calls === 1) return appraisalResult;
        return new Promise((resolve) => { release = () => resolve({ ...appraisalResult, title: 'Portfolio appraisal by sector' }); });
      },
    });
    show('/reports/portfolio-appraisal?run=1');
    const first = await screen.findByRole('article', { name: 'Portfolio appraisal by asset class' });
    expect(first).not.toHaveClass('is-stale');
    await userEvent.click(screen.getByRole('button', { name: 'Run report' }));
    await waitFor(() => expect(screen.getByRole('article', { name: 'Portfolio appraisal by asset class' })).toHaveClass('is-stale'));
    expect(screen.getByText('Alpha Industries')).toBeInTheDocument();
    release();
    const second = await screen.findByRole('article', { name: 'Portfolio appraisal by sector' });
    expect(second).not.toHaveClass('is-stale');
  });

  it('requests a download in the chosen format with the same parameters', async () => {
    const createObjectURL = vi.fn(() => 'blob:report');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const fetchMock = mockFetch({ 'GET /api/reports': catalogue, 'GET /api/reports/portfolio-appraisal/run': { ok: true } });
    show('/reports/portfolio-appraisal');
    await userEvent.type(await screen.findByLabelText(/^As of/), '2025-01-31');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Show lots' }));
    await userEvent.selectOptions(screen.getByLabelText('Separate statement for'), 'family_group');

    const exportAs = async (format) => {
      await userEvent.click(screen.getByRole('button', { name: 'Export' }));
      await userEvent.click(screen.getByRole('menuitem', { name: format }));
    };
    await exportAs('Excel');
    expect(await screen.findByText('Portfolio appraisal downloaded as Excel')).toBeInTheDocument();
    const [xlsx] = callsTo(fetchMock, 'GET', '/api/reports/portfolio-appraisal/run');
    const query = new URLSearchParams(String(xlsx[0]).split('?')[1]);
    expect(Object.fromEntries(query)).toEqual({ as_of: '2025-01-31', group_by: 'asset_class', detail: 'true', scope_kind: 'firm', consolidate_by: 'family_group', format: 'xlsx' });
    expect(createObjectURL).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Export' })).toBeEnabled());
    await exportAs('PDF');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Export' })).toBeEnabled());
    await exportAs('CSV');
    await waitFor(() => expect(callsTo(fetchMock, 'GET', '/api/reports/portfolio-appraisal/run')).toHaveLength(3));
    const formats = callsTo(fetchMock, 'GET', '/api/reports/portfolio-appraisal/run').map(([url]) => new URLSearchParams(String(url).split('?')[1]).get('format'));
    expect(formats).toEqual(['xlsx', 'pdf', 'csv']);
    // downloading does not put a result on screen
    expect(screen.queryByRole('article')).not.toBeInTheDocument();
  });

  it('shows server validation against the fields', async () => {
    mockFetch({
      'GET /api/reports': catalogue,
      'POST /api/reports/capital-gains/run': [400, { error: { code: 'validation', message: 'Some report parameters are not valid', details: [{ path: 'from', message: 'Must not be after the to date' }] } }],
    });
    show('/reports/capital-gains?from=2025-02-01&to=2025-01-01');
    await userEvent.click(await screen.findByRole('button', { name: 'Run report' }));
    expect(await screen.findByText('Must not be after the to date')).toBeInTheDocument();
    expect(screen.getAllByText('Some report parameters are not valid').length).toBeGreaterThan(0);
    expect(screen.getByLabelText(/^From/)).toHaveAttribute('aria-invalid', 'true');
  });

  it('says so when the report is not in the catalogue', async () => {
    mockFetch({ 'GET /api/reports': catalogue });
    show('/reports/no-such-report');
    expect(await screen.findByText('This report is not in your catalogue')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the report catalogue' })).toHaveAttribute('href', '/reports');
  });
});
