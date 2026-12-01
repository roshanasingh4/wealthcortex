import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { useResourceMeta } from '../../crud/useResourceMeta.js';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { Button, Checkbox, ConfirmDialog, DataTable, Dialog, ErrorState, Field, PageHeader, RefPicker, Spinner, TextInput, Toolbar, useToast } from '../../ui';
import './clients.css';

const FALLBACK_WRITE = ['admin', 'operations', 'relationship_manager', 'fund_manager'];

function useCanWriteLists() {
  const { user } = useAuth();
  const { resource } = useResourceMeta('client-lists');
  return hasRole(user, resource?.writeRoles || FALLBACK_WRITE);
}

/** Create or rename a list. `list` is the row being edited, or `{}` for a new one. */
function ListDialog({ list, onClose, onSaved }) {
  const toast = useToast();
  const isNew = !list?.id;
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [shared, setShared] = useState(true);
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');

  useEffect(() => {
    if (!list) return;
    setName(list.name || '');
    setDescription(list.description || '');
    setShared(list.shared ?? true);
    setErrors({});
    setFailure('');
  }, [list]);

  const save = useMutation({
    mutationFn: (body) => (isNew ? api.post('/client-lists', body) : api.put(`/client-lists/${list.id}`, body)),
    onSuccess: (row) => {
      toast.success(isNew ? 'Client list created' : 'Client list saved');
      onSaved(row, isNew);
      onClose();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      setFailure(errorMessage(error));
    },
  });

  const submit = (e) => {
    e.preventDefault();
    setFailure('');
    if (!name.trim()) {
      setErrors({ name: 'Enter a name.' });
      return;
    }
    setErrors({});
    save.mutate({ name: name.trim(), description: description.trim() || null, shared });
  };

  return (
    <Dialog
      open={Boolean(list)}
      onClose={onClose}
      title={isNew ? 'New client list' : 'Rename client list'}
      size="sm"
      footer={
        <>
          <Button onClick={onClose} disabled={save.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="clients-list-form" variant="primary" busy={save.isPending}>
            {isNew ? 'Create client list' : 'Save client list'}
          </Button>
        </>
      }
    >
      <form id="clients-list-form" onSubmit={submit} noValidate className="stack">
        {failure ? (
          <p className="clients-alert" role="alert">
            {failure}
          </p>
        ) : null}
        <Field label="Name" required error={errors.name}>
          <TextInput value={name} onChange={setName} />
        </Field>
        <Field label="Description" error={errors.description}>
          <TextInput value={description} onChange={setDescription} />
        </Field>
        <Field help="A list that is not shared is only for the person who created it.">
          <Checkbox checked={shared} onChange={setShared} label="Shared with everyone" />
        </Field>
      </form>
    </Dialog>
  );
}

function useDeleteList(onDeleted) {
  const toast = useToast();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (list) => api.del(`/client-lists/${list.id}`),
    onSuccess: () => {
      toast.success('Client list deleted');
      queryClient.invalidateQueries({ queryKey: ['resource', 'client-lists'] });
      onDeleted();
    },
    onError: (error) => {
      toast.error(errorMessage(error));
      onDeleted(error);
    },
  });
}

/** Named sets of accounts that can be used as coverage anywhere in the product. */
export function ClientLists() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const coverage = useCoverage();
  const toast = useToast();
  const canWrite = useCanWriteLists();
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);

  const lists = useQuery({ queryKey: ['resource', 'client-lists', 'all'], queryFn: () => api.get('/client-lists', { pageSize: 500, sort: 'name' }) });
  const remove = useDeleteList(() => setDeleting(null));

  const applyCoverage = (list) => {
    coverage.setScope('list', list.id, list.name);
    toast.success(`Coverage set to ${list.name}`);
  };

  return (
    <>
      <PageHeader
        title="Client lists"
        description="Group accounts however you need, then use a list as the coverage for any page or report."
        actions={
          canWrite ? (
            <Button variant="primary" onClick={() => setEditing({})}>
              New client list
            </Button>
          ) : null
        }
      />
      <DataTable
        columns={[
          { key: 'name', label: 'Name' },
          { key: 'description', label: 'Description' },
          { key: 'shared', label: 'Shared with everyone', format: 'boolean', width: 170 },
          {
            key: 'actions',
            label: '',
            align: 'right',
            render: (list) => (
              <span className="clients-rowactions">
                <Button size="sm" variant="quiet" onClick={() => applyCoverage(list)} aria-label={`Use ${list.name} as coverage`}>
                  Use as coverage
                </Button>
                {canWrite ? (
                  <>
                    <Button size="sm" variant="quiet" onClick={() => setEditing(list)} aria-label={`Rename ${list.name}`}>
                      Rename
                    </Button>
                    <Button size="sm" variant="quiet" onClick={() => setDeleting(list)} aria-label={`Delete ${list.name}`}>
                      Delete
                    </Button>
                  </>
                ) : null}
              </span>
            ),
          },
        ]}
        rows={lists.data?.rows}
        loading={lists.isPending}
        error={lists.error}
        onRetry={lists.refetch}
        onRowClick={(list) => navigate(`/clients/lists/${list.id}`)}
        maxHeight="none"
        empty={{ title: 'No client lists yet', description: canWrite ? 'Create a list, then add the accounts that belong in it.' : 'Lists appear here once someone creates them.' }}
      />
      <ListDialog
        list={editing}
        onClose={() => setEditing(null)}
        onSaved={(row, isNew) => {
          queryClient.invalidateQueries({ queryKey: ['resource', 'client-lists'] });
          if (isNew && row?.id) navigate(`/clients/lists/${row.id}`);
        }}
      />
      <ConfirmDialog
        open={Boolean(deleting)}
        title={`Delete ${deleting?.name}?`}
        message="The list is removed for everyone who uses it. The accounts in it are not affected."
        confirmLabel="Delete client list"
        cancelLabel="Keep client list"
        destructive
        busy={remove.isPending}
        onConfirm={() => remove.mutate(deleting)}
        onCancel={() => setDeleting(null)}
      />
    </>
  );
}

