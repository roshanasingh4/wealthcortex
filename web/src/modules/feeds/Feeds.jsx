import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { History, Rss, Settings2, Upload } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.jsx';
import { Badge, Banner, Button, Card, DropZone, EmptyState, ErrorState, Field, LinkButton, PageHeader, Select, Skeleton, useToast } from '../../ui';
import { GROUP_ORDER, canWrite, formatBytes } from './util.js';
import './feeds.css';

const PROFILES = 'Your layout profiles';

/** The feeds and the firm's layout profiles as one list of things a file can be loaded as. */
function useChoices() {
  const connectors = useQuery({ queryKey: ['feeds', 'connectors'], queryFn: () => api.get('/feeds/connectors') });
  const profiles = useQuery({ queryKey: ['feeds', 'profiles'], queryFn: () => api.get('/feed-profiles', { pageSize: 200, sort: 'name' }) });
  const groups = useMemo(() => {
    const out = GROUP_ORDER.map((name) => ({ name, items: (connectors.data?.connectors || []).filter((c) => c.group === name).map((c) => ({ id: `feed:${c.code}`, feed: c, name: c.name, description: c.description })) }));
    const templates = new Map((connectors.data?.templates || []).map((t) => [t.code, t]));
    const mine = (profiles.data?.rows || []).filter((p) => p.active).map((p) => ({
      id: `profile:${p.id}`, profile: p, name: p.name,
      description: `${p.source_name ? `${p.source_name}. ` : ''}Loads into ${templates.get(p.template_code)?.name || p.template_code}.`,
    }));
    out.push({ name: PROFILES, items: mine });
    return out;
  }, [connectors.data, profiles.data]);
  return { connectors, profiles, groups };
}

function ChoiceList({ groups, selected, onChoose }) {
  return (
    <div role="radiogroup" aria-label="What kind of file">
      {groups.map((group) => (
        <fieldset key={group.name} className="feeds-group">
          <legend className="feeds-group__title">{group.name}</legend>
          {group.items.length ? (
            <div className="feeds-list">
              {group.items.map((item) => (
                <label key={item.id} className={`feeds-option${selected === item.id ? ' is-selected' : ''}`}>
                  <input type="radio" name="feeds-choice" checked={selected === item.id} onChange={() => onChoose(item.id)} />
                  <span className="feeds-option__text">
                    <span className="feeds-option__name">{item.name}</span>
                    <span className="feeds-option__desc">{item.description}</span>
                  </span>
                </label>
              ))}
            </div>
          ) : (
            <p className="feeds-option__desc">
              None yet. A layout profile describes a custodian, bank or broker file once so that it can be loaded here without mapping its columns each time.
            </p>
          )}
        </fieldset>
      ))}
    </div>
  );
}

