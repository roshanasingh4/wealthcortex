import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { formatDate, today } from '../../lib/format.js';
import { Calendar, CalendarX2, Flag, Plus, Repeat } from 'lucide-react';
import { Avatar, Badge, Button, Checkbox, DateInput, TextInput, cx, useToast } from '../../ui';
import './notes.css';

/** Where a task's linked record lives, if it has a page. */
export function entityLink(kind, id) {
  if (kind === 'account') return `/clients/accounts/${id}`;
  if (kind === 'security') return `/securities/${id}`;
  return null;
}

export const PRIORITIES = [{ value: 'high', label: 'High' }, { value: 'normal', label: 'Normal' }, { value: 'low', label: 'Low' }];
export const RECURRENCES = [
  { value: 'none', label: 'Does not repeat' }, { value: 'daily', label: 'Every working day' }, { value: 'weekly', label: 'Every week' },
  { value: 'monthly', label: 'Every month' }, { value: 'quarterly', label: 'Every quarter' }, { value: 'yearly', label: 'Every year' },
];
export const recurrenceLabel = (value) => RECURRENCES.find((r) => r.value === value)?.label || '';

/** Where the break or alert a task is about can be opened. */
export function linkTarget(task) {
  if (task.link_kind === 'recon_break') return task.link_run_id ? `/reconciliation/${task.link_run_id}` : '/reconciliation';
  if (task.link_kind === 'alert_event') return '/alerts';
  return null;
}

/** Query keys that show tasks; every write refreshes them. */
function useTaskRefresh(onChanged) {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: ['tasks'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    if (onChanged) onChanged();
  };
}

/**
 * One line to add a task: a title, an optional due date, Enter or the button.
 * `entityKind` / `entityId` link the new task to a record; `assignedTo` gives it to someone else.
 */
export function TaskQuickAdd({ entityKind = 'none', entityId = null, onChanged, label = 'Add a task' }) {
  const toast = useToast();
  const refresh = useTaskRefresh(onChanged);
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');

  const add = useMutation({
    mutationFn: () => api.post('/tasks', { title: title.trim(), due_date: due || null, entity_kind: entityKind, entity_id: entityKind === 'none' ? null : entityId }),
    onSuccess: () => {
      setTitle('');
      setDue('');
      toast.success('Task added');
      refresh();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const submit = (e) => {
    e.preventDefault();
    if (!title.trim() || add.isPending) return;
    add.mutate();
  };

  return (
    <form className="notes-quickadd" onSubmit={submit}>
      <div className="notes-quickadd__row">
        <span className="notes-quickadd__title">
          <Plus className="notes-quickadd__plus" size={14} strokeWidth={1.75} aria-hidden="true" />
          <TextInput aria-label={label} placeholder={label} value={title} onChange={setTitle} />
        </span>
        <DateInput className="notes-quickadd__due" aria-label="Due date" value={due} onChange={setDue} />
        <Button type="submit" busy={add.isPending} disabled={!title.trim()}>
          Add task
        </Button>
      </div>
    </form>
  );
}

/** A task's due date as a badge: red once it is late, amber on the day. */
function DueBadge({ task, now }) {
  if (!task.due_date) return <span className="notes-task__nodue">No due date</span>;
  const done = task.status === 'done';
  const late = !done && task.due_date < now;
  const due = !done && task.due_date === now;
  return (
    <Badge tone={late ? 'negative' : due ? 'warning' : 'neutral'} icon={late ? CalendarX2 : Calendar} className={cx('notes-due', late && 'notes-due--late')}>
      {due ? 'Due today' : `${late ? 'Was due' : 'Due'} ${formatDate(task.due_date)}`}
    </Badge>
  );
}

/**
 * Tasks as rows with a tick box. Ticking completes the task; unticking reopens it.
 *
 * <TaskList tasks={rows} showAssignee onOpen={(task) => setEditing(task)} />
 *
 * `inset` pads the rows for a list that runs edge to edge in a card.
 */
export function TaskList({ tasks, showAssignee = false, showEntity = true, onOpen, onChanged, empty = 'No open tasks.', inset = false }) {
  const toast = useToast();
  const refresh = useTaskRefresh(onChanged);

  const toggle = useMutation({
    mutationFn: (task) => api.post(`/tasks/${task.id}/${task.status === 'done' ? 'reopen' : 'complete'}`),
    onSuccess: (_data, task) => {
      const repeats = task.recurrence && task.recurrence !== 'none';
      toast.success(task.status === 'done' ? 'Task reopened' : repeats ? 'Task completed. The next one has been added' : 'Task completed');
      refresh();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  if (!tasks || !tasks.length) return <p className={cx('notes-empty', inset && 'notes-empty--inset')}>{empty}</p>;
  const now = today();

  return (
    <div className="notes-tasklist">
      <ul className={cx('notes-tasks', inset && 'notes-tasks--inset')}>
        {tasks.map((task) => {
          const done = task.status === 'done';
          const link = entityLink(task.entity_kind, task.entity_id);
          return (
            <li key={task.id} className={cx('notes-task', done && 'is-done')}>
              <Checkbox
                checked={done}
                disabled={toggle.isPending && toggle.variables?.id === task.id}
                onChange={() => toggle.mutate(task)}
                aria-label={done ? `Reopen "${task.title}"` : `Mark "${task.title}" as done`}
              />
              <span className="notes-task__title">
                {onOpen ? (
                  <button type="button" className="notes-task__open" onClick={() => onOpen(task)}>
                    {task.title}
                  </button>
                ) : (
                  <span className="notes-task__name">{task.title}</span>
                )}
                {task.detail ? <span className="notes-task__detail">{task.detail}</span> : null}
              </span>
              <span className="notes-task__meta">
                {task.priority === 'high' && !done ? <Badge tone="negative" icon={Flag}>High priority</Badge> : null}
                {task.recurrence && task.recurrence !== 'none' ? <Badge tone="neutral" icon={Repeat}>{recurrenceLabel(task.recurrence)}</Badge> : null}
                {task.link_label ? <Link className="notes-task__entity" to={linkTarget(task)}>{task.link_label}</Link> : null}
                {showEntity && task.entity_label ? (
                  link ? <Link className="notes-task__entity" to={link}>{task.entity_label}</Link> : <span className="notes-task__entity">{task.entity_label}</span>
                ) : null}
                <span className="notes-task__due"><DueBadge task={task} now={now} /></span>
                {showAssignee ? (
                  <span className="notes-task__who">
                    <Avatar name={task.assigned_to_name || '?'} size={20} />
                    <span>{task.assigned_to_name || 'Unassigned'}</span>
                  </span>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
