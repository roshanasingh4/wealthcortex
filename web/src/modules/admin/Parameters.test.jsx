import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { Parameters } from './Parameters.jsx';

const admin = { id: 1, login: 'admin', name: 'Test admin', roles: ['admin'] };

const rows = [
  { id: 1, category: 'General', key: 'base_currency', value: 'INR', data_type: 'text', options: null, description: 'Currency all values are reported in' },
  { id: 2, category: 'General', key: 'allow_self_approval', value: 'false', data_type: 'boolean', options: null, description: 'Let a user approve their own changes (not recommended)' },
  { id: 3, category: 'Accounting', key: 'default_lot_method', value: 'fifo', data_type: 'select', options: ['fifo', 'lifo', 'average'], description: 'Tax-lot method for new accounts' },
  { id: 4, category: 'Accounting', key: 'equity_long_term_days', value: '365', data_type: 'integer', options: null, description: 'Holding days after which equity and equity fund gains are long term' },
  { id: 5, category: 'Accounting', key: 'books_closed_until', value: '2025-03-31', data_type: 'date', options: null, description: 'No entries are accepted on or before this date' },
  { id: 6, category: 'Fees', key: 'minimum_fee', value: '2500.00', data_type: 'decimal', options: null, description: 'Smallest fee billed for a period' },
];

const posture = (o = {}) => ({
  production: false, second_approval_required: true, mfa_required_roles: [], sso_configured: false, password_sign_in_allowed: true, data_key_present: false,
  active_users: 6, users_without_mfa: 6, admins_without_mfa: 2, ...o,
});

function routes(extra = {}) {
  const put = (id) => (url, init) => ({ ...rows.find((r) => r.id === id), value: JSON.parse(init.body).value });
  return {
    'GET /api/parameters': { rows, total: rows.length, page: 1, pageSize: 500 },
    'GET /api/admin/security-posture': posture(),
    ...Object.fromEntries(rows.map((r) => [`PUT /api/parameters/${r.id}`, put(r.id)])),
    ...extra,
  };
}

const show = (user = admin) =>
  render(
    <Providers route="/admin/parameters" user={user}>
      <Parameters />
    </Providers>,
  );

const puts = (fetchMock) => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url, init]) => [String(url), JSON.parse(init.body)]);

afterEach(() => vi.unstubAllGlobals());

