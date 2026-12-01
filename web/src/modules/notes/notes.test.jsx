import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { getAccountTabs } from '../clients/accountTabs.js';
import './index.jsx';
import { NotesPanel } from './NotesPanel.jsx';
import { Tasks, dueParams } from './Tasks.jsx';

afterEach(() => vi.unstubAllGlobals());

const task = (o) => ({ id: 1, title: 'Send the quarterly statement', detail: null, due_date: '2099-05-20', status: 'open', assigned_to: 7, assigned_to_name: 'Test operator', entity_kind: 'account', entity_id: 5, entity_label: 'AC005 - Sample growth account', ...o });

describe('Tasks page', () => {
  it('adds a task from the quick-add row and shows it', async () => {
    let rows = [task({})];
    const posted = [];
    const fetch = mockFetch({
      'GET /api/tasks': () => ({ rows, total: rows.length, page: 1, pageSize: 200 }),
      'POST /api/tasks': (_url, init) => {
        const body = JSON.parse(init.body);
        posted.push(body);
        rows = [...rows, task({ id: 2, title: body.title, due_date: body.due_date, entity_kind: 'none', entity_id: null, entity_label: null })];
        return [201, rows[1]];
      },
    });
    render(<Providers route="/tasks"><Tasks /></Providers>);
    const user = userEvent.setup();
    expect(await screen.findByText('Send the quarterly statement')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'AC005 - Sample growth account' })).toHaveAttribute('href', '/clients/accounts/5');
    expect(screen.getByText('Due 20 May 2099')).toBeInTheDocument();
    expect(String(fetch.mock.calls[0][0])).toBe('/api/tasks?mine=1&status=open&pageSize=200');

    const add = screen.getByRole('button', { name: 'Add task' });
    expect(add).toBeDisabled();
    await user.type(screen.getByRole('textbox', { name: 'Add a task' }), '  Collect the KYC papers ');
    await user.type(screen.getByLabelText('Due date'), '2099-06-10');
    await user.click(add);
    expect(await screen.findByText('Task added')).toBeInTheDocument();
    expect(posted).toEqual([{ title: 'Collect the KYC papers', due_date: '2099-06-10', entity_kind: 'none', entity_id: null }]);
    expect(await screen.findByText('Collect the KYC papers')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Add a task' })).toHaveValue('');
  });

  it('ticks a task to complete it and unticks to reopen', async () => {
    let rows = [task({}), task({ id: 3, title: 'Old chase', due_date: '2020-01-01' })];
    const calls = [];
    mockFetch({
      'GET /api/tasks': () => ({ rows, total: rows.length, page: 1, pageSize: 200 }),
      'POST /api/tasks/1/complete': () => { calls.push('complete'); rows = rows.map((r) => (r.id === 1 ? { ...r, status: 'done' } : r)); return rows[0]; },
      'POST /api/tasks/1/reopen': () => { calls.push('reopen'); rows = rows.map((r) => (r.id === 1 ? { ...r, status: 'open' } : r)); return rows[0]; },
    });
    render(<Providers route="/tasks"><Tasks /></Providers>);
    const user = userEvent.setup();
    expect(await screen.findByText('Was due 1 Jan 2020')).toHaveClass('notes-due--late');
    expect(screen.getByText('Due 20 May 2099')).not.toHaveClass('notes-due--late');
    await user.click(screen.getByRole('checkbox', { name: 'Mark "Send the quarterly statement" as done' }));
    expect(await screen.findByText('Task completed')).toBeInTheDocument();
    const done = await screen.findByRole('checkbox', { name: 'Reopen "Send the quarterly statement"' });
    expect(done).toBeChecked();
    await user.click(done);
    expect(await screen.findByText('Task reopened')).toBeInTheDocument();
    expect(calls).toEqual(['complete', 'reopen']);
  });

  it('switches between my tasks and all tasks, and filters by status and due date', async () => {
    const fetch = mockFetch({ 'GET /api/tasks': { rows: [task({})], total: 1, page: 1, pageSize: 200 } });
    render(<Providers route="/tasks"><Tasks /></Providers>);
    const user = userEvent.setup();
    await screen.findByText('Send the quarterly statement');
    expect(screen.queryByText('Test operator')).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'All tasks' }));
    expect(await screen.findByText('Test operator')).toBeInTheDocument(); // the assignee is shown when looking at everyone's
    await user.click(within(screen.getByRole('radiogroup', { name: 'Filter by status' })).getByRole('radio', { name: 'Done' }));
    await user.click(screen.getByRole('button', { name: 'Filter by due date' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Today or earlier' }));
    await screen.findByText('Send the quarterly statement');
    const last = String(fetch.mock.calls.at(-1)[0]);
    expect(last).toMatch(/^\/api\/tasks\?status=done&due_before=\d{4}-\d{2}-\d{2}&pageSize=200$/);
  });

  it('turns a due filter into a date', () => {
    expect(dueParams('overdue', '2026-03-12')).toEqual({ due_before: '2026-03-11' });
    expect(dueParams('today', '2026-03-12')).toEqual({ due_before: '2026-03-12' });
    expect(dueParams('week', '2026-02-26')).toEqual({ due_before: '2026-03-05' });
    expect(dueParams('month', '2026-03-12')).toEqual({ due_before: '2026-04-11' });
    expect(dueParams('', '2026-03-12')).toEqual({});
  });
});

