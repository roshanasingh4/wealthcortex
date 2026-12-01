import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { today } from '../../lib/format.js';
import { Button, DateInput, Dialog, ErrorState, Field, FormGrid, PageHeader, RefPicker, Select, Spinner, Tabs, Textarea, TextInput, Toolbar, useToast } from '../../ui';
import { NOTE_ROLES } from './NotesPanel.jsx';
import { TaskList, TaskQuickAdd } from './TaskList.jsx';
import './notes.css';

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const STATUSES = [{ value: 'open', label: 'Open' }, { value: 'done', label: 'Done' }, { value: 'all', label: 'Open and done' }];
const DUE = [
  { value: 'overdue', label: 'Overdue' },
  { value: 'today', label: 'Due today or earlier' },
  { value: 'week', label: 'Due in the next 7 days' },
  { value: 'month', label: 'Due in the next 30 days' },
];

/** The query for a due filter. `due_before` is inclusive on the server. */
export function dueParams(due, now = today()) {
  switch (due) {
    case 'overdue': return { due_before: addDays(now, -1) };
    case 'today': return { due_before: now };
    case 'week': return { due_before: addDays(now, 7) };
    case 'month': return { due_before: addDays(now, 30) };
    default: return {};
  }
}

function TaskDialog({ task, onClose }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [v, setV] = useState({ title: task.title, detail: task.detail || '', due_date: task.due_date || '', assigned_to: task.assigned_to });
  const [errors, setErrors] = useState({});
  const done = () => {
    queryClient.invalidateQueries({ queryKey: ['tasks'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    onClose();
  };
  const save = useMutation({
    mutationFn: () => api.put(`/tasks/${task.id}`, { ...v, title: v.title.trim() }),
    onSuccess: () => {
      toast.success('Task saved');
      done();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/tasks/${task.id}`),
    onSuccess: () => {
      toast.success('Task deleted');
      done();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title="Edit task"
      size="md"
      footer={
        <>
          <Button variant="danger" busy={remove.isPending} onClick={() => remove.mutate()}>
            Delete task
          </Button>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={save.isPending} onClick={() => save.mutate()}>
            Save task
          </Button>
        </>
      }
    >
      <FormGrid columns={2}>
        <Field label="Task" required span="full" error={errors.title}>
          <TextInput value={v.title} onChange={(title) => setV({ ...v, title })} />
        </Field>
        <Field label="Due date" error={errors.due_date}>
          <DateInput value={v.due_date} onChange={(due_date) => setV({ ...v, due_date })} />
        </Field>
        <Field label="Assigned to" error={errors.assigned_to}>
          <RefPicker resource="tasks/assignees" value={v.assigned_to} label={task.assigned_to_name} clearable={false} onChange={(assigned_to) => setV({ ...v, assigned_to })} />
        </Field>
        <Field label="Detail" span="full" error={errors.detail}>
          <Textarea rows={4} value={v.detail} onChange={(detail) => setV({ ...v, detail })} />
        </Field>
      </FormGrid>
    </Dialog>
  );
}

/** My tasks and everyone's, with status and due-date filters. */
export function Tasks() {
  const { user } = useAuth();
  const canWrite = hasRole(user, ...NOTE_ROLES);
  const [tab, setTab] = useState('mine');
  const [status, setStatus] = useState('open');
  const [due, setDue] = useState('');
  const [editing, setEditing] = useState(null);

  const params = { ...(tab === 'mine' ? { mine: 1 } : {}), ...(status === 'all' ? {} : { status }), ...dueParams(due), pageSize: 200 };
  const tasks = useQuery({ queryKey: ['tasks', 'page', params], queryFn: () => api.get('/tasks', params) });

  return (
    <>
      <PageHeader title="Tasks" description="Things to follow up. Tick a task when it is done; it stays under Done." />
      <Tabs label="Whose tasks" value={tab} onChange={setTab} tabs={[{ id: 'mine', label: 'My tasks' }, { id: 'all', label: 'All tasks' }]} />
      <Toolbar>
        <Select aria-label="Filter by status" value={status} onChange={(value) => setStatus(value || 'open')} options={STATUSES} />
        <Select aria-label="Filter by due date" placeholder="Any due date" value={due} onChange={setDue} options={DUE} />
      </Toolbar>
      {canWrite ? <TaskQuickAdd /> : null}
      {tasks.isPending ? <Spinner label="Loading tasks" /> : null}
      {tasks.error ? <ErrorState error={tasks.error} title="The tasks could not be loaded" onRetry={tasks.refetch} /> : null}
      {tasks.data ? (
        <>
          <TaskList
            tasks={tasks.data.rows}
            showAssignee={tab === 'all'}
            onOpen={canWrite ? setEditing : undefined}
            empty={tab === 'mine' ? 'You have no tasks that match. Add one in the line above.' : 'No tasks match these filters.'}
          />
          {tasks.data.total > tasks.data.rows.length ? <p className="muted notes-empty">Showing the first {tasks.data.rows.length} of {tasks.data.total}. Narrow the filters to see the rest.</p> : null}
        </>
      ) : null}
      {editing ? <TaskDialog key={editing.id} task={editing} onClose={() => setEditing(null)} /> : null}
    </>
  );
}
