import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { today } from '../../lib/format.js';
import { Calendar, ListChecks, ListTodo, Trash2, UserRound, Users } from 'lucide-react';
import { Button, Card, CardFooter, DateInput, Dialog, EmptyState, ErrorState, Field, FilterBar, FilterChip, FormGrid, PageHeader, RefPicker, SegmentedControl, SkeletonText, Tabs, Textarea, TextInput, useToast } from '../../ui';
import { NOTE_ROLES } from './NotesPanel.jsx';
import { TaskList, TaskQuickAdd } from './TaskList.jsx';
import './notes.css';

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const STATUSES = [{ value: 'open', label: 'Open' }, { value: 'done', label: 'Done' }, { value: 'all', label: 'All' }];
const DUE = [
  { value: 'overdue', label: 'Overdue' },
  { value: 'today', label: 'Today or earlier' },
  { value: 'week', label: 'Next 7 days' },
  { value: 'month', label: 'Next 30 days' },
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
          <Button className="notes-dialog__delete" variant="danger" icon={Trash2} busy={remove.isPending} onClick={() => remove.mutate()}>
            Delete task
          </Button>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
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
        <Field label="Detail" optional span="full" error={errors.detail}>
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

  const rows = tasks.data?.rows;
  return (
    <>
      <PageHeader title="Tasks" description="Things to follow up. Tick a task when it is done; it moves to Done.">
        <Tabs label="Whose tasks" value={tab} onChange={setTab} tabs={[{ id: 'mine', label: 'My tasks', icon: UserRound }, { id: 'all', label: 'All tasks', icon: Users }]} />
      </PageHeader>
      <FilterBar aria-label="Filters">
        <SegmentedControl aria-label="Filter by status" value={status} onChange={(value) => setStatus(value || 'open')} options={STATUSES} />
        <FilterChip label="Due" aria-label="Filter by due date" icon={Calendar} value={due} onChange={setDue} options={DUE} />
      </FilterBar>
      <Card className="notes-taskcard">
        {canWrite ? <div className="notes-taskcard__add"><TaskQuickAdd /></div> : null}
        {tasks.isPending ? (
          <div className="notes-taskcard__state" role="status">
            <span className="visually-hidden">Loading tasks</span>
            <SkeletonText lines={5} />
          </div>
        ) : null}
        {tasks.error ? <ErrorState compact error={tasks.error} title="The tasks could not be loaded" onRetry={tasks.refetch} /> : null}
        {rows && !rows.length ? (
          <EmptyState
            compact
            icon={status === 'done' ? ListChecks : ListTodo}
            title={due || status !== 'open' ? 'No tasks match these filters' : tab === 'mine' ? 'You have no open tasks' : 'No open tasks'}
            description={due || status !== 'open' ? 'Change the status or the due date.' : canWrite ? 'Add one in the line above.' : undefined}
          />
        ) : null}
        {rows?.length ? <TaskList inset tasks={rows} showAssignee={tab === 'all'} onOpen={canWrite ? setEditing : undefined} /> : null}
        {rows && tasks.data.total > rows.length ? <CardFooter>Showing the first {rows.length} of {tasks.data.total}. Narrow the filters to see the rest.</CardFooter> : null}
      </Card>
      {editing ? <TaskDialog key={editing.id} task={editing} onClose={() => setEditing(null)} /> : null}
    </>
  );
}
