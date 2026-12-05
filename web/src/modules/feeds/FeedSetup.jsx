import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { CloudDownload, FileCog, Link2Off, Plus, Trash2 } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDateTime } from '../../lib/format.js';
import { Badge, Banner, Button, ConfirmDialog, DataTable, IconButton, LinkButton, PageHeader, Pagination, Tabs, useToast } from '../../ui';
import { canWrite } from './util.js';
import './feeds.css';

const SCHEME_WORDS = {
  isin: 'ISIN', nse_symbol: 'NSE symbol', bse_code: 'BSE scrip code', amfi_code: 'AMFI scheme code', nse_fo_group: 'NSE derivative contracts', nse_contract: 'NSE contract',
  cams_product: 'CAMS scheme code', kfintech_product: 'KFintech scheme code', cams_folio: 'CAMS folio', kfintech_folio: 'KFintech folio',
};

function Profiles({ writer }) {
  const navigate = useNavigate();
  const profiles = useQuery({ queryKey: ['feeds', 'profiles'], queryFn: () => api.get('/feed-profiles', { pageSize: 200, sort: 'name' }) });
  return (
    <div className="feeds-stack">
      <Banner tone="info">
        Custodians, banks and brokers each send files in a layout of their own. A layout profile describes one such file once (where the headings are, which heading is which field, how dates are written),
        so that it can be loaded from Feeds without mapping columns each time. Broker contract notes have no standard file layout either; describe each broker&apos;s export with a profile that loads into Transactions.
      </Banner>
      <DataTable
        caption="Layout profiles"
        columns={[
          { key: 'name', label: 'Profile' },
          { key: 'source_name', label: 'Sent by' },
          { key: 'template_code', label: 'Loads into', mono: true },
          { key: 'active', label: 'Active', format: 'boolean', width: 90 },
        ]}
        rows={profiles.data?.rows}
        loading={profiles.isPending}
        error={profiles.error}
        onRetry={profiles.refetch}
        onRowClick={writer ? (p) => navigate(`/feeds/profiles/${p.id}`) : undefined}
        empty={{
          icon: FileCog, title: 'No layout profiles yet', description: 'Define one for each custodian, bank or broker file you load regularly.',
          action: writer ? <LinkButton to="/feeds/profiles/new" variant="primary" icon={Plus}>New layout profile</LinkButton> : null,
        }}
      />
    </div>
  );
}

function Links({ writer }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [removing, setRemoving] = useState(null);
  const links = useQuery({ queryKey: ['feeds', 'aliases', page], queryFn: () => api.get('/feeds/aliases', { page, pageSize: 50 }) });
  const remove = useMutation({
    mutationFn: (alias) => api.del(`/feeds/aliases/${alias.id}`),
    onSuccess: () => {
      toast.success('Link removed. Later files will show it as not matched again.');
      setRemoving(null);
      queryClient.invalidateQueries({ queryKey: ['feeds', 'aliases'] });
    },
    onError: (error) => {
      setRemoving(null);
      toast.error(errorMessage(error));
    },
  });
  return (
    <>
      <DataTable
        caption="Saved links"
        columns={[
          { key: 'scheme', label: 'Identifier', width: 200, render: (a) => SCHEME_WORDS[a.scheme] || a.scheme },
          { key: 'value', label: 'In the file', mono: true },
          {
            key: 'target', label: 'Means here', wrap: true,
            render: (a) => (a.action === 'ignore' ? <Badge variant="outline">Set aside: not loaded</Badge> : a.security_code ? `${a.security_code} · ${a.security_name}` : a.account_code ? `${a.account_code} · ${a.account_name}` : '—'),
          },
          { key: 'note', label: 'As the file described it', wrap: true, hideBelow: 900 },
          { key: 'updated_at', label: 'Saved', width: 190, render: (a) => `${formatDateTime(a.updated_at)}${a.updated_by_name ? ` by ${a.updated_by_name}` : ''}`, hideBelow: 1100 },
        ]}
        rows={links.data?.rows}
        loading={links.isPending}
        error={links.error}
        onRetry={links.refetch}
        rowActions={writer ? (a) => <IconButton icon={Trash2} label={`Remove the link for ${a.value}`} size="sm" onClick={() => setRemoving(a)} /> : undefined}
        empty={{ icon: Link2Off, title: 'No saved links', description: 'When you link an unmatched row of a feed file to a security or an account, the link is kept here and used for every later file.' }}
        footer={<Pagination page={page} pageSize={50} total={links.data?.total} onPageChange={setPage} />}
      />
      <ConfirmDialog
        open={Boolean(removing)}
        title="Remove this link?"
        message={removing ? `Files that carry ${SCHEME_WORDS[removing.scheme] || removing.scheme} ${removing.value} will show it as not matched until it is linked again. Nothing already loaded changes.` : ''}
        confirmLabel="Remove link"
        cancelLabel="Keep link"
        destructive
        busy={remove.isPending}
        onConfirm={() => remove.mutate(removing)}
        onCancel={() => setRemoving(null)}
      />
    </>
  );
}

