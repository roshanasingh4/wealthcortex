import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { ResourceList } from './ResourceList.jsx';
import { Providers, mockFetch, testUser } from '../test/helpers.jsx';

// Thirteen listable fields and the approval status: more than fit an ordinary page.
const mandates = {
  name: 'mandates', label: 'Mandate', labelPlural: 'Mandates', group: 'Clients', labelField: 'name', approval: true, writeRoles: ['admin', 'operations'],
  fields: [
    { name: 'code', label: 'Code', type: 'text', required: true },
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'status', label: 'Status', type: 'select', options: [{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }] },
    { name: 'start_date', label: 'Start date', type: 'date', required: true },
    { name: 'end_date', label: 'End date', type: 'date' },
    { name: 'service_type', label: 'Service', type: 'select', options: [{ value: 'pms', label: 'Discretionary' }] },
    { name: 'base_currency', label: 'Currency', type: 'text' },
    { name: 'minimum_amount', label: 'Minimum amount', type: 'decimal' },
    { name: 'review_days', label: 'Review every (days)', type: 'integer' },
    { name: 'risk_profile', label: 'Risk profile', type: 'text' },
    { name: 'contact_name', label: 'Contact', type: 'text' },
    { name: 'region', label: 'Region', type: 'text' },
    { name: 'joint', label: 'Joint', type: 'boolean' },
    { name: 'notes', label: 'Notes', type: 'textarea' },
    { name: 'internal_ref', label: 'Internal reference', type: 'text', list: false },
  ],
};

const rows = [
  { id: 1, code: 'MN-001', name: 'Sample growth mandate', status: 'open', start_date: '2025-04-01', end_date: null, service_type: 'pms', base_currency: 'INR', minimum_amount: '5000000.00', review_days: 90, risk_profile: 'Balanced', contact_name: 'Sample contact', region: 'West', joint: false, approval_status: 'approved' },
  { id: 2, code: 'MN-002', name: 'Sample income mandate', status: 'closed', start_date: '2024-01-15', end_date: '2025-12-31', service_type: 'pms', base_currency: 'INR', minimum_amount: '2500000.00', review_days: 180, risk_profile: 'Cautious', contact_name: 'Another contact', region: 'South', joint: true, approval_status: 'pending' },
];

const routes = (meta = mandates) => ({
  'GET /api/meta/resources': [meta],
  'GET /api/mandates': { rows, total: rows.length, page: 1, pageSize: 50 },
});

const show = (user = testUser) =>
  render(
    <Providers route="/r/mandates" user={user}>
      <Routes>
        <Route path="/r/:resource" element={<ResourceList />} />
        <Route path="/r/:resource/:id" element={<p>Record page</p>} />
      </Routes>
    </Providers>,
  );

const headers = () => screen.getAllByRole('columnheader').map((th) => th.textContent).filter((text) => text !== 'Actions');
const setWidth = (px) => Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: px });
const openMenu = async (user) => {
  await user.click(await screen.findByRole('button', { name: /^Columns/ }));
  return screen.getByRole('dialog', { name: 'Choose columns' });
};

const startWidth = window.innerWidth;
beforeEach(() => setWidth(1280));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setWidth(startWidth);
});

