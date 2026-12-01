import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, download, errorMessage } from '../../lib/api.js';
import { formatQty, humanize } from '../../lib/format.js';
import { Download, FileText, Trash2, Upload } from 'lucide-react';
import { Button, Card, ConfirmDialog, DataTable, Field, IconButton, Select, useFieldProps, useToast } from '../../ui';

const KINDS = ['kyc', 'agreement', 'signature', 'tax', 'statement', 'other'].map((value) => ({ value, label: value === 'kyc' ? 'KYC' : humanize(value) }));
const MAX_BYTES = 5 * 1024 * 1024;

function fileSize(bytes) {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${formatQty(String(bytes / 1024), { maxDecimals: 0 })} KB`;
  return `${formatQty(String(bytes / (1024 * 1024)), { maxDecimals: 1 })} MB`;
}

/** A file chooser that takes its id and error state from the surrounding Field. */
function FileInput({ inputRef, onChange }) {
  const props = useFieldProps({});
  return <input ref={inputRef} type="file" className="clients-upload__file" onChange={onChange} {...props} />;
}

/** The Documents tab: files kept against the account (agreements, KYC papers, signatures). */
export function AccountDocuments({ account, canWrite }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const fileInput = useRef(null);
  const [file, setFile] = useState(null);
  const [kind, setKind] = useState('other');
  const [fileError, setFileError] = useState('');
  const [deleting, setDeleting] = useState(null);

  const key = ['account', String(account.id), 'documents'];
  const documents = useQuery({ queryKey: key, queryFn: () => api.get(`/accounts/${account.id}/documents`) });
  const reload = () => queryClient.invalidateQueries({ queryKey: key });

  const upload = useMutation({
    mutationFn: () => {
      const form = new FormData();
      form.append('kind', kind);
      form.append('file', file);
      return api.upload(`/accounts/${account.id}/documents`, form);
    },
    onSuccess: () => {
      toast.success('Document uploaded');
      setFile(null);
      if (fileInput.current) fileInput.current.value = '';
      reload();
    },
    onError: (error) => setFileError(errorMessage(error)),
  });

  const remove = useMutation({
    mutationFn: (doc) => api.del(`/account-documents/${doc.id}`),
    onSuccess: () => {
      toast.success('Document deleted');
      setDeleting(null);
      reload();
    },
    onError: (error) => {
      setDeleting(null);
      toast.error(errorMessage(error));
    },
  });

  const fetchFile = (doc) => download(`/account-documents/${doc.id}/download`, undefined, { filename: doc.file_name }).catch((error) => toast.error(errorMessage(error)));

  const choose = (e) => {
    const picked = e.target.files && e.target.files[0] ? e.target.files[0] : null;
    setFile(picked);
    setFileError(picked && picked.size > MAX_BYTES ? 'This file is larger than 5 MB. Choose a smaller one.' : '');
  };

  const submit = (e) => {
    e.preventDefault();
    if (!file) {
      setFileError('Choose a file to upload.');
      return;
    }
    if (file.size > MAX_BYTES) return;
    setFileError('');
    upload.mutate();
  };

  return (
    <div className="stack">
      {canWrite ? (
        <Card title="Upload a document" description="Agreements, KYC papers, signatures and statements. At most 5 MB each.">
          <form className="clients-upload" onSubmit={submit} noValidate>
            <Field label="File" error={fileError} className="clients-upload__filefield">
              <FileInput inputRef={fileInput} onChange={choose} />
            </Field>
            <Field label="Kind" className="clients-upload__kind">
              <Select value={kind} onChange={setKind} options={KINDS} />
            </Field>
            <Button type="submit" icon={Upload} busy={upload.isPending} className="clients-upload__submit">
              Upload document
            </Button>
          </form>
        </Card>
      ) : null}
      <DataTable
        caption="Documents"
        columns={[
          {
            key: 'file_name',
            label: 'File',
            render: (doc) => (
              <span className="clients-file">
                <FileText size={14} strokeWidth={1.75} aria-hidden="true" />
                {doc.file_name}
              </span>
            ),
          },
          { key: 'kind', label: 'Kind', width: 140, format: (v) => KINDS.find((k) => k.value === v)?.label || humanize(v) },
          { key: 'size', label: 'Size', align: 'right', width: 110, format: fileSize },
          { key: 'created_at', label: 'Uploaded', format: 'datetime', width: 180 },
        ]}
        rows={documents.data}
        loading={documents.isPending}
        error={documents.error}
        onRetry={documents.refetch}
        maxHeight="none"
        skeletonRows={3}
        rowActions={(doc) => (
          <>
            <IconButton icon={Download} size="sm" onClick={() => fetchFile(doc)} label={`Download ${doc.file_name}`} />
            {canWrite ? <IconButton icon={Trash2} size="sm" onClick={() => setDeleting(doc)} label={`Delete ${doc.file_name}`} /> : null}
          </>
        )}
        empty={{ icon: FileText, title: 'No documents stored', description: canWrite ? 'Choose a file above and upload it.' : 'Files kept against this account appear here.' }}
      />
      <ConfirmDialog
        open={Boolean(deleting)}
        title={`Delete ${deleting?.file_name}?`}
        message="The stored file is removed for everyone and cannot be recovered."
        confirmLabel="Delete document"
        cancelLabel="Keep document"
        destructive
        busy={remove.isPending}
        onConfirm={() => remove.mutate(deleting)}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}