describe('Parameters', () => {
  it('groups parameters by area and gives each an editor for its type', async () => {
    mockFetch(routes());
    show();

    const accounting = (await screen.findByRole('heading', { name: 'Accounting' })).closest('section');
    expect(within(accounting).getAllByRole('listitem')).toHaveLength(3);
    expect(within(screen.getByRole('heading', { name: 'General' }).closest('section')).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByRole('heading', { name: 'Fees' })).toBeInTheDocument();

    // The description is the label of the control.
    expect(screen.getByRole('textbox', { name: 'Currency all values are reported in' })).toHaveValue('INR');
    expect(screen.getByRole('switch', { name: 'Let a user approve their own changes (not recommended)' })).not.toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Tax-lot method for new accounts' })).toHaveValue('fifo');
    const days = screen.getByRole('textbox', { name: 'Holding days after which equity and equity fund gains are long term' });
    expect(days).toHaveValue('365');
    expect(days).toHaveAttribute('inputmode', 'numeric');
    expect(screen.getByRole('textbox', { name: 'Smallest fee billed for a period' })).toHaveAttribute('inputmode', 'decimal');
    expect(screen.getByLabelText('No entries are accepted on or before this date')).toHaveAttribute('type', 'date');
  });

  it('saves a changed value when the field loses focus and says so beside the field', async () => {
    const fetchMock = mockFetch(routes());
    show();

    const days = await screen.findByRole('textbox', { name: 'Holding days after which equity and equity fund gains are long term' });
    await userEvent.clear(days);
    await userEvent.type(days, '730');
    expect(puts(fetchMock)).toEqual([]); // nothing is sent while typing
    await userEvent.tab();

    const saved = await screen.findByText('Saved');
    expect(within(saved.closest('li')).getByRole('textbox')).toHaveAccessibleName('Holding days after which equity and equity fund gains are long term');
    expect(puts(fetchMock)).toEqual([['/api/parameters/4', { value: '730' }]]);
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Holding days after which equity and equity fund gains are long term' })).toHaveValue('730'));
  });

  it('saves once on Enter, and not at all when nothing changed', async () => {
    const fetchMock = mockFetch(routes());
    show();

    const currency = await screen.findByRole('textbox', { name: 'Currency all values are reported in' });
    await userEvent.click(currency);
    await userEvent.tab(); // unchanged: no request
    expect(puts(fetchMock)).toEqual([]);

    const fee = screen.getByRole('textbox', { name: 'Smallest fee billed for a period' });
    await userEvent.clear(fee);
    await userEvent.type(fee, '3,000.50{Enter}');
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    await userEvent.tab();
    expect(puts(fetchMock)).toEqual([['/api/parameters/6', { value: '3000.50' }]]);
  });

  it('saves a switch and a choice as soon as they change', async () => {
    const fetchMock = mockFetch(routes());
    show();

    await userEvent.click(await screen.findByRole('switch', { name: 'Let a user approve their own changes (not recommended)' }));
    await waitFor(() => expect(puts(fetchMock)).toEqual([['/api/parameters/2', { value: 'true' }]]));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Let a user approve their own changes (not recommended)' })).toBeChecked());

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Tax-lot method for new accounts' }), 'Lifo');
    await waitFor(() => expect(puts(fetchMock)).toContainEqual(['/api/parameters/3', { value: 'lifo' }]));
  });

  it('shows why a value was not saved, next to the field', async () => {
    mockFetch(routes({ 'PUT /api/parameters/1': [400, { error: { code: 'validation', message: 'Use a three-letter currency code', details: [{ path: 'value', message: 'Not valid' }] } }] }));
    show();

    const currency = await screen.findByRole('textbox', { name: 'Currency all values are reported in' });
    await userEvent.clear(currency);
    await userEvent.type(currency, 'RUPEES{Enter}');

    const item = (await screen.findByText(/Not saved\. Use a three-letter currency code/)).closest('li');
    expect(within(item).getByRole('textbox')).toHaveValue('RUPEES');
    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
  });

  it('asks for a second approver when parameter changes need one, and says the change is waiting', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch(routes({
      'PUT /api/parameters/4': [422, { error: { code: 'needs_second_approval', message: 'Changes to parameters need a second approver', details: [{ path: 'value', message: 'Ask for this change to be approved' }] } }],
      'POST /api/admin/parameters/4/change-request': [202, { pending_approval: true, action_request: { id: 9, status: 'pending' } }],
    }));
    show();
    const days = await screen.findByRole('textbox', { name: /Holding days after which/ });
    await user.clear(days);
    await user.type(days, '730{Enter}');
    const dialog = await screen.findByRole('dialog', { name: 'Ask for this change' });
    const send = within(dialog).getByRole('button', { name: 'Send for approval' });
    expect(send).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/^Reason/), 'New rule from April');
    await user.click(send);
    expect(await screen.findByText('Change sent for approval')).toBeInTheDocument();
    expect(screen.getByText('Waiting for approval: 730')).toBeInTheDocument();
    expect(days).toHaveValue('365'); // the stored value stays until it is approved
    const post = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/change-request'));
    expect(JSON.parse(post[1].body)).toEqual({ value: '730', reason: 'New rule from April' });
    expect(screen.queryByText(/Not saved/)).not.toBeInTheDocument();
  });

  it('is read-only for a user who is not an administrator', async () => {
    const fetchMock = mockFetch(routes());
    show({ id: 7, login: 'ops', name: 'Test operator', roles: ['operations'] });

    expect(await screen.findByRole('textbox', { name: 'Currency all values are reported in' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Let a user approve their own changes (not recommended)' })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Tax-lot method for new accounts' })).toBeDisabled();
    expect(screen.getByText(/Only an administrator can change them/)).toBeInTheDocument();
    expect(puts(fetchMock)).toEqual([]);
  });
});

