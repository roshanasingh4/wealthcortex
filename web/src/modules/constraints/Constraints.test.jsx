import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { Constraints, decisionBody } from './Constraints.jsx';
import { groupDigits, ruleSentence, trimNumber } from './sentence.js';

afterEach(() => vi.unstubAllGlobals());

const compliance = { id: 3, login: 'cmp', name: 'Test compliance', roles: ['compliance'] };
const rule = {
  id: 4, scope_kind: 'strategy', scope_id: 2, scope_label: 'Core Equity', kind: 'max_security_pct', target_kind: 'none', target_id: null, target_text: null, target_label: null,
  limit_value: '10.000000', limit_unit: 'pct', severity: 'error', valid_from: null, valid_to: null, note: null, active: true, approval_status: 'approved',
  sentence: 'Accounts in Core Equity may hold at most 10% in any one security',
};

describe('ruleSentence', () => {
  it('restates each kind of rule in plain words', () => {
    expect(ruleSentence(rule)).toBe('Accounts in Core Equity may hold at most 10% in any one security');
    expect(ruleSentence({ scope_kind: 'firm', kind: 'min_cash_amount', limit_value: '150000' })).toBe('Every account must keep at least 1,50,000 in cash');
    expect(ruleSentence({ scope_kind: 'firm', kind: 'no_buy', target_kind: 'sector', target_text: 'Tobacco' })).toBe('Every account may not buy securities in the Tobacco sector');
    expect(ruleSentence({ scope_kind: 'account', scope_label: 'AC01 - Sample', kind: 'freeze_quantity', target_kind: 'security', target_label: 'Alpha Industries', limit_value: '500' }))
      .toBe('Account AC01 - Sample must keep 500 units of Alpha Industries; they are frozen and may not be sold');
    expect(ruleSentence({ scope_kind: 'firm', kind: 'max_positions', limit_value: '25', severity: 'warning' })).toBe('Every account may hold at most 25 positions (warning only)');
    expect(ruleSentence({ scope_kind: 'firm', kind: 'max_sector_pct', limit_value: '' })).toBe('Every account may hold at most …% in any one sector');
  });

  it('formats numbers from their digits', () => {
    expect(trimNumber('10.000000')).toBe('10');
    expect(trimNumber('12.50')).toBe('12.5');
    expect(groupDigits('12345678.5')).toBe('1,23,45,678.5');
    expect(groupDigits('999')).toBe('999');
  });
});