describe('generic list columns', () => {
  it('shows only as many columns as fit, the name and codes first, then status', async () => {
    mockFetch(routes());
    show();
    await screen.findByText('Sample growth mandate');
    // 1280 wide less the sidebar and padding is 992: 56 for the row menu, then by priority
    // name 220, code 120, status 140, approval 130, start date 116 (required), end date 116 = 842;
    // the next (service, 140) would make 982 with the menu's 56 over 992.
    expect(headers()).toEqual(['Code', 'Name', 'Status', 'Start date', 'End date', 'Approval']);
    // Never the long text and never what the resource keeps out of lists.
    expect(screen.queryByRole('columnheader', { name: 'Notes' })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Internal reference' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Columns: 6 of 14 shown' })).toBeInTheDocument();
  });

  it('shows every column on a page wide enough, and fewer on a tablet', async () => {
    setWidth(2600);
    mockFetch(routes());
    const wide = show();
    await screen.findByText('Sample growth mandate');
    expect(headers()).toHaveLength(14);
    wide.unmount();

    setWidth(800); // a tablet: the sidebar is a drawer, the page has 768 (56 + 220 + 120 + 140 + 130 = 666; a date more is 782)
    show();
    await screen.findByText('Sample growth mandate');
    expect(headers()).toEqual(['Code', 'Name', 'Status', 'Approval']);
  });

  it('honours a priority given in the resource metadata', async () => {
    const meta = { ...mandates, fields: mandates.fields.map((f) => (f.name === 'region' ? { ...f, priority: 25 } : f)) };
    mockFetch(routes(meta));
    show();
    await screen.findByText('Sample growth mandate');
    expect(headers()).toEqual(['Code', 'Name', 'Status', 'Start date', 'Region', 'Approval']);
  });

  it('pins the first column, lines numbers up at the right and gives dates one width', async () => {
    setWidth(2600);
    mockFetch(routes());
    show();
    await screen.findByText('Sample growth mandate');
    expect(screen.getByRole('columnheader', { name: 'Code' })).toHaveClass('is-pinned');
    expect(screen.getByText('MN-001')).toHaveClass('is-pinned');
    expect(screen.getByRole('columnheader', { name: 'Name' })).not.toHaveClass('is-pinned');
    expect(screen.getByRole('columnheader', { name: 'Minimum amount' })).toHaveClass('is-right');
    expect(screen.getByText('50,00,000.00')).toHaveClass('is-right');
    const cols = [...document.querySelectorAll('colgroup col')];
    const at = headers().indexOf('Start date');
    expect(cols[at].style.width).toBe('116px');
    expect(cols[headers().indexOf('End date')].style.width).toBe('116px');
    // Long text is cut with the whole value as the tooltip.
    const name = screen.getByText('Sample growth mandate');
    expect(name).toHaveClass('is-truncate');
    expect(name).toHaveAttribute('title', 'Sample growth mandate');
    expect(document.querySelector('.wc-table-frame')).toHaveClass('wc-table-frame--scrollhint');
  });

  it('shows and hides a column from the Columns menu and remembers it', async () => {
    const user = userEvent.setup();
    mockFetch(routes());
    const first = show();
    await screen.findByText('Sample growth mandate');
    const menu = await openMenu(user);

    expect(within(menu).getByRole('checkbox', { name: 'Name' })).toBeChecked();
    expect(within(menu).getByRole('checkbox', { name: 'Region' })).not.toBeChecked();
    await user.click(within(menu).getByRole('checkbox', { name: 'Region' }));
    await user.click(within(menu).getByRole('checkbox', { name: 'Status' }));

    expect(headers()).toEqual(['Code', 'Name', 'Start date', 'End date', 'Region', 'Approval']);
    expect(screen.getByText('West')).toBeInTheDocument();
    expect(within(menu).getByText('6 of 14 shown')).toBeInTheDocument();
    expect(JSON.parse(window.localStorage.getItem('wc_columns:7:mandates')).visible).toEqual(['code', 'name', 'start_date', 'end_date', 'region', 'approval_status']);

    // The same person, back on the page later.
    first.unmount();
    show();
    await screen.findByText('Sample growth mandate');
    expect(headers()).toEqual(['Code', 'Name', 'Start date', 'End date', 'Region', 'Approval']);
  });

  it('keeps one person\'s choice from another\'s', async () => {
    window.localStorage.setItem('wc_columns:7:mandates', JSON.stringify({ order: ['name', 'region'], visible: ['name', 'region'] }));
    mockFetch(routes());
    show({ ...testUser, id: 8 });
    await screen.findByText('Sample growth mandate');
    expect(headers()).toEqual(['Code', 'Name', 'Status', 'Start date', 'End date', 'Approval']);
  });

  it('moves a column with its arrows, keeps the keyboard on it and reads the move out', async () => {
    const user = userEvent.setup();
    mockFetch(routes());
    show();
    await screen.findByText('Sample growth mandate');
    const menu = await openMenu(user);

    await user.click(within(menu).getByRole('button', { name: 'Move Name up' }));
    expect(headers().slice(0, 2)).toEqual(['Name', 'Code']);
    // Name is now first: its up arrow is spent, so the keyboard rests on its tick.
    expect(within(menu).getByRole('button', { name: 'Move Name up' })).toBeDisabled();
    expect(within(menu).getByRole('checkbox', { name: 'Name' })).toHaveFocus();
    expect(within(menu).getByRole('status')).toHaveTextContent('Name, 1 of 14');
    expect(screen.getByRole('columnheader', { name: 'Name' })).toHaveClass('is-pinned');

    await user.click(within(menu).getByRole('button', { name: 'Move Name down' }));
    expect(headers().slice(0, 2)).toEqual(['Code', 'Name']);
    expect(within(menu).getByRole('button', { name: 'Move Name down' })).toHaveFocus();
  });

  it('is usable from the keyboard alone', async () => {
    const user = userEvent.setup();
    mockFetch(routes());
    show();
    await screen.findByText('Sample growth mandate');
    const trigger = await screen.findByRole('button', { name: /^Columns/ });
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    trigger.focus();
    await user.keyboard('{Enter}');
    const menu = screen.getByRole('dialog', { name: 'Choose columns' });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    // Focus lands on the first tick; Space hides that column; Alt+Down moves it.
    expect(within(menu).getByRole('checkbox', { name: 'Code' })).toHaveFocus();
    await user.keyboard(' ');
    expect(headers()[0]).toBe('Name');
    await user.keyboard(' ');
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(headers().slice(0, 2)).toEqual(['Name', 'Code']);
    expect(within(menu).getByRole('checkbox', { name: 'Code' })).toHaveFocus();
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(headers().slice(0, 2)).toEqual(['Code', 'Name']);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Choose columns' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('lets a wide choice scroll sideways and says so, and goes back to the default on reset', async () => {
    const user = userEvent.setup();
    mockFetch(routes());
    show();
    await screen.findByText('Sample growth mandate');
    const menu = await openMenu(user);
    expect(within(menu).getByRole('button', { name: 'Reset to default' })).toBeDisabled();
    for (const label of ['Service', 'Currency', 'Minimum amount', 'Review every (days)', 'Risk profile', 'Contact', 'Region', 'Joint']) {
      await user.click(within(menu).getByRole('checkbox', { name: label }));
    }
    expect(headers()).toHaveLength(14);
    expect(within(menu).getByText(/the table scrolls sideways and the first column stays in view/)).toBeInTheDocument();
    expect(within(menu).getByText(/Fields that are not shown are on each record’s own page/)).toBeInTheDocument();

    await user.click(within(menu).getByRole('button', { name: 'Reset to default' }));
    expect(headers()).toEqual(['Code', 'Name', 'Status', 'Start date', 'End date', 'Approval']);
    expect(window.localStorage.getItem('wc_columns:7:mandates')).toBeNull();
    expect(within(menu).queryByText(/scrolls sideways/)).not.toBeInTheDocument();
  });

  it('does not let the last column be hidden', async () => {
    const user = userEvent.setup();
    window.localStorage.setItem('wc_columns:7:mandates', JSON.stringify({ order: ['name'], visible: ['name'] }));
    mockFetch(routes());
    show();
    await screen.findByText('Sample growth mandate');
    expect(headers()).toEqual(['Name']);
    const menu = await openMenu(user);
    expect(within(menu).getByRole('checkbox', { name: 'Name' })).toBeDisabled();
    expect(within(menu).getByRole('checkbox', { name: 'Code' })).toBeEnabled();
  });

  it('still works when the browser will not store anything', async () => {
    const user = userEvent.setup();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    mockFetch(routes());
    show();
    await screen.findByText('Sample growth mandate');
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole('checkbox', { name: 'Region' }));
    expect(headers()).toContain('Region');
  });

  it('opens the record, where every field is, from a row', async () => {
    const user = userEvent.setup();
    mockFetch(routes());
    show();
    await user.click(await screen.findByText('Sample growth mandate'));
    expect(await screen.findByText('Record page')).toBeInTheDocument();
  });

  it('keeps the cards of a phone as they were: name, code, approval and the first few fields', async () => {
    setWidth(390);
    vi.stubGlobal('matchMedia', (query) => ({ matches: /max-width: 639/.test(query), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    mockFetch(routes());
    show();
    await screen.findByText('Sample growth mandate');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    const card = screen.getByText('Sample growth mandate').closest('li');
    expect(within(card).getByText('MN-001')).toBeInTheDocument();
    // The first four other fields in the resource's own order (the empty end date is left out), not the narrow table's three columns.
    for (const label of ['Status', 'Start date', 'Service']) expect(within(card).getByText(label)).toBeInTheDocument();
    expect(within(card).getByText('Approved')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /^Columns/ })).toBeInTheDocument());
  });
});

describe('records named by a date', () => {
  it('shows a reference to one as a readable date, not the stored form', async () => {
    const payments = {
      name: 'payments', label: 'Payment', labelPlural: 'Payments', group: 'Clients', labelField: 'amount_due', writeRoles: ['admin'],
      fields: [
        { name: 'amount_due', label: 'Amount due', type: 'decimal', required: true },
        { name: 'drawdown_id', label: 'Drawdown', type: 'ref', resource: 'drawdowns' },
      ],
    };
    mockFetch({
      'GET /api/meta/resources': [payments],
      'GET /api/payments': { rows: [{ id: 1, amount_due: '1000.00', drawdown_id: 5, drawdown_id_label: '2025-09-16' }], total: 1, page: 1, pageSize: 50 },
      'GET /api/drawdowns/lookup': [],
    });
    render(
      <Providers route="/r/payments">
        <Routes>
          <Route path="/r/:resource" element={<ResourceList />} />
        </Routes>
      </Providers>,
    );
    expect(await screen.findByText('16 Sep 2025')).toBeInTheDocument();
    expect(screen.queryByText('2025-09-16')).not.toBeInTheDocument();
  });
});
