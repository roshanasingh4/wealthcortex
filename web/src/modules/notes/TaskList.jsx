import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { formatDate, today } from '../../lib/format.js';
import { Button, DateInput, TextInput, useToast } from '../../ui';
import './notes.css';

/** Where a task's linked record lives, if it has a page. */
export function entityLink(kind, id) {
  if (kind === 'account') return `/clients/accounts/${id}`;
  if (kind === 'security') return `/securities/${id}`;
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
      <TextInput aria-label={label} placeholder={label} value={title} onChange={setTitle} className="notes-quickadd__title" />
      <DateInput aria-label="Due date" value={due} onChange={setDue} />
      <Button type="submit" busy={add.isPending} disabled={!title.trim()}>
        Add task
      </Button>
    </form>
  );
}

/**
 * Tasks as plain rows with a tick box. Ticking completes the task; unticking reopens it.
 *
 * <TaskList tasks={rows} showAssignee onOpen={(task) => setEditing(task)} />
 */
export function TaskList({ tasks, showAssignee = false, showEntity = true, onOpen, onChanged, empty = 'No open tasks.' }) {
  const toast = useToast();
  const refresh = useTaskRefresh(onChanged);

  const toggle = useMutation({
    mutationFn: (task) => api.post(`/tasks/${task.id}/${task.status === 'done' ? 'reopen' : 'complete'}`),
    onSuccess: (_data, task) => {
      toast.success(task.status === 'done' ? 'Task reopened' : 'Task completed');
      refresh();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  if (!tasks || !tasks.length) return <p className="muted notes-empty">{empty}</p>;
  const now = today();

  return (
    <ul className="notes-tasks">
      {tasks.map((task) => {
        const done = task.status === 'done';
        const late = !done && task.due_date && task.due_date < now;
        const link = entityLink(task.entity_kind, task.entity_id);
        return (
          <li key={task.id} className={['notes-task', done && 'is-done'].filter(Boolean).join(' ')}>
            <input
              type="checkbox"
              className="notes-task__tick"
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
                task.title
              )}
              {task.detail ? <span className="notes-task__detail">{task.detail}</span> : null}
            </span>
            {showEntity && task.entity_label ? (
              <span className="notes-task__entity">{link ? <Link to={link}>{task.entity_label}</Link> : task.entity_label}</span>
            ) : null}
            {showAssignee ? <span className="notes-task__who">{task.assigned_to_name || 'Unassigned'}</span> : null}
            <span className={['notes-task__due', late && 'num-neg'].filter(Boolean).join(' ')}>
              {task.due_date ? `${late ? 'Was due' : 'Due'} ${formatDate(task.due_date)}` : 'No due date'}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