const RESULT_WORDS = { loaded: 'Loaded', preview: 'Waiting to be loaded', already_loaded: 'Already loaded', not_published: 'Not published yet', failed: 'Failed', refused: 'Address refused' };

function Downloads({ writer, admin }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['feeds', 'download'], queryFn: () => api.get('/feeds/download') });
  const run = useMutation({
    mutationFn: () => api.post('/feeds/download/run'),
    onSuccess: (out) => {
      toast.success(out.results.length ? `Asked ${out.results.length} ${out.results.length === 1 ? 'source' : 'sources'}. See the result beside each.` : 'No source is switched on.');
      queryClient.invalidateQueries({ queryKey: ['feeds'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const on = settings.data?.auto_download;
  return (
    <div className="feeds-stack">
      {settings.data ? (
        <Banner
          tone={on ? 'info' : 'warning'}
          title={on ? `Downloading is switched on: once a day after ${settings.data.download_after}` : 'Downloading is switched off'}
          actions={writer && on ? <Button size="sm" icon={CloudDownload} busy={run.isPending} onClick={() => run.mutate()}>Download now</Button> : null}
        >
          {on
            ? 'Only the sources switched on below are asked, one at a time, at most once an hour. Uploading a file by hand always works.'
            : 'Nothing is fetched from outside. Files are uploaded by hand under Feeds. An administrator can switch downloading on under Parameters (Feeds), then enable each source here.'}
        </Banner>
      ) : null}
      <DataTable
        caption="Download sources"
        columns={[
          { key: 'feed_name', label: 'Feed', width: 240 },
          { key: 'url_template', label: 'Address', wrap: true, mono: true },
          { key: 'enabled', label: 'Download', format: 'boolean', width: 100 },
          { key: 'auto_commit', label: 'Load by itself', format: 'boolean', width: 120 },
          {
            key: 'last_status', label: 'Last attempt', wrap: true, width: 260,
            render: (s) => (s.last_attempt_at ? (
              <span className="feeds-twoline">
                <span>{RESULT_WORDS[s.last_status] || s.last_status} · {formatDateTime(s.last_attempt_at)}</span>
                <span className="feeds-twoline__sub">{s.last_message}</span>
              </span>
            ) : 'Never'),
          },
        ]}
        rows={settings.data?.sources}
        loading={settings.isPending}
        error={settings.error}
        onRetry={settings.refetch}
        rowActions={admin ? (s) => <LinkButton size="sm" to={`/r/feed-sources/${s.id}?return_to=${encodeURIComponent('/feeds/setup')}`}>Change</LinkButton> : undefined}
        actionsAlwaysVisible
      />
    </div>
  );
}

/** Feed setup: the firm's layout profiles, the links saved while resolving files, registrar codes and downloads. */
export function FeedSetup() {
  const { user } = useAuth();
  const writer = canWrite(user);
  const admin = hasRole(user, 'admin');
  const [tab, setTab] = useState('profiles');
  return (
    <>
      <PageHeader
        title="Feed setup"
        description="What Feeds needs to know about your firm: the layouts of files nobody publishes a standard for, what the identifiers in feed files mean here, and whether public files are fetched for you."
        actions={(
          <>
            <LinkButton to="/r/feed-txn-type-maps">Registrar transaction types</LinkButton>
            {writer ? <LinkButton to="/feeds/profiles/new" variant="primary" icon={Plus}>New layout profile</LinkButton> : null}
          </>
        )}
      >
        <Tabs label="Feed setup" value={tab} onChange={setTab} tabs={[{ id: 'profiles', label: 'Layout profiles' }, { id: 'links', label: 'Saved links' }, { id: 'downloads', label: 'Downloads' }]} />
      </PageHeader>
      {tab === 'profiles' ? <Profiles writer={writer} /> : null}
      {tab === 'links' ? <Links writer={writer} /> : null}
      {tab === 'downloads' ? <Downloads writer={writer} admin={admin} /> : null}
    </>
  );
}
