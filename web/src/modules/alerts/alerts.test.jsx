import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { AlertRuleForm } from './AlertRuleForm.jsx';
import { Alerts } from './Alerts.jsx';
import { CONDITIONS, blankCondition, conditionsFor, describeCondition, describeSchedule, missingFields } from './sentence.js';

afterEach(() => vi.unstubAllGlobals());

describe('sentence builder', () => {
  it('reads each condition back in plain language', () => {
    const cases = [
      [{ type: 'position_weight_above', pct: '10' }, 'Tell me when any holding is more than 10% of a portfolio'],
      [{ type: 'position_weight_above', pct: '8', level: 'coverage' }, 'Tell me when any holding is more than 8% of the coverage as a whole'],
      [{ type: 'value_below', amount: '1000000' }, 'Tell me when the value of a portfolio is below 10,00,000.00'],
      [{ type: 'value_above', amount: '25000000', level: 'coverage' }, 'Tell me when the value of the coverage as a whole is above 2,50,00,000.00'],
      [{ type: 'cash_pct_above', pct: '15' }, 'Tell me when cash is more than 15% of a portfolio'],
      [{ type: 'cash_pct_below', pct: '2.5' }, 'Tell me when cash is less than 2.5% of a portfolio'],
      [{ type: 'cash_negative' }, 'Tell me when the cash balance of a portfolio is negative'],
      [{ type: 'unrealized_gain_pct_below', pct: '-10' }, 'Tell me when the unrealized gain on a portfolio is below -10% of cost'],
      [{ type: 'unrealized_gain_pct_above', pct: '50', security_id: 4 }, 'Tell me when the unrealized gain on Alpha Industries in a portfolio is above 50% of cost'],
      [{ type: 'value_change_pct', direction: 'down', pct: '5', days: 30 }, 'Tell me when the value of a portfolio falls more than 5% in 30 days'],
      [{ type: 'value_change_pct', direction: 'up', pct: '5', days: 1 }, 'Tell me when the value of a portfolio rises more than 5% in 1 day'],
      [{ type: 'net_flow_above', direction: 'out', amount: '500000', days: 7 }, 'Tell me when more than 5,00,000.00 is withdrawn from a portfolio in 7 days'],
      [{ type: 'net_flow_above', direction: 'either', amount: '500000', days: 7 }, 'Tell me when more than 5,00,000.00 is added to or withdrawn from a portfolio in 7 days'],
      [{ type: 'price_change_pct', direction: 'either', pct: '7', days: 5 }, 'Tell me when the price of any held security moves more than 7% in 5 days'],
      [{ type: 'price_change_pct', direction: 'down', pct: '7', days: 5, security_id: 4 }, 'Tell me when the price of Alpha Industries falls more than 7% in 5 days'],
      [{ type: 'price_above', security_id: 4, price: '1250.5' }, 'Tell me when the price of Alpha Industries is above 1,250.5'],
      [{ type: 'price_below', security_id: 4, price: '90' }, 'Tell me when the price of Alpha Industries is below 90'],
      [{ type: 'maturity_within_days', days: 30 }, 'Tell me when a debt or deposit holding matures within 30 days'],
      [{ type: 'inception_anniversary_within_days', days: 14 }, "Tell me when an account's inception anniversary is within 14 days"],
      [{ type: 'kyc_status_is', status: 'expired' }, "Tell me when an account's KYC status is expired"],
      [{ type: 'no_activity_days', days: 180 }, 'Tell me when an account has had no transactions for more than 180 days'],
      [{ type: 'lots_turning_long_term_within_days', days: 30 }, 'Tell me when tax lots turn long term within 30 days'],
    ];
    for (const [condition, sentence] of cases) expect(describeCondition(condition, { securityLabel: 'Alpha Industries' }), condition.type).toBe(sentence);
    // Every condition the server knows has a sentence.
    expect(new Set(cases.map(([c]) => c.type)).size).toBe(CONDITIONS.length);
    expect(CONDITIONS).toHaveLength(18);
  });

  it('marks what is still missing and falls back when the security name is unknown', () => {
    expect(describeCondition({ type: 'position_weight_above' })).toBe('Tell me when any holding is more than …% of a portfolio');
    expect(describeCondition({ type: 'value_change_pct', direction: 'down' })).toBe('Tell me when the value of a portfolio falls more than …% in … days');
    expect(describeCondition({ type: 'price_above' })).toBe('Tell me when the price of … is above …');
    expect(describeCondition({ type: 'price_below', security_id: 4, price: '90' })).toBe('Tell me when the price of the chosen security is below 90');
    expect(describeCondition({})).toBe('Choose what to watch for.');
    expect(describeSchedule('weekly', 'North Family')).toBe('Checked once a week across North Family.');
    expect(describeSchedule('daily')).toBe('Checked every day across all clients.');
  });

  it('knows the defaults and required inputs of each condition', () => {
    expect(blankCondition('value_change_pct')).toEqual({ type: 'value_change_pct', direction: 'down', level: 'account' });
    expect(blankCondition('price_change_pct')).toEqual({ type: 'price_change_pct', direction: 'either' });
    expect(missingFields(blankCondition('value_change_pct'))).toEqual(['pct', 'days']);
    expect(missingFields({ type: 'price_change_pct', direction: 'either', pct: '5', days: 3 })).toEqual([]); // the security is optional
    expect(missingFields({ type: 'price_above' })).toEqual(['security_id', 'price']);
    expect(missingFields({})).toEqual(['type']);
    expect(conditionsFor('market').map((c) => c.type)).toEqual(['price_change_pct', 'price_above', 'price_below']);
    expect(conditionsFor('account')).toHaveLength(5);
  });
});

