import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { ListTodo, Pin, PinOff, StickyNote, Trash2 } from 'lucide-react';
import { Avatar, Badge, Button, Card, ConfirmDialog, EmptyState, ErrorState, IconButton, SkeletonText, Textarea, cx, useToast } from '../../ui';
import { exactTime, relativeTime } from '../admin/relativeTime.js';
import { TaskList, TaskQuickAdd } from './TaskList.jsx';
import './notes.css';

// Every role except a read-only viewer may write notes and tasks.
export const NOTE_ROLES = ['admin', 'operations', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance'];

/**
 * Notes and tasks for one record. Drop it on any detail page:
 *
 *   <NotesPanel entityKind="account" entityId={account.id} />
 *
 * entityKind: 'account' | 'owner' | 'family_group' | 'security'
 */
export function NotesPanel({ entityKind, entityId }) {
  const { user } = useAuth();
  const canWrite = hasRole(user, ...NOTE_ROLES);
  const toast = useToast();
  const queryClient = useQueryClient();
  const [body, setBody] = useState('');
  const [deleting, setDeleting] = useState(null);
  const link = { entity_kind: entityKind, entity_id: entityId };

  const notes = useQuery({ queryKey: ['notes', entityKind, entityId], queryFn: () => api.get('/notes', link) });
  const tasks = useQuery({ queryKey: ['tasks', 'entity', entityKind, entityId], queryFn: () => api.get('/tasks', { ...link, status: 'open' }) });
  const reload = () => queryClient.invalidateQueries({ queryKey: ['notes', entityKind, entityId] });
  const onError = (error) => toast.error(errorMessage(error));

  const add = useMutation({
    mutationFn: () => api.post('/notes', { ...link, body: body.trim() }),
    onSuccess: () => {
      setBody('');
      toast.success('Note added');
      reload();
    },
    onError,
  });
  const pin = useMutation({
    mutationFn: (note) => api.put(`/notes/${note.id}`, { pinned: !note.pinned }),
    onSuccess: (_data, note) => {
      toast.success(note.pinned ? 'Note unpinned' : 'Note pinned');
      reload();
    },
    onError,
  });
  const remove = useMutation({
    mutationFn: (note) => api.del(`/notes/${note.id}`),
    onSuccess: () => {
      setDeleting(null);
      toast.success('Note deleted');
      reload();
    },
    onError: (error) => {
      setDeleting(null);
      onError(error);
    },
  });

  const submit = (e) => {
    e.preventDefault();
    if (body.trim() && !add.isPending) add.mutate();
  };

  const rows = notes.data?.rows;
  return (
    <div className="notes-panel">
      <Card title="Notes" icon={StickyNote} description={rows?.length ? (rows.length === 1 ? '1 note' : `${rows.length} notes`) : undefined} flush>
        {canWrite ? (
          <form className="notes-add" onSubmit={submit}>
            <Textarea aria-label="New note" placeholder="Write a note about this record" rows={3} value={body} onChange={setBody} />
            <div className="notes-add__actions">
              <Button type="submit" size="sm" busy={add.isPending} disabled={!body.trim()}>
                Add note
              </Button>
            </div>
          </form>
        ) : null}
        {notes.isPending ? (
          <div className="notes-state" role="status">
            <span className="visually-hidden">Loading notes</span>
            <SkeletonText lines={3} />
          </div>
        ) : null}
        {notes.error ? <ErrorState compact error={notes.error} title="The notes could not be loaded" onRetry={notes.refetch} /> : null}
        {rows && !rows.length ? <EmptyState compact icon={StickyNote} title="No notes yet" description={canWrite ? 'Write down what the next person should know about this record.' : undefined} /> : null}
        {rows?.length ? (
          <ul className="notes-list">
            {rows.map((note) => (
              <li key={note.id} className={cx('notes-note', note.pinned && 'is-pinned')}>
                <Avatar name={note.created_by_name || '?'} size={24} />
                <div className="notes-note__main">
                  <p className="notes-note__meta">
                    <span className="notes-note__who">{note.created_by_name || 'Unknown'}</span>
                    <span title={exactTime(note.created_at)}>{relativeTime(note.created_at)}</span>
                    {note.pinned ? <Badge tone="accent" icon={Pin}>Pinned</Badge> : null}
                  </p>
                  <p className="notes-note__body">{note.body}</p>
                </div>
                {canWrite ? (
                  <span className="notes-note__actions">
                    <IconButton size="sm" icon={note.pinned ? PinOff : Pin} label={note.pinned ? 'Unpin note' : 'Pin note'} onClick={() => pin.mutate(note)} />
                    <IconButton size="sm" icon={Trash2} label="Delete note" onClick={() => setDeleting(note)} />
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </Card>

      <Card title="Open tasks" icon={ListTodo} description={tasks.data?.rows.length ? (tasks.data.rows.length === 1 ? '1 task' : `${tasks.data.rows.length} tasks`) : undefined} flush>
        {canWrite ? <div className="notes-taskcard__add"><TaskQuickAdd entityKind={entityKind} entityId={entityId} label="Add a task for this record" /></div> : null}
        {tasks.isPending ? (
          <div className="notes-state" role="status">
            <span className="visually-hidden">Loading tasks</span>
            <SkeletonText lines={3} />
          </div>
        ) : null}
        {tasks.error ? <ErrorState compact error={tasks.error} title="The tasks could not be loaded" onRetry={tasks.refetch} /> : null}
        {tasks.data ? <TaskList inset tasks={tasks.data.rows} showAssignee showEntity={false} empty="No open tasks for this record." /> : null}
      </Card>

      <ConfirmDialog
        open={Boolean(deleting)}
        title="Delete this note?"
        message="The note is removed for everyone. This cannot be undone."
        confirmLabel="Delete note"
        cancelLabel="Keep note"
        destructive
        busy={remove.isPending}
        onConfirm={() => remove.mutate(deleting)}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}