/** How a feed's layouts were checked: said plainly, because some could not be checked against a real file. */
function Layouts({ feed }) {
  return (
    <Card title="Layouts this feed reads" description="The layout is recognised from the first line of the file.">
      <ul className="feeds-layouts">
        {feed.layouts.map((layout) => {
          const checked = /^Checked against/.test(layout.verified);
          return (
            <li key={layout.id}>
              <span className="feeds-layouts__name">{layout.label}</span>{' '}
              <Badge tone={checked ? 'positive' : 'warning'}>{checked ? 'Checked against a published file' : 'Not checked against a published file'}</Badge>
              <div className="feeds-layouts__meta">{layout.version}</div>
              <div className="feeds-layouts__meta">{layout.verified}</div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/** Feeds: choose what the file is, upload it, and go to its preview. Nothing is loaded here. */
export function Feeds() {
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { connectors, groups } = useChoices();
  const [selected, setSelected] = useState('');
  const [options, setOptions] = useState({});
  const [file, setFile] = useState(null);
  const [problem, setProblem] = useState(null);

  const choice = groups.flatMap((g) => g.items).find((i) => i.id === selected) || null;
  const maxBytes = connectors.data?.max_bytes || 25 * 1024 * 1024;
  const writer = canWrite(user);

  const upload = useMutation({
    mutationFn: (picked) => {
      const form = new FormData();
      if (choice.feed) form.append('feed_code', choice.feed.code);
      else form.append('profile_id', String(choice.profile.id));
      if (Object.keys(options).length) form.append('options', JSON.stringify(options));
      form.append('file', picked);
      return api.upload('/feeds/runs', form);
    },
    onSuccess: (run) => {
      queryClient.invalidateQueries({ queryKey: ['feeds', 'runs'] });
      if (run.already_loaded) toast.info('This file was already loaded. Showing the earlier run.');
      navigate(`/feeds/runs/${run.id}${run.already_loaded ? '?already=1' : ''}`);
    },
    onError: (error) => setProblem(error),
  });

  const choose = (id) => {
    setSelected(id);
    setOptions({});
    setFile(null);
    setProblem(null);
  };
  const take = ([picked]) => {
    setProblem(null);
    if (picked.size > maxBytes) {
      setFile(null);
      setProblem(new Error(`This file is ${formatBytes(picked.size)}. Files of up to ${formatBytes(maxBytes)} can be loaded.`));
      return;
    }
    setFile(picked);
    upload.mutate(picked);
  };

  return (
    <>
      <PageHeader
        title="Feeds"
        description="Load a file exactly as the exchange, AMFI or the registrar publishes it. The layout is recognised by itself; you see what matched before anything is saved."
        actions={(
          <>
            <LinkButton to="/feeds/setup" icon={Settings2}>Feed setup</LinkButton>
            <LinkButton to="/feeds/runs" icon={History}>Feed history</LinkButton>
          </>
        )}
      />
      {connectors.error ? <ErrorState error={connectors.error} onRetry={connectors.refetch} /> : null}
      {connectors.isPending ? <Skeleton height={320} /> : null}
      {connectors.data ? (
        <div className="feeds-layout">
          <ChoiceList groups={groups} selected={selected} onChoose={choose} />
          <div className="feeds-panel">
            {!choice ? (
              <EmptyState icon={Rss} title="Choose what the file is" description="Pick a feed on the left. Each one knows the columns, dates and number formats of its file, so there is nothing to map." />
            ) : (
              <>
                <Card title={choice.name} description={choice.description}>
                  <div className="feeds-stack">
                    {(choice.feed?.options || []).map((option) => (
                      <Field key={option.key} label={option.label}>
                        <Select
                          value={options[option.key] ?? option.choices[0].value}
                          onChange={(value) => setOptions((o) => ({ ...o, [option.key]: value }))}
                          options={option.choices}
                        />
                      </Field>
                    ))}
                    <Field label="File" help={choice.feed ? `Expected: ${choice.feed.file_hint}. Up to ${formatBytes(maxBytes)}; a zip holding the one file is fine.` : `A file from ${choice.profile.source_name || 'this source'}, as it arrives. Up to ${formatBytes(maxBytes)}.`}>
                      <DropZone
                        onFiles={take}
                        accept={choice.feed ? choice.feed.accept : '.csv,.txt,.xlsx,.zip'}
                        files={file ? [file] : []}
                        busy={upload.isPending}
                        disabled={!writer}
                        icon={Upload}
                        title="Drop the file here"
                        hint={writer ? 'It is read and matched, then shown to you. Nothing is saved until you load it.' : 'Only operations and administrators can load files.'}
                      />
                    </Field>
                    {problem ? (
                      <Banner tone="error" title="This file was not read">
                        {errorMessage(problem)}
                        {problem.details?.length ? (
                          <ul className="feeds-problems">
                            {problem.details.slice(0, 5).map((d, i) => <li key={i}>{d.message}</li>)}
                          </ul>
                        ) : null}
                      </Banner>
                    ) : null}
                    {choice.feed?.strict ? (
                      <Banner tone="info">Every folio, scheme and transaction type has to be linked or set aside before this file can be loaded, and a checker approves it before anything is posted.</Banner>
                    ) : null}
                  </div>
                </Card>
                {choice.feed ? <Layouts feed={choice.feed} /> : null}
                {choice.profile ? (
                  <Card title="Layout profile" actions={writer ? <Button size="sm" onClick={() => navigate(`/feeds/profiles/${choice.profile.id}`)}>Edit profile</Button> : null}>
                    <p className="feeds-option__desc">
                      Columns are mapped by the profile, not by a published layout. The rows go to Import data as a batch, where anything the template refuses can be corrected.
                    </p>
                  </Card>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}
    </>
  );
}