describe('alert rule editor', () => {
  const renderForm = (route = '/alerts/rules/new') => render(
    <Providers route={route}>
      <Routes>
        <Route path="/alerts/rules/new" element={<AlertRuleForm />} />
        <Route path="/alerts/rules/:id" element={<AlertRuleForm />} />
        <Route path="/alerts/rules" element={<p>Rules list</p>} />
      </Routes>
    </Providers>,
  );

  it('builds the condition from dropdowns, reads it back, tests it and saves it', async () => {
    const sent = {};
    mockFetch({
      'POST /api/alert-rules/test': (_url, init) => {
        sent.test = JSON.parse(init.body);
        return { date: '2025-05-15', count: 1, would_fire: [{ account_id: 2, security_id: 5, message: 'Account B (ACB): Beta Mills is 21.05% of the portfolio, above 10.00%.' }] };
      },
      'POST /api/alert-rules': (_url, init) => { sent.save = JSON.parse(init.body); return [201, { id: 3 }]; },
    });
    renderForm();
    const user = userEvent.setup();
    const sentence = screen.getByTestId('alert-sentence');
    expect(sentence).toHaveTextContent('Tell me when any holding is more than …% of a portfolio. Checked every day across All clients.');
    expect(screen.getByRole('button', { name: 'Test now' })).toBeDisabled();

    await user.type(screen.getByLabelText(/^Percent/), '10');
    expect(sentence).toHaveTextContent('Tell me when any holding is more than 10% of a portfolio.');
    await user.selectOptions(screen.getByLabelText('Check'), 'weekly');
    expect(sentence).toHaveTextContent('Checked once a week across All clients.');

    // Another condition swaps the inputs and the sentence.
    await user.selectOptions(screen.getByLabelText('Condition'), 'value_change_pct');
    expect(sentence).toHaveTextContent('Tell me when the value of a portfolio falls more than …% in … days.');
    const kindOf = (name) => within(screen.getByRole('radiogroup', { name: 'Kind of alert' })).getByRole('radio', { name });
    await user.click(kindOf('Account'));
    expect(sentence).toHaveTextContent('Tell me when a debt or deposit holding matures within … days.');
    await user.click(kindOf('Portfolio'));
    await user.selectOptions(screen.getByLabelText('Condition'), 'position_weight_above');
    await user.type(screen.getByLabelText(/^Percent/), '10');

    await user.click(screen.getByRole('button', { name: 'Test now' }));
    expect(await screen.findByRole('heading', { name: '1 alert would fire on 15 May 2025' })).toBeInTheDocument();
    expect(screen.getByText('Account B (ACB): Beta Mills is 21.05% of the portfolio, above 10.00%.')).toBeInTheDocument();
    expect(screen.getByText(/no alerts were stored/)).toBeInTheDocument();
    expect(sent.test.condition).toEqual({ type: 'position_weight_above', level: 'account', pct: '10' });

    // Saving without a name is stopped at the field.
    await user.click(screen.getByRole('button', { name: 'Save alert rule' }));
    expect(await screen.findByText('Give the rule a name.')).toBeInTheDocument();
    expect(sent.save).toBeUndefined();
    await user.type(screen.getByLabelText(/^Name/), 'Concentration');
    await user.click(screen.getByRole('button', { name: 'Save alert rule' }));
    expect(await screen.findByText('Rules list')).toBeInTheDocument();
    expect(sent.save).toEqual({
      name: 'Concentration', kind: 'portfolio', scope_kind: 'firm', scope_id: null, condition: { type: 'position_weight_above', level: 'account', pct: '10' },
      frequency: 'weekly', active: true, notify_email: null, keep_open: false,
      delivery: 'none', cooldown_days: 0, escalate_after_days: null, escalate_to_role: null,
    });
  });

  it('loads an existing rule and shows server validation against the condition fields', async () => {
    mockFetch({
      'GET /api/alert-rules/7': {
        id: 7, name: 'Quiet accounts', kind: 'account', scope_kind: 'family_group', scope_id: 2, scope_label: 'North Family',
        condition: { type: 'no_activity_days', days: 90 }, frequency: 'monthly', active: true, notify_email: null, keep_open: true,
      },
      'PUT /api/alert-rules/7': [400, { error: { code: 'validation', message: 'The alert condition is not complete', details: [{ path: 'condition.days', message: 'Enter a whole number of days from 1 to 3660' }] } }],
    });
    renderForm('/alerts/rules/7');
    expect(await screen.findByRole('heading', { name: 'Quiet accounts' })).toBeInTheDocument();
    expect(screen.getByTestId('alert-sentence')).toHaveTextContent('Tell me when an account has had no transactions for more than 90 days. Checked once a month across North Family.');
    expect(screen.getByRole('button', { name: 'Delete alert rule' })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save alert rule' }));
    expect(await screen.findByText('Enter a whole number of days from 1 to 3660')).toBeInTheDocument();
  });
});

describe('alerts page', () => {
  const event = (o) => ({
    id: 1, alert_rule_id: 10, rule_name: 'Concentration', rule_kind: 'portfolio', triggered_on: '2025-05-15', status: 'open',
    account_id: 2, account_code: 'ACB', security_id: 5, security_name: 'Beta Mills', message: 'Account B (ACB): Beta Mills is 21.05% of the portfolio, above 10.00%.', ...o,
  });
  const rows = [
    event({}),
    event({ id: 2, account_id: 3, account_code: 'ACC', security_id: 4, security_name: 'Alpha Industries', message: 'Account C (ACC): Alpha Industries is 11.88% of the portfolio, above 10.00%.' }),
    event({ id: 3, alert_rule_id: 11, rule_name: 'Maturities', rule_kind: 'account', status: 'acknowledged', account_id: 1, account_code: 'ACA', security_id: 6, security_name: 'Gamma Power 8% 2025', message: 'Account A (ACA): Gamma Power 8% 2025 matures on 1 Jun 2025 (in 17 days).' }),
  ];

  it('groups open alerts by rule and acknowledges one with a note', async () => {
    let list = rows;
    const sent = [];
    mockFetch({
      'GET /api/alerts': () => ({ rows: list, total: list.length, page: 1, pageSize: 500 }),
      'GET /api/alerts/summary': { open: 2, by_kind: { portfolio: 2, market: 0, account: 0 }, acknowledged: 1 },
      'POST /api/alerts/1/acknowledge': (_url, init) => {
        sent.push(JSON.parse(init.body));
        list = rows.map((r) => (r.id === 1 ? { ...r, status: 'acknowledged' } : r));
        return { ...rows[0], status: 'acknowledged' };
      },
    });
    render(<Providers route="/alerts"><Alerts /></Providers>);
    const user = userEvent.setup();

    const group = await screen.findByRole('region', { name: 'Concentration' });
    expect(within(group).getByText('2 alerts')).toBeInTheDocument();
    expect(within(group).getByRole('button', { name: 'Acknowledge all 2' })).toBeInTheDocument();
    const other = screen.getByRole('region', { name: 'Maturities' });
    expect(within(other).getByText('Acknowledged')).toBeInTheDocument();
    expect(within(other).queryByRole('button', { name: /^Acknowledge:/ })).not.toBeInTheDocument(); // already seen: only Close is left
    expect(within(other).getByRole('button', { name: /^Close:/ })).toBeInTheDocument();

    await user.click(within(group).getByRole('button', { name: 'Acknowledge: Account B (ACB): Beta Mills is 21.05% of the portfolio, above 10.00%.' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/stays in this list, marked as seen/)).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText('Note'), 'Fund manager is trimming the position');
    await user.click(within(dialog).getByRole('button', { name: 'Acknowledge alert' }));

    expect(await screen.findByText('Alert acknowledged')).toBeInTheDocument();
    expect(sent).toEqual([{ note: 'Fund manager is trimming the position' }]);
    // The list is read again: one alert of the rule is left unacknowledged, so the bulk button goes.
    expect(await within(screen.getByRole('region', { name: 'Concentration' })).findByText('2 alerts, 1 not yet acknowledged')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Acknowledge all 2' })).not.toBeInTheDocument();
  });

  it('acknowledges every open alert of a rule in one go', async () => {
    const sent = [];
    mockFetch({
      'GET /api/alerts': { rows, total: 3, page: 1, pageSize: 500 },
      'GET /api/alerts/summary': { open: 2, by_kind: { portfolio: 2, market: 0, account: 0 }, acknowledged: 1 },
      'POST /api/alerts/acknowledge': (_url, init) => { sent.push(JSON.parse(init.body)); return { rows: [], acknowledged: 2 }; },
    });
    render(<Providers route="/alerts"><Alerts /></Providers>);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Acknowledge all 2' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Acknowledge 2 alerts' }));
    expect(await screen.findByText('2 alerts acknowledged')).toBeInTheDocument();
    expect(sent).toEqual([{ note: null, ids: [1, 2] }]);
  });

  it('says what to do when nothing is open, and hides the actions from a viewer', async () => {
    mockFetch({ 'GET /api/alerts': { rows: [], total: 0, page: 1, pageSize: 500 }, 'GET /api/alerts/summary': { open: 0, by_kind: {}, acknowledged: 0 } });
    const { unmount } = render(<Providers route="/alerts"><Alerts /></Providers>);
    expect(await screen.findByText('No alerts are open')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open alert rules' })).toHaveAttribute('href', '/alerts/rules');
    unmount();

    mockFetch({ 'GET /api/alerts': { rows, total: 3, page: 1, pageSize: 500 }, 'GET /api/alerts/summary': { open: 2, by_kind: {}, acknowledged: 1 } });
    render(<Providers route="/alerts" user={{ id: 9, login: 'view', name: 'Viewer', roles: ['viewer'] }}><Alerts /></Providers>);
    await screen.findByRole('region', { name: 'Concentration' });
    expect(screen.queryByRole('button', { name: /Acknowledge/ })).not.toBeInTheDocument();
    // Checking alerts is for operations and administrators: the button stays, inert, and says so.
    const check = screen.getByRole('button', { name: 'Check alerts now' });
    expect(check).toHaveAttribute('aria-disabled', 'true');
    expect(check).toHaveAttribute('aria-description', 'Only operations and administrators can do this.');
    await userEvent.click(check);
  });

  it('snoozes an open alert until a date, and brings a snoozed one back from its own tab', async () => {
    const sent = [];
    const snoozed = event({ id: 4, snoozed: true, snoozed_until: '2099-01-31', escalated_at: null });
    mockFetch({
      'GET /api/alerts': (url) => (url.includes('snoozed=1') ? { rows: [snoozed], total: 1, page: 1, pageSize: 500 } : { rows: [event({ escalated_at: '2025-05-18T04:00:00Z', escalated_to_role: 'compliance' })], total: 1, page: 1, pageSize: 500 }),
      'GET /api/alerts/summary': { open: 1, by_kind: { portfolio: 1, market: 0, account: 0 }, acknowledged: 0, snoozed: 1, escalated: 1 },
      'POST /api/alerts/1/snooze': (_url, init) => { sent.push(['snooze', JSON.parse(init.body)]); return event({ snoozed_until: '2099-01-01' }); },
      'POST /api/alerts/4/unsnooze': () => { sent.push(['unsnooze']); return event({ id: 4 }); },
    });
    const fetchMock = globalThis.fetch;
    render(<Providers route="/alerts"><Alerts /></Providers>);
    const user = userEvent.setup();
    const group = await screen.findByRole('region', { name: 'Concentration' });
    // An alert nobody acknowledged in time is marked, and the page says so.
    expect(within(group).getByText('Escalated to compliance')).toBeInTheDocument();
    expect(screen.getByText('1 alert has been escalated')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('snoozed=0'))).toBe(true);

    await user.click(within(group).getByRole('button', { name: /^Snooze:/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/stays open but leaves this list and is not escalated/)).toBeInTheDocument();
    const until = within(dialog).getByLabelText(/^Snooze until/);
    expect(until.value).toMatch(/^\d{4}-\d{2}-\d{2}$/); // a week from today by default
    await user.type(within(dialog).getByLabelText('Note'), 'Client is selling next week');
    await user.click(within(dialog).getByRole('button', { name: 'Snooze alert' }));
    expect(await screen.findByText(/^Alert snoozed until/)).toBeInTheDocument();
    expect(sent[0]).toEqual(['snooze', { until: until.value, note: 'Client is selling next week' }]);

    await user.click(screen.getByRole('tab', { name: /Snoozed/ }));
    expect(await screen.findByText('Snoozed until 31 Jan 2099')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Snooze:/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Bring back:/ }));
    expect(await screen.findByText('Alert is back in the open list')).toBeInTheDocument();
    expect(sent[1]).toEqual(['unsnooze']);
  });

  it('history lists closed alerts with who handled them', async () => {
    const fetch = mockFetch({
      'GET /api/alerts': (url) => (url.includes('status=closed')
        ? { rows: [event({ id: 8, status: 'closed', closed_by_name: 'Test operator', closed_at: '2025-05-16T09:30:00Z', note: 'Position trimmed' })], total: 1, page: 1, pageSize: 50 }
        : { rows: [], total: 0, page: 1, pageSize: 500 }),
      'GET /api/alerts/summary': { open: 0, by_kind: {}, acknowledged: 0 },
    });
    render(<Providers route="/alerts"><Alerts /></Providers>);
    await userEvent.setup().click(screen.getByRole('tab', { name: 'History' }));
    expect(await screen.findByText('Position trimmed')).toBeInTheDocument();
    const handled = screen.getByText('Test operator').closest('td');
    expect(handled).toHaveTextContent('16 May 2025');
    expect(fetch.mock.calls.some(([url]) => String(url).includes('status=closed'))).toBe(true);
  });
});

