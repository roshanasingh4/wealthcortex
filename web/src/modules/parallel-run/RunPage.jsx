import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { MoreHorizontal, Play, Trash2 } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.jsx';
import { formatDate, formatDateTime } from '../../lib/format.js';
import {
  Banner, BannerStack, Button, ConfirmDialog, DropdownMenu, ErrorState, IconButton, MenuItem, PageHeader, Skeleton, SkeletonTable, StatusBadge, Tabs, useToast,
} from '../../ui';
import { FilesTab } from './FilesTab.jsx';
import { ResultsTab } from './ResultsTab.jsx';
import { SettingsTab } from './SettingsTab.jsx';
import { SignOffTab } from './SignOffTab.jsx';
import { canWrite, keys, lotMethodLabel, runStatus } from './util.js';
import './parallel-run.css';

const TABS = ['files', 'settings', 'results', 'sign-off'];

/** One parallel run: its files, its settings, the comparison and the sign-off. */
export function RunPage() {
  const { id } = useParams();
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [problem, setProblem] = useState('');
  const [deleting, setDeleting] = useState(false);
  const writer = canWrite(user);

  const run = useQuery({ queryKey: keys.run(id), queryFn: () => api.get(`/parallel-runs/${id}`) });
  const meta = useQuery({ queryKey: keys.meta, queryFn: () => api.get('/parallel-runs/meta'), staleTime: Infinity });

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: keys.run(id) });
    queryClient.invalidateQueries({ queryKey: keys.list });
  };

  const compare = useMutation({
    mutationFn: () => api.post(`/parallel-runs/${id}/run`),
    onSuccess: (data) => {
      queryClient.setQueryData(keys.run(id), data);
      queryClient.invalidateQueries({ queryKey: ['parallel-run', 'results', String(id)] });
      queryClient.invalidateQueries({ queryKey: ['parallel-run', 'result', String(id)] });
      queryClient.invalidateQueries({ queryKey: keys.list });
      toast.success('Comparison run');
      setParams({ tab: 'results' });
    },
    onError: (error) => setProblem(errorMessage(error)),
  });

  const remove = useMutation({
    mutationFn: () => api.del(`/parallel-runs/${id}`),
    onSuccess: () => {
      toast.success('Run deleted');
      queryClient.invalidateQueries({ queryKey: keys.list });
      navigate('/parallel-run');
    },
    onError: (error) => {
      setDeleting(false);
      setProblem(errorMessage(error));
    },
  });

  if (run.isPending) {
    return (
      <>
        <PageHeader title="Parallel run" />
        <div className="stack" role="status">
          <span className="visually-hidden">Loading the run</span>
          <Skeleton width={280} height={20} />
          <SkeletonTable rows={6} columns={4} />
        </div>
      </>
    );
  }
  if (run.error) {
    return (
      <>
        <PageHeader title="Parallel run" />
        <ErrorState error={run.error} onRetry={run.refetch} />
      </>
    );
  }

  const data = run.data;
  const tab = TABS.includes(params.get('tab')) ? params.get('tab') : data.summary ? 'results' : 'files';
  const compared = Boolean(data.compared_at);
  const status = runStatus(data.status);
  const described = [
    data.source_system,
    data.opening_date ? `Opening date ${formatDate(data.opening_date)}` : null,
    lotMethodLabel(data.lot_method),
    compared ? `Last compared ${formatDateTime(data.compared_at)}` : null,
  ].filter(Boolean).join(' · ');

  return (
    <>
      <PageHeader
        title={data.name}
        description={described}
        status={<StatusBadge status={data.status} label={status.label} tone={status.tone} />}
        actions={writer ? (
          <>
            <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="More actions" variant="secondary" />}>
              <MenuItem icon={Trash2} danger onSelect={() => setDeleting(true)}>Delete run</MenuItem>
            </DropdownMenu>
            <Button variant="primary" icon={Play} busy={compare.isPending} onClick={() => { setProblem(''); compare.mutate(); }}>
              {compared ? 'Run again' : 'Run comparison'}
            </Button>
          </>
        ) : null}
      >
        <Tabs
          label="Steps"
          value={tab}
          onChange={(next) => setParams({ tab: next })}
          tabs={[
            { id: 'files', label: 'Files', count: data.files.length || undefined },
            { id: 'settings', label: 'Settings' },
            { id: 'results', label: 'Results', count: data.summary ? data.summary.breaks : undefined },
            { id: 'sign-off', label: 'Sign-off', count: data.signoffs.length || undefined },
          ]}
        />
      </PageHeader>

      <BannerStack>
        {compare.isPending ? (
          <Banner tone="info" title="Comparing" role="status">
            Rebuilding the workspace from the files and comparing every figure. This can take several seconds; stay on this page.
          </Banner>
        ) : null}
        {problem ? <Banner tone="error" title="That did not work" onDismiss={() => setProblem('')}>{problem}</Banner> : null}
        {data.stale && !compare.isPending ? (
          <Banner tone="warning" title="The results are out of date">
            Files or settings changed after the last comparison. {writer ? 'Run it again to bring the results up to date.' : 'Ask operations to run it again before it is signed off.'}
          </Banner>
        ) : null}
      </BannerStack>

      {tab === 'files' ? <FilesTab run={data} meta={meta} writer={writer} onChanged={refresh} /> : null}
      {tab === 'settings' ? <SettingsTab key={data.updated_at} run={data} meta={meta} writer={writer} onSaved={(next) => { queryClient.setQueryData(keys.run(id), next); queryClient.invalidateQueries({ queryKey: keys.list }); }} /> : null}
      {tab === 'results' ? <ResultsTab run={data} meta={meta} writer={writer} /> : null}
      {tab === 'sign-off' ? <SignOffTab run={data} onSigned={(next) => { queryClient.setQueryData(keys.run(id), next); queryClient.invalidateQueries({ queryKey: keys.list }); }} /> : null}

      <ConfirmDialog
        open={deleting}
        destructive
        title="Delete this run?"
        message="Its files, its workspace and its results are removed. Live accounts are not affected. A run that has been signed off is kept as a record and cannot be deleted."
        confirmLabel="Delete run"
        cancelLabel="Keep run"
        busy={remove.isPending}
        onConfirm={() => remove.mutate()}
        onCancel={() => setDeleting(false)}
      />
    </>
  );
}
