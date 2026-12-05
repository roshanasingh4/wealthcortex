import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { Format, FormatFiling, FormatFilings, Formats } from './Formats.jsx';
import { lastMonth } from './periods.js';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const REVIEW = 'The firm\'s compliance officer must review this output against the regulator\'s current requirements before it is filed.';
const monthly = {
  code: 'pms-monthly-sebi', name: 'Portfolio manager monthly report to SEBI', regulator: 'SEBI', audience: 'Portfolio managers', version: '2025.07', effective_from: '2025-07-16',
  source: { reference: 'SEBI/HO/IMD/IMD-POD-1/P/CIR/2025/104, paragraph 5.1 and Annexure 5A', date: '2025-07-16', title: 'Master Circular for Portfolio Managers: Format for Monthly Report to SEBI' },
  verification: 'verified', verification_label: 'Verified against the published annexure or template', verification_note: 'Headings checked against Annexure 5A.', known_gaps: ['The portal entry screens were not seen.'],
  frequency: 'Monthly, within 7 working days of the month end', period: 'month', subject: 'firm', unit: 'crore',
};
const adviser = { ...monthly, code: 'ia-periodic-half-yearly', name: 'Investment adviser half-yearly periodic report (complaints and clients)', audience: 'Investment advisers', verification: 'regulation_text', verification_label: 'Built from the regulation text', period: 'half_year' };
const client = { ...monthly, code: 'pms-client-quarterly', name: 'Portfolio manager quarterly report to client', period: 'quarter', subject: 'account' };
const catalogue = { formats: [monthly, client, adviser], not_covered: [{ name: 'Alternative fund annual activity report', reason: 'Most of it is not held in this system.' }], review_line: REVIEW };
const document = {
  format_code: 'pms-monthly-sebi', name: monthly.name, template_version: '2025.07', effective_from: '2025-07-16', source: monthly.source, verification: 'verified', verification_label: monthly.verification_label,
  verification_note: monthly.verification_note, known_gaps: monthly.known_gaps, title: 'Report for the month of March 2025 FY 2024-25',
  sheets: [
    { name: 'I Discretionary', heading: 'I. Data for Discretionary Services', tables: [{
      key: 'd_clients', title: 'A. Break-up of clients of the Portfolio Manager', subtitle: null, groups: [{ label: '', span: 1 }, { label: 'Domestic Clients', span: 2 }, { label: '', span: 1 }], header: ['Particulars', 'Corporates', 'Non-Corporates', 'Total'],
      rows: [{ cells: ['No. of unique Clients as on last day of the month', '1', '1', '2'], types: ['text', 'count', 'count', 'count'], total: false }, { cells: ['Assets under Management (AUM) as on last day of the month', '0.50', '1.32', '1.82'], types: ['text', 'amount', 'amount', 'amount'], total: false }],
      notes: [],
    }] },
    { name: 'V Complaints', heading: 'V. Data on Complaints', tables: [{ key: 'complaints', title: 'Data on Complaints', subtitle: null, groups: null, header: ['Type of Client', 'Pending at the end of the month'], rows: [{ cells: ['Total', '2'], types: ['text', 'count'], total: true }], notes: ['Covers complaints received directly or through SCORES.'] }] },
  ],
};
const blocked = {
  format: monthly, period_from: '2025-03-01', period_to: '2025-03-31', document, can_generate: false, errors: 1, warnings: 1, review_line: REVIEW,
  validation: [{ level: 'error', code: 'benchmark_missing', message: 'The investment approach "Core Equity" has no benchmark. Set one on the strategy or under Compliance, strategy classifications.' },
    { level: 'warning', code: 'investor_category_derived', message: 'Account AC1 has no investor category set; it is counted from the owner\'s type and residency.' }],
  cross_checks: [{ check: 'Discretionary: assets under management agree with the daily valuation record for 2025-03-31', expected: '18200000.00', reported: '18200000.00', difference: '0.00', ok: true },
    { check: 'Discretionary: the rounded investor columns add up to the rounded total (Rs. crore)', expected: '1.82', reported: '1.83', difference: '0.01', ok: false, rounding: true }],
};
const clean = { ...blocked, can_generate: true, errors: 0, warnings: 0, validation: [], cross_checks: [blocked.cross_checks[0]] };
const entry = (status, extra = {}) => ({
  id: 4, format_code: 'pms-monthly-sebi', format_name: monthly.name, template_version: '2025.07', period_from: '2025-03-01', period_to: '2025-03-31', subject_kind: 'firm', subject_id: null, subject_label: null, status,
  file_name: 'pms-monthly-sebi_2025-03-31_v2025.07', sha256_xlsx: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90', sha256_csv: 'ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100',
  generated_by: 3, generated_by_name: 'Preparer User', generated_at: '2025-04-03T09:00:00Z', reviewed_by: null, reviewed_by_name: null, reviewed_at: null, filed_on: null, filed_by_name: null, filing_reference: null, notes: null, findings: 0,
  document, validation: [], cross_checks: clean.cross_checks, review_line: REVIEW, ...extra,
});
const compliance = { id: 7, login: 'comp', name: 'Compliance User', roles: ['compliance'] };
const posts = (fetchMock) => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => [String(url).split('/api')[1], JSON.parse(init.body ?? 'null')]);
const pages = (route, user = compliance) => render(
  <Providers route={route} user={user}>
    <Routes>
      <Route path="/regulatory/formats" element={<Formats />} /><Route path="/regulatory/formats/:code" element={<Format />} />
      <Route path="/regulatory/format-filings" element={<FormatFilings />} /><Route path="/regulatory/format-filings/:id" element={<FormatFiling />} />
    </Routes>
  </Providers>,
);