describe('NotesPanel', () => {
  const note = (o) => ({ id: 1, entity_kind: 'account', entity_id: 5, body: 'Prefers a call before any large sale.', pinned: false, created_by_name: 'Test operator', created_at: '2025-05-15T09:00:00Z', ...o });

  it('lists notes and tasks of the record and adds a note', async () => {
    let notes = [note({ id: 2, body: 'Risk profile reviewed.', pinned: true }), note({})];
    const sent = [];
    const fetch = mockFetch({
      'GET /api/notes': () => ({ rows: notes, total: notes.length }),
      'GET /api/tasks': { rows: [task({})], total: 1 },
      'POST /api/notes': (_url, init) => {
        const body = JSON.parse(init.body);
        sent.push(body);
        notes = [...notes, note({ id: 3, body: body.body })];
        return [201, notes[2]];
      },
    });
    render(<Providers><NotesPanel entityKind="account" entityId={5} /></Providers>);
    const user = userEvent.setup();
    expect(await screen.findByText('Prefers a call before any large sale.')).toBeInTheDocument();
    expect(screen.getByText('Risk profile reviewed.').closest('li')).toHaveTextContent('Pinned');
    expect(screen.getAllByRole('button', { name: 'Delete note' })).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Unpin note' })).toBeInTheDocument();
    expect(await screen.findByText('Send the quarterly statement')).toBeInTheDocument();
    const urls = fetch.mock.calls.map(([url]) => String(url));
    expect(urls).toContain('/api/notes?entity_kind=account&entity_id=5');
    expect(urls).toContain('/api/tasks?entity_kind=account&entity_id=5&status=open');

    await user.type(screen.getByRole('textbox', { name: 'New note' }), 'Annual review booked for June.');
    await user.click(screen.getByRole('button', { name: 'Add note' }));
    expect(await screen.findByText('Note added')).toBeInTheDocument();
    expect(sent).toEqual([{ entity_kind: 'account', entity_id: 5, body: 'Annual review booked for June.' }]);
    expect(await screen.findByText('Annual review booked for June.')).toBeInTheDocument();
  });

  it('a viewer reads but cannot write', async () => {
    mockFetch({ 'GET /api/notes': { rows: [note({})], total: 1 }, 'GET /api/tasks': { rows: [], total: 0 } });
    render(<Providers user={{ id: 9, login: 'view', name: 'Viewer', roles: ['viewer'] }}><NotesPanel entityKind="account" entityId={5} /></Providers>);
    expect(await screen.findByText('Prefers a call before any large sale.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add note' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delete|Pin/ })).not.toBeInTheDocument();
    expect(screen.getByText('No open tasks for this record.')).toBeInTheDocument();
  });

  it('registers a "Notes and tasks" tab on the account page', () => {
    const tab = getAccountTabs().find((t) => t.key === 'notes');
    expect(tab).toMatchObject({ label: 'Notes and tasks', order: 300 });
    mockFetch({ 'GET /api/notes': { rows: [], total: 0 }, 'GET /api/tasks': { rows: [], total: 0 } });
    render(<Providers>{tab.render({ account: { id: 5 } })}</Providers>);
    expect(within(screen.getByRole('heading', { name: 'Notes' }).closest('section')).getByRole('textbox', { name: 'New note' })).toBeInTheDocument();
  });
});