describe('Parameters: settings that weaken a control', () => {
  const second = { id: 20, category: 'General', key: 'second_approval_required', value: 'true', data_type: 'boolean', options: null, description: 'Sensitive actions wait for a second person to approve (keep this on)' };
  const mfa = { id: 21, category: 'Security', key: 'mfa_required_roles', value: 'admin', data_type: 'text', options: null, description: 'Roles that must use two-step sign-in' };
  const withRows = (list, extra = {}) => ({
    'GET /api/parameters': { rows: list, total: list.length, page: 1, pageSize: 500 },
    'GET /api/admin/security-posture': posture({ production: true }),
    ...Object.fromEntries(list.map((r) => [`PUT /api/parameters/${r.id}`, (url, init) => ({ ...r, value: JSON.parse(init.body).value })])),
    ...extra,
  });

  it('asks before turning off the second approver, saves only when confirmed, and keeps a warning beside it', async () => {
    const fetchMock = mockFetch(withRows([second, mfa]));
    show();
    const name = 'Sensitive actions wait for a second person to approve (keep this on)';
    await userEvent.click(await screen.findByRole('switch', { name }));
    let dialog = screen.getByRole('dialog', { name: 'Turn off the second approver?' });
    expect(dialog).toHaveTextContent('will then be done by one person alone');
    expect(dialog).toHaveTextContent('recorded in the audit log with your name');
    // Changing your mind sends nothing and puts the switch back.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep it on' }));
    expect(puts(fetchMock)).toEqual([]);
    expect(screen.getByRole('switch', { name })).toBeChecked();

    await userEvent.click(screen.getByRole('switch', { name }));
    dialog = screen.getByRole('dialog', { name: 'Turn off the second approver?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn it off' }));
    await waitFor(() => expect(puts(fetchMock)).toEqual([['/api/parameters/20', { value: 'false' }]]));
    expect(await screen.findByText('Off: these actions are done by one person alone. Keeping this on is recommended.')).toBeInTheDocument();
    // Turning it back on needs no question.
    await userEvent.click(screen.getByRole('switch', { name }));
    await waitFor(() => expect(puts(fetchMock)).toContainEqual(['/api/parameters/20', { value: 'true' }]));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('advises against leaving two-step sign-in optional in production, without blocking it', async () => {
    const fetchMock = mockFetch(withRows([second, mfa]));
    show();
    const field = await screen.findByRole('textbox', { name: 'Roles that must use two-step sign-in' });
    await waitFor(() => expect(screen.getByRole('region', { name: 'Security posture' })).toHaveTextContent('Second approver'));
    await userEvent.clear(field);
    await userEvent.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', { name: 'Make two-step sign-in optional for everyone?' });
    expect(dialog).toHaveTextContent('Requiring it at least for admin is recommended. You can still save this.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make it optional' }));
    await waitFor(() => expect(puts(fetchMock)).toEqual([['/api/parameters/21', { value: '' }]]));
    expect(await screen.findByText('No role has to use two-step sign-in. Requiring it at least for admin is recommended in production.')).toBeInTheDocument();
  });

  it('does not ask outside production mode, where two-step sign-in is optional by default', async () => {
    const fetchMock = mockFetch(withRows([mfa], { 'GET /api/admin/security-posture': posture({ production: false }) }));
    show();
    const field = await screen.findByRole('textbox', { name: 'Roles that must use two-step sign-in' });
    await waitFor(() => expect(screen.getByRole('region', { name: 'Security posture' })).toHaveTextContent('Second approver'));
    await userEvent.clear(field);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(puts(fetchMock)).toEqual([['/api/parameters/21', { value: '' }]]));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('Parameters: security posture', () => {
  const list = (extra) => ({ 'GET /api/parameters': { rows, total: rows.length, page: 1, pageSize: 500 }, ...extra });
  const valueOf = (card, label) => within(card).getByText(label).closest('.wc-desc__row').querySelector('dd').textContent;

  it('shows an administrator what is set, with what needs attention said plainly', async () => {
    mockFetch(list({ 'GET /api/admin/security-posture': posture({ production: true, second_approval_required: false }) }));
    show();
    const card = await screen.findByRole('region', { name: 'Security posture' });
    await waitFor(() => expect(card).toHaveTextContent('Second approver'));
    expect(valueOf(card, 'Second approver')).toMatch(/^Off.*done by one person alone/);
    expect(valueOf(card, 'Two-step sign-in required for')).toMatch(/^Nobody.*Requiring it for administrators is recommended/);
    expect(valueOf(card, 'Users without two-step sign-in')).toMatch(/^6 of 6 active users.*2 administrators are among them/);
    expect(valueOf(card, 'Single sign-on')).toBe('Not configured');
    expect(valueOf(card, 'Password sign-in')).toBe('Allowed');
    expect(valueOf(card, 'Data key')).toMatch(/^Not set.*development key is in use/);
    // Read only: nothing in the card can be changed.
    expect(within(card).queryByRole('switch')).not.toBeInTheDocument();
    expect(within(card).queryByRole('textbox')).not.toBeInTheDocument();
    expect(within(card).queryByRole('button')).not.toBeInTheDocument();
  });

  it('reads well when everything is in place', async () => {
    mockFetch(list({
      'GET /api/admin/security-posture': posture({
        production: true, mfa_required_roles: ['admin', 'operations'], sso_configured: true, password_sign_in_allowed: false, data_key_present: true, users_without_mfa: 0, admins_without_mfa: 0,
      }),
    }));
    show();
    const card = await screen.findByRole('region', { name: 'Security posture' });
    await waitFor(() => expect(card).toHaveTextContent('Second approver'));
    expect(valueOf(card, 'Second approver')).toMatch(/^On/);
    expect(valueOf(card, 'Two-step sign-in required for')).toBe('admin, operations');
    expect(valueOf(card, 'Users without two-step sign-in')).toBe('None of 6 active users');
    expect(valueOf(card, 'Single sign-on')).toBe('Configured');
    expect(valueOf(card, 'Password sign-in')).toMatch(/^Administrators only.*single sign-on/);
    expect(valueOf(card, 'Data key')).toMatch(/^Set/);
  });

  it('is not shown to, or asked for by, anyone but an administrator', async () => {
    const fetchMock = mockFetch(list({ 'GET /api/admin/security-posture': posture() }));
    show({ id: 7, login: 'ops', name: 'Test operator', roles: ['operations'] });
    await screen.findByRole('textbox', { name: 'Currency all values are reported in' });
    expect(screen.queryByText('Security posture')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('security-posture'))).toBe(false);
  });

  it('says so when it cannot be loaded and leaves the settings usable', async () => {
    mockFetch(list({ 'GET /api/admin/security-posture': [500, { error: { code: 'internal', message: 'Something went wrong' } }] }));
    show();
    expect(await screen.findByText('The security posture could not be loaded.')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Currency all values are reported in' })).toBeEnabled();
  });
});