describe('period presets', () => {
  it('give the last complete month', () => {
    expect(lastMonth('2025-04-05')).toEqual({ from: '2025-03-01', to: '2025-03-31' });
    expect(lastMonth('2025-01-20')).toEqual({ from: '2024-12-01', to: '2024-12-31' });
    expect(lastMonth('2024-03-10')).toEqual({ from: '2024-02-01', to: '2024-02-29' });
  });
});

describe('format catalogue', () => {
  it('shows each format with its template version, source and verification level, and the standing review line', async () => {
    mockFetch({ 'GET /api/regulatory/formats': catalogue });
    pages('/regulatory/formats');
    const row = (await screen.findByText('Portfolio manager monthly report to SEBI')).closest('tr');
    expect(within(row).getByText('2025.07, from 16 Jul 2025')).toBeInTheDocument();
    expect(within(row).getByText(/Annexure 5A/)).toBeInTheDocument();
    expect(within(row).getByText('Verified against the published annexure or template')).toBeInTheDocument();
    expect(within(screen.getByText(/half-yearly periodic report/).closest('tr')).getByText('Built from the regulation text')).toBeInTheDocument();
    expect(screen.getByText(REVIEW)).toBeInTheDocument();
    expect(screen.getByText('Alternative fund annual activity report')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Account classifications' })).toBeInTheDocument();
  });
});

describe('one format', () => {
  it('shows the source note, lists what must be fixed and keeps generation off until validation passes', async () => {
    vi.useFakeTimers({ now: new Date('2025-04-05T10:00:00'), toFake: ['Date'] });
    let answer = blocked;
    const fetchMock = mockFetch({
      'GET /api/regulatory/formats': catalogue, 'POST /api/regulatory/formats/pms-monthly-sebi/validate': () => answer,
      'POST /api/regulatory/formats/pms-monthly-sebi/generate': [201, entry('generated')], 'GET /api/regulatory/format-filings/4': entry('generated'),
    });
    pages('/regulatory/formats/pms-monthly-sebi');
    const note = await screen.findByRole('region', { name: 'About this layout' });
    expect(within(note).getByText('2025.07, effective from 16 Jul 2025')).toBeInTheDocument();
    expect(within(note).getByText(/SEBI\/HO\/IMD\/IMD-POD-1\/P\/CIR\/2025\/104/)).toBeInTheDocument();
    expect(within(note).getByText('Verified against the published annexure or template')).toBeInTheDocument();
    expect(within(note).getByText('The portal entry screens were not seen.')).toBeInTheDocument();
    expect(within(note).getByText(REVIEW)).toBeInTheDocument();
    expect(screen.getByLabelText(/^From/)).toHaveValue('2025-03-01');
    expect(screen.getByLabelText(/^To/)).toHaveValue('2025-03-31');
    expect(screen.getByRole('button', { name: 'Generate files' })).toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: 'Check and preview' }));
    expect(await screen.findByText('The files cannot be generated yet.')).toBeInTheDocument();
    const finding = screen.getByText(/has no benchmark/).closest('tr');
    expect(within(finding).getByText('Must fix')).toBeInTheDocument();
    expect(within(screen.getByText(/has no investor category set/).closest('tr')).getByText('Check')).toBeInTheDocument();
    expect(within(screen.getByText(/rounded investor columns/).closest('tr')).getByText('Rounding')).toBeInTheDocument();
    expect(within(screen.getByText(/agree with the daily valuation record/).closest('tr')).getByText('Agrees')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Generate files' })).toBeDisabled();
    // the layout preview keeps the regulator's headings
    expect(screen.getByRole('heading', { name: 'I. Data for Discretionary Services' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Domestic Clients: Non-Corporates' })).toBeInTheDocument();
    expect(within(screen.getByText('Assets under Management (AUM) as on last day of the month').closest('tr')).getByText('1.32')).toBeInTheDocument();

    answer = clean;
    await userEvent.click(screen.getByRole('button', { name: 'Check and preview' }));
    expect(await screen.findByText('Nothing is missing and the totals agree. The files can be generated.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Generate files' }));
    expect(await screen.findByRole('heading', { name: 'Entry 4' })).toBeInTheDocument();
    expect(posts(fetchMock).map(([url]) => url)).toEqual(['/regulatory/formats/pms-monthly-sebi/validate', '/regulatory/formats/pms-monthly-sebi/validate', '/regulatory/formats/pms-monthly-sebi/generate']);
    expect(posts(fetchMock)[2][1]).toEqual({ period_from: '2025-03-01', period_to: '2025-03-31' });
  });

  it('asks for the account on a per-client format and hides generation from roles that cannot', async () => {
    vi.useFakeTimers({ now: new Date('2025-04-05T10:00:00'), toFake: ['Date'] });
    const fetchMock = mockFetch({ 'GET /api/regulatory/formats': catalogue, 'GET /api/accounts': [] });
    pages('/regulatory/formats/pms-client-quarterly', { id: 2, login: 'chk', name: 'Checker', roles: ['checker'] });
    expect(await screen.findByLabelText(/^From/)).toHaveValue('2025-01-01');
    expect(screen.queryByRole('button', { name: 'Generate files' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Check and preview' }));
    expect(screen.getByText('Choose the account the report is for.')).toBeInTheDocument();
    expect(posts(fetchMock)).toEqual([]);
  });

  it('says so when the format does not exist', async () => {
    mockFetch({ 'GET /api/regulatory/formats': catalogue });
    pages('/regulatory/formats/nothing');
    expect(await screen.findByText('This format does not exist')).toBeInTheDocument();
  });
});

describe('filing register', () => {
  it('lists entries with status, template version and file hash', async () => {
    mockFetch({ 'GET /api/regulatory/format-filings': { rows: [entry('generated'), entry('filed', { id: 3, period_from: '2025-02-01', period_to: '2025-02-28', filed_on: '2025-03-06' })].map(({ document: _d, ...r }) => r) } });
    pages('/regulatory/format-filings');
    const row = (await screen.findByText('Entry 4')).closest('tr');
    expect(within(row).getByText('Generated, awaiting review')).toBeInTheDocument();
    expect(within(row).getByText('2025.07')).toBeInTheDocument();
    expect(within(row).getByText('a1b2c3d4e5f6')).toBeInTheDocument();
    expect(within(row).getByText('Preparer User')).toBeInTheDocument();
    expect(within(screen.getByText('Entry 3').closest('tr')).getByText('Filed')).toBeInTheDocument();
  });

  it('a second person reviews, then the entry is marked filed with a reference', async () => {
    vi.useFakeTimers({ now: new Date('2025-04-07T10:00:00'), toFake: ['Date'] });
    const fetchMock = mockFetch({
      'GET /api/regulatory/format-filings/4': entry('generated'),
      'POST /api/regulatory/format-filings/4/review': entry('reviewed', { reviewed_by: 7, reviewed_by_name: 'Compliance User', reviewed_at: '2025-04-07T04:00:00Z' }),
      'POST /api/regulatory/format-filings/4/file': entry('filed', { reviewed_by: 7, reviewed_by_name: 'Compliance User', reviewed_at: '2025-04-07T04:00:00Z', filed_on: '2025-04-07', filed_by_name: 'Compliance User', filing_reference: 'ACK 1234' }),
    });
    pages('/regulatory/format-filings/4');
    expect(await screen.findByRole('heading', { name: 'Entry 4' })).toBeInTheDocument();
    expect(screen.getByText('a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'About this layout' })).getByText(REVIEW)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }));
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Mark these files reviewed?' })).getByRole('button', { name: 'Mark reviewed' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Mark filed' }));
    const dialog = screen.getByRole('dialog', { name: 'Mark this entry filed?' });
    expect(within(dialog).getByLabelText(/^Filed on/)).toHaveValue('2025-04-07');
    await userEvent.type(within(dialog).getByLabelText(/^Reference/), 'ACK 1234');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Mark filed' }));
    expect(await screen.findByText(/Filed on 7 Apr 2025, reference ACK 1234/)).toBeInTheDocument();
    expect(posts(fetchMock)).toEqual([['/regulatory/format-filings/4/review', null], ['/regulatory/format-filings/4/file', { filed_on: '2025-04-07', filing_reference: 'ACK 1234' }]]);
    expect(screen.queryByRole('button', { name: 'Mark filed' })).not.toBeInTheDocument();
  });

  it('the person who generated the files is told someone else has to review them', async () => {
    mockFetch({ 'GET /api/regulatory/format-filings/4': entry('generated', { generated_by: 7 }) });
    pages('/regulatory/format-filings/4');
    expect(await screen.findByText(/You generated these files, so someone else with the compliance role has to review them/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark reviewed' })).not.toBeInTheDocument();
  });
});