describe('Constraints', () => {
  it('lists rules by their sentence and previews the sentence while a rule is edited', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/constraints/rules': { rows: [rule], total: 1 },
      'POST /api/constraint-rules': [201, { id: 9 }],
    });
    render(<Providers route="/constraints" user={compliance}><Constraints tab="rules" /></Providers>);
    expect(await screen.findByText('Accounts in Core Equity may hold at most 10% in any one security')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'New rule' }));
    const dialog = await screen.findByRole('dialog');
    const sentence = within(dialog).getByTestId('rule-sentence');
    expect(sentence).toHaveTextContent('Every account may hold at most …% in any one security');

    await user.type(within(dialog).getByLabelText(/^Limit \(percent\)/), '12.5');
    expect(sentence).toHaveTextContent('Every account may hold at most 12.5% in any one security');

    await user.selectOptions(within(dialog).getByLabelText(/^Rule/), 'min_cash_amount');
    expect(within(dialog).getByLabelText(/^Limit \(amount\)/)).toBeInTheDocument();
    await user.clear(within(dialog).getByLabelText(/^Limit \(amount\)/));
    await user.type(within(dialog).getByLabelText(/^Limit \(amount\)/), '250000');
    expect(sentence).toHaveTextContent('Every account must keep at least 2,50,000 in cash');

    await user.selectOptions(within(dialog).getByLabelText('When broken'), 'warning');
    expect(sentence).toHaveTextContent('Every account must keep at least 2,50,000 in cash (warning only)');

    await user.selectOptions(within(dialog).getByLabelText(/^Rule/), 'no_buy');
    expect(within(dialog).queryByLabelText(/^Limit/)).not.toBeInTheDocument();
    await user.selectOptions(within(dialog).getByLabelText('Target'), 'sector');
    await user.type(within(dialog).getByLabelText(/^Sector/), 'Tobacco');
    expect(sentence).toHaveTextContent('Every account may not buy securities in the Tobacco sector (warning only)');

    await user.click(within(dialog).getByRole('button', { name: 'Save rule' }));
    expect(await screen.findByText('Rule created. It is waiting for approval')).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(post[1].body)).toMatchObject({ scope_kind: 'firm', scope_id: null, kind: 'no_buy', target_kind: 'sector', target_text: 'Tobacco', target_id: null, limit_value: null, severity: 'warning', active: true });
  });

  it('shows breaches with approve and resolve, and requires a note', async () => {
    const user = userEvent.setup();
    const breach = { id: 7, date: '2026-03-31', account_id: 1, account_code: 'AC01', account_name: 'Sample', status: 'open', context: 'post_trade', sentence: rule.sentence, message: 'Alpha Industries is 15% of the portfolio; the limit is 10%', note: null };
    const fetchMock = mockFetch({
      'GET /api/constraints/breaches': { rows: [breach], total: 1, page: 1, pageSize: 50 },
      'POST /api/constraints/breaches/7/approve': { ...breach, status: 'approved' },
      'POST /api/constraints/review': { date: '2026-03-31', accounts: 12, opened: 1, updated: 2, resolved: 3 },
    });
    render(<Providers route="/constraints/breaches" user={compliance}><Constraints tab="breaches" /></Providers>);
    expect(await screen.findByText('Alpha Industries is 15% of the portfolio; the limit is 10%')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^Approve the breach on / }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Approve exception' });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/^Note/), 'Client instruction on file');
    await user.click(confirm);
    expect(await screen.findByText('Breach approved as an exception')).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([url, init]) => init?.method === 'POST' && String(url).includes('/approve'));
    expect(JSON.parse(post[1].body)).toEqual({ note: 'Client instruction on file' });

    await user.click(screen.getByRole('button', { name: 'Run review' }));
    expect(await screen.findByText(/12 accounts checked, 1 opened, 2 still in breach, 3 resolved/)).toBeInTheDocument();
  });

  it('sends a reason and an end date with a decision only when they are given', () => {
    expect(decisionBody('approve', { note: ' Client asked ', reason_code: '', approved_until: '' })).toEqual({ note: 'Client asked' });
    expect(decisionBody('approve', { note: 'x', reason_code: 'client_instruction', approved_until: '2026-06-30' })).toEqual({ note: 'x', reason_code: 'client_instruction', approved_until: '2026-06-30' });
    expect(decisionBody('resolve', { note: 'x', reason_code: 'market_movement', approved_until: '2026-06-30' })).toEqual({ note: 'x', reason_code: 'market_movement' });
  });

  it('shows the ageing, how a breach arose, its cure date and its history, and filters overdue ones', async () => {
    const user = userEvent.setup();
    const breach = {
      id: 8, date: '2026-04-30', first_date: '2026-03-31', days_open: 30, cause: 'market', cure_by: '2026-04-15', overdue: true, limit_unit: 'pct',
      account_id: 1, account_code: 'AC01', account_name: 'Sample', status: 'open', context: 'post_trade', sentence: rule.sentence, message: 'Alpha Industries is 15% of the portfolio; the limit is 10%', note: null,
    };
    const fetchMock = mockFetch({
      'GET /api/constraints/breaches/ageing': { open: 3, approved: 1, overdue: 1, due_soon: 2, by_cause: { trade: 1, market: 2 }, by_age: { '0-7': 1, '8-30': 1, '31-90': 1, '90+': 0 } },
      'GET /api/constraints/breaches/reasons': [{ code: 'client_instruction', name: 'Client instruction' }],
      'GET /api/constraints/breaches/8/history': {
        breach: { ...breach },
        events: [
          { id: 1, date: '2026-03-31', event: 'opened', actual: '12.000000', limit_value: '10.000000', note: null, by_name: null },
          { id: 2, date: '2026-04-30', event: 'worsened', actual: '15.000000', limit_value: '10.000000', note: null, by_name: null },
        ],
      },
      'GET /api/constraints/breaches': { rows: [breach], total: 1, page: 1, pageSize: 50 },
      'POST /api/constraints/breaches/8/approve': { ...breach, status: 'approved' },
    });
    render(<Providers route="/constraints/breaches" user={compliance}><Constraints tab="breaches" /></Providers>);
    expect(await screen.findByText('2 due within 7 days')).toBeInTheDocument();
    expect(screen.getByText('1 after a trade, 2 from market movement')).toBeInTheDocument();
    const row = (await screen.findByText('Alpha Industries is 15% of the portfolio; the limit is 10%')).closest('tr');
    expect(within(row).getByText(/Market movement · 30 days open/)).toBeInTheDocument();
    expect(within(row).getByText(/Overdue since/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Past cure date' }));
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/constraints/breaches?') && String(url).includes('overdue=1'))).toBe(true);

    const again = (await screen.findByText('Alpha Industries is 15% of the portfolio; the limit is 10%')).closest('tr');
    await user.click(within(again).getByRole('button', { name: 'History of the breach on AC01' }));
    const history = await screen.findByRole('dialog', { name: 'Breach history' });
    expect(await within(history).findByText('Got worse')).toBeInTheDocument();
    expect(within(history).getByText('Measured 15.00% against a limit of 10.00%')).toBeInTheDocument();
    await user.click(within(history).getByRole('button', { name: 'Close' }));

    await user.click(within(again).getByRole('button', { name: /^Approve the breach on / }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve as an exception' });
    await user.selectOptions(await within(dialog).findByLabelText('Reason'), 'client_instruction');
    await user.type(within(dialog).getByLabelText(/^Exception runs until/), '2026-06-30');
    await user.type(within(dialog).getByLabelText(/^Note/), 'Holding until the lock-in ends');
    await user.click(within(dialog).getByRole('button', { name: 'Approve exception' }));
    await screen.findByText('Breach approved as an exception');
    const post = fetchMock.mock.calls.find(([url, init]) => init?.method === 'POST' && String(url).includes('/approve'));
    expect(JSON.parse(post[1].body)).toEqual({ note: 'Holding until the lock-in ends', reason_code: 'client_instruction', approved_until: '2026-06-30' });
  });

  it('hides write actions from a viewer', async () => {
    mockFetch({ 'GET /api/constraints/rules': { rows: [rule], total: 1 } });
    render(<Providers route="/constraints" user={{ id: 9, login: 'v', name: 'Viewer', roles: ['viewer'] }}><Constraints tab="rules" /></Providers>);
    expect(await screen.findByText(rule.sentence)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New rule' })).not.toBeInTheDocument();
  });
});
