import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams, useSearchParams } from 'react-router-dom';
import { ChildTable } from '../../crud/ChildTable.jsx';
import { useApproval } from '../../crud/useApproval.jsx';
import { useResourceMeta } from '../../crud/useResourceMeta.js';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatPct, formatQty, today } from '../../lib/format.js';
import { Button, DataTable, DateInput, ErrorState, Field, KeyValue, LinkButton, NumberInput, PageHeader, Spinner, StatusBadge, Tabs, TextInput, useToast } from '../../ui';
import { Classification } from './Classification.jsx';
import { familyLabel, hasSchedule, termGroupsFor } from './families.js';
import { price4 } from './SecuritySearch.jsx';
import { SeriesChart } from './SeriesChart.jsx';
import { WRITE_ROLES } from './util.js';
import './securities.css';

const num = (v) => (v === null || v === undefined || v === '' ? null : formatQty(v, { maxDecimals: 6 }));

/** How each term field is shown on the Details tab. Labels and select options come from the resource definition. */
function termValue(security, field) {
  const value = security[field.name];
  if (value === null || value === undefined || value === '') return null;
  if (field.name === 'underlying_id') return security.underlying_name ? `${security.underlying_name} (${security.underlying_code})` : `#${value}`;
  if (field.name === 'coupon_rate') return formatPct(value);
  if (field.type === 'select') return field.options?.find((o) => String(o.value) === String(value))?.label ?? String(value);
  if (field.type === 'date') return formatDate(value);
  if (field.type === 'decimal') return num(value);
  return String(value);
}

function Details({ security }) {
  const { resource } = useResourceMeta('securities');
  const byName = new Map((resource?.fields || []).map((f) => [f.name, f]));
  const price = security.latest_price;
  return (
    <div className="stack-lg">
      <section aria-label="Identity">
        <h2>Identity</h2>
        <KeyValue
          columns={3}
          items={[
            { label: 'Code', value: security.code },
            { label: 'Name', value: security.name },
            { label: 'ISIN', value: security.isin },
            { label: 'Asset class', value: security.asset_class_name },
            { label: 'Security type', value: security.security_type_name ? `${security.security_type_name} (${familyLabel(security.family)})` : null },
            { label: 'Detailed type', value: security.security_subtype_name },
            { label: 'Issuer', value: security.issuer_name },
            { label: 'Registrar', value: security.registrar_name },
            { label: 'Exchange', value: security.exchange_name },
            { label: 'Currency', value: security.currency },
            { label: 'Face value', value: num(security.face_value) },
            { label: 'Lot size', value: num(security.lot_size) },
            { label: 'Sector', value: security.sector },
            { label: 'Market-cap bucket', value: security.market_cap_bucket },
            { label: 'Latest price', value: price ? `${price4(price.close)} on ${formatDate(price.date)}` : null },
            { label: 'Latest rating', value: security.latest_rating ? `${security.latest_rating.grade} (${security.latest_rating.agency_name})` : null, hidden: !security.latest_rating },
          ]}
        />
      </section>
      {termGroupsFor(security.family).map((group) => (
        <section key={group.key} aria-label={group.title}>
          <h2>{group.title}</h2>
          <KeyValue columns={3} items={group.fields.map((name) => byName.get(name) || { name, label: name }).map((field) => ({ label: field.label, value: termValue(security, field) }))} />
        </section>
      ))}
    </div>
  );
}

