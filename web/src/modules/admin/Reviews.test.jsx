import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { AccessReview } from './AccessReview.jsx';
import { AuditLog } from './AuditLog.jsx';
import { ParameterHistory } from './ParameterHistory.jsx';
import { Retention } from './Retention.jsx';

const admin = { id: 1, login: 'admin', name: 'Test admin', roles: ['admin'] };
const compliance = { id: 2, login: 'comp', name: 'Test compliance', roles: ['compliance'] };

const review = {
  as_of: '2025-04-08', dormant_days: 90, totals: { accounts: 40, owners: 30, family_groups: 12 },
  rows: [
    { id: 1, login: 'admin', name: 'Test admin', email: null, roles: ['admin'], active: true, locked: false, two_step: true, last_login_at: '2025-04-08T04:00:00Z', days_since_login: 0, dormant: false, rules: [], all_clients: true, accounts: 40, owners: 30, family_groups: 12 },
    { id: 5, login: 'rm.one', name: 'RM One', email: null, roles: ['relationship_manager'], active: true, locked: false, two_step: false, last_login_at: null, days_since_login: 200, dormant: true, rules: [{ scope_kind: 'family_group', scope_id: 3, label: 'Family One' }], all_clients: false, accounts: 4, owners: 2, family_groups: 1 },
  ],
};
const dormant = { days: 90, rows: [{ id: 5, login: 'rm.one', name: 'RM One', email: null, roles: ['relationship_manager'], last_login_at: null, created_at: '2024-09-01T00:00:00Z', days_since_login: 200 }] };

const posts = (fetchMock, path) => fetchMock.mock.calls.filter(([url, init]) => init?.method === 'POST' && String(url).endsWith(path)).map(([, init]) => JSON.parse(init.body));
const gets = (fetchMock, path) => fetchMock.mock.calls.filter(([url, init]) => (!init?.method || init.method === 'GET') && String(url).split('?')[0].endsWith(path)).map(([url]) => String(url));
const show = (page, user = admin) => render(<Providers user={user}>{page}</Providers>);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AccessReview', () => {
  it('shows what each user reaches and marks users who see every client', async () => {
    mockFetch({ 'GET /api/admin/access-review': review });
    show(<AccessReview />);
    const rm = (await screen.findByText('RM One')).closest('tr');
    expect(within(rm).getByText('Family One')).toBeInTheDocument();
    expect(within(rm).getByText('Dormant')).toBeInTheDocument();
    expect(within(rm).getByText('Never')).toBeInTheDocument();
    expect(within(rm).getByText('4')).toBeInTheDocument();
    expect(within(rm).getByText('Off')).toBeInTheDocument();
    const everyone = screen.getByText('Test admin').closest('tr');
    expect(within(everyone).getByText('Every client')).toBeInTheDocument();
    expect(within(everyone).getByText('On')).toBeInTheDocument();
    expect(screen.getByText(/2 users\. The firm has 40 accounts/)).toBeInTheDocument();
  });

  it('adds an access rule to the chosen users and reports who was narrowed or skipped', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/admin/access-review': review,
      'GET /api/family-groups': [{ id: 3, label: 'Family One' }],
      'POST /api/admin/users/scopes/bulk': { changed: [{ id: 1, login: 'admin' }], unchanged: [{ id: 5, login: 'rm.one' }], skipped: [{ id: 9, login: 'gone', reason: 'This user does not exist' }], newly_limited: [{ id: 1, login: 'admin' }], now_unrestricted: [] },
    });
    show(<AccessReview />);
    await screen.findByText('RM One');
    for (const box of screen.getAllByRole('checkbox').slice(1)) await user.click(box);
    await user.click(screen.getByRole('button', { name: 'Add or remove an access rule' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Access rule for 2 users')).toBeInTheDocument();
    const apply = within(dialog).getByRole('button', { name: 'Add the rule' });
    expect(apply).toBeDisabled();
    await user.click(within(dialog).getByRole('combobox', { name: /Which family group/ }));
    await user.click(await screen.findByRole('option', { name: /Family One/ }));
    await user.click(apply);
    expect(await within(dialog).findByText('1 user changed, 1 already had the rule.')).toBeInTheDocument();
    expect(within(dialog).getByText(/admin saw every client before and sees only what this rule covers now/)).toBeInTheDocument();
    expect(within(dialog).getByText('gone: This user does not exist')).toBeInTheDocument();
    expect(posts(fetchMock, '/admin/users/scopes/bulk')).toEqual([{ user_ids: [1, 5], action: 'add', scope_kind: 'family_group', scope_id: 3 }]);
  });

  it('removing a rule asks before opening every client to a user', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/admin/access-review': review,
      'POST /api/admin/users/scopes/bulk': { changed: [], unchanged: [], skipped: [], newly_limited: [], now_unrestricted: [] },
    });
    show(<AccessReview />);
    await screen.findByText('RM One');
    await user.click(screen.getAllByRole('checkbox')[2]);
    await user.click(screen.getByRole('button', { name: 'Add or remove an access rule' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'Remove a rule' }));
    await user.selectOptions(within(dialog).getByLabelText('Covers'), 'Whole firm');
    expect(within(dialog).getByLabelText(/Also remove it where it is a user's only rule/)).not.toBeChecked();
    await user.click(within(dialog).getByRole('button', { name: 'Remove the rule' }));
    await waitFor(() => expect(posts(fetchMock, '/admin/users/scopes/bulk')).toEqual([{ user_ids: [5], action: 'remove', scope_kind: 'firm', scope_id: null }]));
  });

  it('lists dormant users and deactivates the chosen ones with a reason', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/admin/access-review': review,
      'GET /api/admin/dormant-users': dormant,
      'POST /api/admin/users/deactivate': { deactivated: [{ id: 5, login: 'rm.one' }], skipped: [] },
    });
    show(<AccessReview />);
    await user.click(await screen.findByRole('tab', { name: 'Dormant users' }));
    const row = (await screen.findByText('RM One')).closest('tr');
    expect(within(row).getByText('200')).toBeInTheDocument();
    expect(within(row).getByText(/Never \(created 1 Sept? 2024\)/)).toBeInTheDocument();
    await user.click(within(row).getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Deactivate' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Deactivate 1 user')).toBeInTheDocument();
    const confirm = within(dialog).getByRole('button', { name: 'Deactivate' });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Reason/), 'No sign-in for 90 days');
    await user.click(confirm);
    expect(await screen.findByText('1 user deactivated.')).toBeInTheDocument();
    expect(posts(fetchMock, '/admin/users/deactivate')).toEqual([{ user_ids: [5], reason: 'No sign-in for 90 days' }]);
  });

  it('compliance reads the review without the bulk actions or the dormant tab', async () => {
    mockFetch({ 'GET /api/admin/access-review': review });
    show(<AccessReview />, compliance);
    await screen.findByText('RM One');
    expect(screen.queryByRole('tab', { name: 'Dormant users' })).not.toBeInTheDocument();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeInTheDocument();
  });
});