/** One list and the accounts in it. */
export function ClientListPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const coverage = useCoverage();
  const toast = useToast();
  const canWrite = useCanWriteLists();
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [picked, setPicked] = useState(null);
  const [addError, setAddError] = useState('');

  const list = useQuery({ queryKey: ['resource', 'client-lists', 'row', String(id)], queryFn: () => api.get(`/client-lists/${id}`) });
  const membersKey = ['resource', 'client-list-members', 'list', String(id)];
  const members = useQuery({ queryKey: membersKey, queryFn: () => api.get('/client-list-members', { client_list_id: id, pageSize: 500 }) });
  const reload = () => queryClient.invalidateQueries({ queryKey: membersKey });

  const add = useMutation({
    mutationFn: () => api.post('/client-list-members', { client_list_id: Number(id), account_id: picked }),
    onSuccess: () => {
      toast.success('Account added to the list');
      setPicked(null);
      setAddError('');
      reload();
    },
    onError: (error) => setAddError(error.status === 409 ? 'This account is already in the list.' : errorMessage(error)),
  });
  const removeMember = useMutation({
    mutationFn: (member) => api.del(`/client-list-members/${member.id}`),
    onSuccess: () => {
      toast.success('Account removed from the list');
      reload();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const removeList = useDeleteList((error) => {
    setDeleting(false);
    if (!error) navigate('/clients/lists');
  });

  const back = { to: '/clients/lists', label: 'client lists' };
  if (list.isPending) {
    return (
      <>
        <PageHeader title="Client list" back={back} />
        <Spinner label="Loading client list" />
      </>
    );
  }
  if (list.error) {
    const missing = list.error.status === 404;
    return (
      <>
        <PageHeader title="Client list" back={back} />
        <ErrorState error={list.error} title={missing ? 'This client list no longer exists' : 'The client list could not be loaded'} onRetry={missing ? undefined : list.refetch} />
      </>
    );
  }

  const row = list.data;
  const rows = members.data?.rows;
  return (
    <>
      <PageHeader
        title={row.name}
        description={row.description || undefined}
        back={back}
        actions={
          <>
            <Button
              variant="quiet"
              onClick={() => {
                coverage.setScope('list', row.id, row.name);
                toast.success(`Coverage set to ${row.name}`);
              }}
            >
              Use as coverage
            </Button>
            {canWrite ? (
              <>
                <Button onClick={() => setEditing(row)}>Rename</Button>
                <Button variant="danger" onClick={() => setDeleting(true)}>
                  Delete client list
                </Button>
              </>
            ) : null}
          </>
        }
      />
      {canWrite ? (
        <Toolbar>
          <Field label="Add an account" error={addError} className="clients-listadd">
            <RefPicker resource="accounts" value={picked} onChange={(value) => { setPicked(value); setAddError(''); }} />
          </Field>
          <Button onClick={() => add.mutate()} disabled={!picked} busy={add.isPending}>
            Add account
          </Button>
        </Toolbar>
      ) : null}
      <DataTable
        columns={[
          { key: 'account_id_label', label: 'Account', render: (m) => m.account_id_label || `#${m.account_id}` },
          {
            key: 'actions',
            label: '',
            align: 'right',
            render: (m) =>
              canWrite ? (
                <Button size="sm" variant="quiet" onClick={() => removeMember.mutate(m)} aria-label={`Remove ${m.account_id_label || m.account_id} from the list`}>
                  Remove
                </Button>
              ) : null,
          },
        ]}
        rows={rows}
        loading={members.isPending}
        error={members.error}
        onRetry={members.refetch}
        onRowClick={(m) => navigate(`/clients/accounts/${m.account_id}`)}
        maxHeight="none"
        empty={{ title: 'This list has no accounts', description: canWrite ? 'Search for an account above and add it.' : undefined }}
      />
      <ListDialog list={editing} onClose={() => setEditing(null)} onSaved={() => queryClient.invalidateQueries({ queryKey: ['resource', 'client-lists'] })} />
      <ConfirmDialog
        open={deleting}
        title={`Delete ${row.name}?`}
        message="The list is removed for everyone who uses it. The accounts in it are not affected."
        confirmLabel="Delete client list"
        cancelLabel="Keep client list"
        destructive
        busy={removeList.isPending}
        onConfirm={() => removeList.mutate(row)}
        onCancel={() => setDeleting(false)}
      />
    </>
  );
}