function Prices({ security, canWrite, onChanged }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const key = ['resource', 'prices', 'security', String(security.id)];
  const prices = useQuery({ queryKey: key, queryFn: () => api.get('/prices', { security_id: security.id, sort: 'date', dir: 'desc', pageSize: 250 }) });
  const rows = prices.data?.rows || [];

  const [date, setDate] = useState(today());
  const [close, setClose] = useState('');
  const [source, setSource] = useState('manual');
  const [errors, setErrors] = useState({});

  const add = useMutation({
    // The bulk route upserts, so correcting a price already on file for that date just works.
    mutationFn: () => api.post('/prices/bulk', [{ security_id: security.id, date, close, source: source.trim() || 'manual' }]),
    onSuccess: (result) => {
      const failed = result?.errors?.[0];
      if (failed) {
        const byField = Object.fromEntries((failed.details || []).map((d) => [d.path, d.message]));
        setErrors(Object.keys(byField).length ? byField : { close: failed.message });
        return;
      }
      toast.success(result.updated ? 'Price replaced' : 'Price added');
      setClose('');
      setErrors({});
      queryClient.invalidateQueries({ queryKey: ['resource', 'prices'] });
      onChanged();
    },
    onError: (error) => setErrors({ close: errorMessage(error) }),
  });

  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (!date) found.date = 'Enter a date.';
    if (!close) found.close = 'Enter a price.';
    setErrors(found);
    if (!Object.keys(found).length) add.mutate();
  };

  return (
    <div className="stack">
      <SeriesChart label="Close" points={rows.map((r) => ({ date: r.date, value: r.close }))} />
      {canWrite ? (
        <form className="securities-inline" onSubmit={submit} noValidate aria-label="Add price">
          <Field label="Date" error={errors.date}>
            <DateInput value={date} onChange={setDate} />
          </Field>
          <Field label="Close or NAV" error={errors.close}>
            <NumberInput value={close} onChange={setClose} allowNegative={false} />
          </Field>
          <Field label="Source" error={errors.source}>
            <TextInput value={source} onChange={setSource} />
          </Field>
          <Button type="submit" busy={add.isPending}>
            Add price
          </Button>
        </form>
      ) : null}
      <DataTable
        columns={[
          { key: 'date', label: 'Date', format: 'date', width: 140 },
          { key: 'close', label: 'Close or NAV', align: 'right', format: price4, width: 150 },
          { key: 'settle', label: 'Settlement price', align: 'right', format: price4, width: 150 },
          { key: 'source', label: 'Source' },
        ]}
        rows={rows}
        loading={prices.isPending}
        error={prices.error}
        onRetry={prices.refetch}
        empty={{ title: 'No prices on file', description: canWrite ? 'Add the first price above, or use Price entry to enter many at once.' : undefined }}
      />
      {prices.data && prices.data.total > rows.length ? <p className="muted securities-foot">Showing the latest {rows.length} of {formatQty(prices.data.total)} prices.</p> : null}
    </div>
  );
}

/** One security: its terms, prices, classification and (for debt) schedule. */
export function SecurityPage() {
  const { id } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const canWrite = hasRole(user, WRITE_ROLES);

  const query = useQuery({ queryKey: ['securities', 'full', String(id)], queryFn: () => api.get(`/securities/${id}/full`) });
  const security = query.data;
  const refetch = () => {
    queryClient.invalidateQueries({ queryKey: ['securities'] });
    queryClient.invalidateQueries({ queryKey: ['resource', 'securities'] });
  };
  const approval = useApproval({ resource: 'securities', row: security, label: 'Security', onDone: refetch });

  const back = { to: '/securities', label: 'security search' };
  if (query.isPending) {
    return (
      <>
        <PageHeader title="Security" back={back} />
        <Spinner label="Loading security" />
      </>
    );
  }
  if (query.error) {
    const missing = query.error.status === 404;
    return (
      <>
        <PageHeader title="Security" back={back} />
        <ErrorState error={query.error} title={missing ? 'This security no longer exists' : 'The security could not be loaded'} onRetry={missing ? undefined : query.refetch} />
      </>
    );
  }

  const tabs = [
    { id: 'details', label: 'Details' },
    { id: 'prices', label: 'Prices' },
    { id: 'classification', label: 'Classification' },
    ...(hasSchedule(security.family) ? [{ id: 'schedule', label: 'Schedule', count: security.debt_schedule.length || undefined }] : []),
  ];
  const wanted = searchParams.get('tab');
  const tab = tabs.some((t) => t.id === wanted) ? wanted : 'details';

  return (
    <>
      <PageHeader
        title={security.name}
        back={back}
        description={[security.code, security.isin, familyLabel(security.family)].filter(Boolean).join(' · ')}
        status={
          <>
            {approval.badge}
            {security.active ? null : <StatusBadge status="inactive" />}
          </>
        }
        actions={
          <>
            {canWrite ? <LinkButton to={`/securities/${security.id}/edit`}>Edit security</LinkButton> : null}
            {approval.actions}
          </>
        }
      />
      {approval.notices}
      <Tabs label="Security sections" value={tab} onChange={(next) => setSearchParams(next === 'details' ? {} : { tab: next }, { replace: true })} tabs={tabs} />
      <div className="securities-tabpanel" role="tabpanel">
        {tab === 'details' ? <Details security={security} /> : null}
        {tab === 'prices' ? <Prices security={security} canWrite={canWrite} onChanged={refetch} /> : null}
        {tab === 'classification' ? <Classification security={security} canWrite={canWrite} onChanged={refetch} /> : null}
        {tab === 'schedule' ? (
          <ChildTable
            resource="debt-schedules"
            parent={{ security_id: security.id }}
            rows={security.debt_schedule}
            onChanged={refetch}
            title="Coupon, call, put and principal dates"
            itemLabel="schedule entry"
            empty={{ title: 'No schedule entries', description: 'Add the coupon, call, put and principal dates of this instrument.' }}
          />
        ) : null}
      </div>
      {approval.dialog}
    </>
  );
}