describe('ParameterHistory', () => {
  it('shows the old and the new value, and searches', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/admin/users/lookup': [],
      'GET /api/admin/parameter-history': { rows: [
        { id: 9, at: '2025-04-08T05:00:00Z', user_name: 'Test admin', user_login: 'admin', parameter_id: 4, key: 'allow_self_approval', category: 'General', description: 'Let a user approve their own changes', data_type: 'boolean', old_value: 'false', new_value: 'true' },
        { id: 8, at: '2025-04-07T05:00:00Z', user_name: null, user_login: null, parameter_id: 6, key: 'report_footer', category: 'Reports', description: null, data_type: 'text', old_value: null, new_value: 'Sample footer' },
      ], total: 2, page: 1, pageSize: 50 },
    });
    show(<ParameterHistory />);
    const row = (await screen.findByText('allow_self_approval')).closest('tr');
    expect(within(row).getByLabelText('From false to true')).toBeInTheDocument();
    expect(within(row).getByText('Test admin')).toBeInTheDocument();
    const other = screen.getByText('report_footer').closest('tr');
    expect(within(other).getByText('empty')).toBeInTheDocument();
    expect(within(other).getByText('System')).toBeInTheDocument();
    await user.type(screen.getByRole('searchbox', { name: 'Search parameters' }), 'approval');
    await waitFor(() => expect(gets(fetchMock, '/admin/parameter-history').at(-1)).toContain('q=approval'));
  });
});

describe('Retention', () => {
  it('says what is past its period and that nothing is deleted', async () => {
    mockFetch({ 'GET /api/admin/retention': { as_of: '2025-04-08', rows: [
      { key: 'retention_job_run_days', label: 'Job history', days: 30, keep_forever: false, cutoff: '2025-03-09', total: 1200, older: 800, oldest: '2024-01-05T00:00:00Z' },
      { key: 'retention_audit_log_days', label: 'Audit log entries', days: 0, keep_forever: true, cutoff: null, total: 150000, older: 0, oldest: '2023-04-01T00:00:00Z' },
    ] } });
    show(<Retention />);
    const jobs = (await screen.findByText('Job history')).closest('tr');
    expect(within(jobs).getByText('30 days')).toBeInTheDocument();
    expect(within(jobs).getByText('9 Mar 2025')).toBeInTheDocument();
    expect(within(jobs).getByText('800')).toBeInTheDocument();
    const audit = screen.getByText('Audit log entries').closest('tr');
    expect(within(audit).getByText('For good')).toBeInTheDocument();
    expect(within(audit).getByText('1,50,000')).toBeInTheDocument();
    expect(screen.getByText(/does not delete any of these records/)).toBeInTheDocument();
  });
});

describe('AuditLog: record number and export', () => {
  it('filters by record number and exports with the filters of the screen', async () => {
    const user = userEvent.setup();
    const created = [];
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => { created.push(1); return 'blob:x'; }), revokeObjectURL: vi.fn() }));
    const fetchMock = mockFetch({
      'GET /api/admin/audit-log': { rows: [], total: 0, page: 1, pageSize: 50 },
      'GET /api/admin/audit-log/entities': ['broker'],
      'GET /api/admin/audit-log/actions': ['create'],
      'GET /api/admin/users/lookup': [],
      'GET /api/meta/resources': [],
      'GET /api/admin/audit-log.csv': 'When,User\n',
    });
    show(<AuditLog />);
    await user.click(await screen.findByRole('button', { name: 'Filter by record number' }));
    await user.type(screen.getByLabelText('Record number'), '77');
    await waitFor(() => expect(gets(fetchMock, '/admin/audit-log').at(-1)).toContain('entity_id=77'));
    await user.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(gets(fetchMock, '/admin/audit-log.csv')).toHaveLength(1));
    expect(gets(fetchMock, '/admin/audit-log.csv')[0]).toMatch(/entity_id=77$/);
  });
});