describe('alert rule form: e-mail, quiet period and escalation', () => {
  const renderForm = (route) => render(
    <Providers route={route}>
      <Routes>
        <Route path="/alerts/rules/:id" element={<AlertRuleForm />} />
        <Route path="/alerts/rules" element={<p>Rules list</p>} />
      </Routes>
    </Providers>,
  );

  it('asks for the days only when a role is chosen, and sends what was set', async () => {
    const sent = {};
    mockFetch({
      'GET /api/alert-rules/7': {
        id: 7, name: 'Quiet accounts', kind: 'account', scope_kind: 'firm', scope_id: null, scope_label: 'All clients',
        condition: { type: 'no_activity_days', days: 90 }, frequency: 'monthly', active: true, notify_email: 'desk@firm.example', keep_open: true,
        delivery: 'digest', cooldown_days: 5, escalate_after_days: null, escalate_to_role: null,
      },
      'PUT /api/alert-rules/7': (_url, init) => {
        sent.save = JSON.parse(init.body);
        return [400, { error: { code: 'validation', message: 'Alerts can only be e-mailed to a user of this system', details: [{ path: 'notify_email', message: 'Not the e-mail address of an active user' }] } }];
      },
    });
    renderForm('/alerts/rules/7');
    const user = userEvent.setup();
    expect(await screen.findByRole('heading', { name: 'Quiet accounts' })).toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toHaveValue('digest');
    expect(screen.getByLabelText(/^Quiet period/)).toHaveValue('5');
    expect(screen.queryByLabelText(/^Escalate after/)).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText(/^Escalate to/), 'compliance');
    const after = screen.getByLabelText(/^Escalate after/);
    expect(after).toHaveValue('2');
    await user.clear(after);
    await user.type(after, '3');
    await user.selectOptions(screen.getByLabelText('Email'), 'immediate');
    await user.click(screen.getByRole('button', { name: 'Save alert rule' }));
    expect(await screen.findByText('Not the e-mail address of an active user')).toBeInTheDocument();
    expect(sent.save).toMatchObject({ delivery: 'immediate', notify_email: 'desk@firm.example', cooldown_days: 5, escalate_after_days: 3, escalate_to_role: 'compliance' });
  });
});
