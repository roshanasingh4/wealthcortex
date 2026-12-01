import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDateTime } from '../../lib/format.js';
import { Button, ConfirmDialog, ErrorState, Spinner, Textarea, useToast } from '../../ui';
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

  return (
    <div className="notes-panel">
      <section aria-labelledby="notes-panel-notes">
        <h2 id="notes-panel-notes">Notes</h2>
        {canWrite ? (
          <form className="notes-add" onSubmit={submit}>
            <Textarea aria-label="New note" placeholder="Write a note about this record" rows={3} value={body} onChange={setBody} />
            <div>
              <Button type="submit" busy={add.isPending} disabled={!body.trim()}>
                Add note
              </Button>
            </div>
          </form>
        ) : null}
        {notes.isPending ? <Spinner label="Loading notes" /> : null}
        {notes.error ? <ErrorState compact error={notes.error} title="The notes could not be loaded" onRetry={notes.refetch} /> : null}
        {notes.data && !notes.data.rows.length ? <p className="muted notes-empty">No notes yet.</p> : null}
        {notes.data?.rows.length ? (
          <ul className="notes-list">
            {notes.data.rows.map((note) => (
              <li key={note.id} className={['notes-note', note.pinned && 'is-pinned'].filter(Boolean).join(' ')}>
                <p className="notes-note__body">{note.body}</p>
                <p className="notes-note__meta">
                  {note.pinned ? 'Pinned. ' : ''}
                  {note.created_by_name || 'Unknown'}, {formatDateTime(note.created_at)}
                  {canWrite ? (
                    <>
                      <Button variant="quiet" size="sm" onClick={() => pin.mutate(note)}>
                        {note.pinned ? 'Unpin' : 'Pin'}
                      </Button>
                      <Button variant="quiet" size="sm" onClick={() => setDeleting(note)}>
                        Delete
                      </Button>
                    </>
                  ) : null}
                </p>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section aria-labelledby="notes-panel-tasks">
        <h2 id="notes-panel-tasks">Open tasks</h2>
        {canWrite ? <TaskQuickAdd entityKind={entityKind} entityId={entityId} label="Add a task for this record" /> : null}
        {tasks.isPending ? <Spinner label="Loading tasks" /> : null}
        {tasks.error ? <ErrorState compact error={tasks.error} title="The tasks could not be loaded" onRetry={tasks.refetch} /> : null}
        {tasks.data ? <TaskList tasks={tasks.data.rows} showAssignee showEntity={false} empty="No open tasks for this record." /> : null}
      </section>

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
