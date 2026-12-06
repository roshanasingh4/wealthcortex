import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams, useSearchParams } from 'react-router-dom';
import { ChildTable } from '../../crud/ChildTable.jsx';
import { useApproval } from '../../crud/useApproval.jsx';
import { useResourceMeta } from '../../crud/useResourceMeta.js';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatPct, formatQty, today } from '../../lib/format.js';
import { CalendarDays, Pencil, Plus, Tags } from 'lucide-react';
import { Badge, Button, Card, DataTable, DateInput, Delta, ErrorState, Field, KeyValue, LinkButton, MetricCard, MetricRow, NumberInput, PageHeader, Skeleton, SkeletonText, StatusBadge, Tabs, TextInput, useToast } from '../../ui';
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

const pricesKey = (id) => ['resource', 'prices', 'security', String(id)];
/** The latest 250 prices of a security, newest first. The header figures, the chart and the Prices tab share it. */
function usePrices(id, enabled = true) {
  return useQuery({ queryKey: pricesKey(id), queryFn: () => api.get('/prices', { security_id: id, sort: 'date', dir: 'desc', pageSize: 250 }), enabled });
}

/** Percentage change between two decimal strings. A ratio for display only; the prices themselves stay strings. */
function changePct(now, before) {
  const a = Number(now);
  const b = Number(before);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return null;
  return (((a - b) / b) * 100).toFixed(2);
}

function extreme(rows, pick) {
  let best = null;
  for (const row of rows) {
    if (row.close === null || row.close === undefined) continue;
    if (!best || pick(Number(row.close), Number(best.close))) best = row;
  }
  return best;
}

/** Latest price with its change, the range of the prices on file, and one term that matters for the family. */
function Metrics({ security, prices }) {
  const rows = prices.data?.rows || [];
  const loading = prices.isPending;
  const latest = rows[0] || (security.latest_price ? { close: security.latest_price.close, date: security.latest_price.date } : null);
  const previous = rows[1];
  const change = latest && previous ? changePct(latest.close, previous.close) : null;
  const high = extreme(rows, (a, b) => a > b);
  const low = extreme(rows, (a, b) => a < b);
  const span = rows.length > 1 ? `since ${formatDate(rows[rows.length - 1].date)}` : undefined;

  let term;
  if (hasSchedule(security.family) && security.coupon_rate !== null && security.coupon_rate !== undefined) {
    term = { label: 'Coupon', value: formatPct(security.coupon_rate), hint: security.maturity_date ? `matures ${formatDate(security.maturity_date)}` : undefined };
  } else if (security.maturity_date) {
    term = { label: 'Maturity', value: formatDate(security.maturity_date), dated: true };
  } else if (security.expiry_date) {
    term = { label: 'Expiry', dated: true, value: formatDate(security.expiry_date), hint: security.strike ? `strike ${num(security.strike)}` : undefined };
  } else if (security.latest_rating) {
    term = { label: 'Latest rating', value: security.latest_rating.grade, hint: security.latest_rating.agency_name };
  } else {
    term = { label: 'Face value', value: num(security.face_value) ?? '—', hint: security.lot_size ? `lot size ${num(security.lot_size)}` : undefined };
  }

  return (
    <MetricRow className="securities-metrics">
      <MetricCard
        label="Latest price"
        icon={Tags}
        loading={loading && !latest}
        value={latest ? price4(latest.close) : '—'}
        delta={change !== null ? <Delta value={change} /> : undefined}
        hint={latest ? `${security.currency ? `${security.currency} · ` : ''}${formatDate(latest.date)}` : 'No price on file'}
      />
      <MetricCard label="High" loading={loading} value={high ? price4(high.close) : '—'} hint={high ? `${formatDate(high.date)}${rows.length >= 250 ? ', last 250 prices' : ''}` : span} />
      <MetricCard label="Low" loading={loading} value={low ? price4(low.close) : '—'} hint={low ? `${formatDate(low.date)}${rows.length >= 250 ? ', last 250 prices' : ''}` : span} />
      <MetricCard label={term.label} icon={term.dated ? CalendarDays : undefined} value={term.value} hint={term.hint} />
    </MetricRow>
  );
}

function Details({ security, prices }) {
  const { resource } = useResourceMeta('securities');
  const byName = new Map((resource?.fields || []).map((f) => [f.name, f]));
  const price = security.latest_price;
  const rows = prices.data?.rows || [];
  return (
    <div className="securities-detailgrid">
      <div className="securities-detailgrid__wide">
        <SeriesChart title="Price history" label="Close" loading={prices.isPending} points={rows.map((r) => ({ date: r.date, value: r.close }))} />
      </div>
      <KeyValue
        card
        title="Identity"
        columns={2}
        items={[
          { label: 'Code', value: security.code, mono: true },
          { label: 'ISIN', value: security.isin, mono: Boolean(security.isin) },
          { label: 'Name', value: security.name, span: 2 },
          { label: 'Asset class', value: security.asset_class_name },
          { label: 'Security type', value: security.security_type_name ? `${security.security_type_name} (${familyLabel(security.family)})` : null },
          { label: 'Detailed type', value: security.security_subtype_name },
          { label: 'Sector', value: security.sector },
          { label: 'Market-cap bucket', value: security.market_cap_bucket },
          { label: 'Latest rating', value: security.latest_rating ? `${security.latest_rating.grade} (${security.latest_rating.agency_name})` : null, hidden: !security.latest_rating },
        ]}
      />
      <KeyValue
        card
        title="Issue and trading"
        columns={2}
        items={[
          { label: 'Issuer', value: security.issuer_name },
          { label: 'Registrar', value: security.registrar_name },
          { label: 'Exchange', value: security.exchange_name },
          { label: 'Currency', value: security.currency },
          { label: 'Face value', value: num(security.face_value) },
          { label: 'Lot size', value: num(security.lot_size) },
          { label: 'Listing status', value: listingText(security), hidden: !security.listing_status || security.listing_status === 'listed' },
          { label: 'Settlement days', value: security.settlement_days, hidden: security.settlement_days === null || security.settlement_days === undefined },
          { label: 'Formerly known as', value: formerText(security.former_identifiers), span: 2, hidden: !(security.former_identifiers || []).length },
          { label: 'Latest price', value: price ? `${price4(price.close)} on ${formatDate(price.date)}` : null, span: 2 },
        ]}
      />
      {termGroupsFor(security.family).map((group) => (
        <KeyValue
          key={group.key}
          card
          title={group.title}
          columns={3}
          className="securities-detailgrid__wide"
          items={group.fields.map((name) => byName.get(name) || { name, label: name }).map((field) => ({ label: field.label, value: termValue(security, field) }))}
        />
      ))}
    </div>
  );
}

function Prices({ security, canWrite, onChanged }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const prices = usePrices(security.id);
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
    <Card title="Prices" description="Closing price or NAV by date. A price entered for a date already on file replaces it." flush>
      {canWrite ? (
        <form className="securities-addrow" onSubmit={submit} noValidate aria-label="Add price">
          <Field label="Date" error={errors.date} className="securities-addrow__field">
            <DateInput value={date} onChange={setDate} />
          </Field>
          <Field label="Close or NAV" error={errors.close} className="securities-addrow__field">
            <NumberInput value={close} onChange={setClose} allowNegative={false} />
          </Field>
          <Field label="Source" error={errors.source} className="securities-addrow__field">
            <TextInput value={source} onChange={setSource} />
          </Field>
          <Button type="submit" icon={Plus} busy={add.isPending} className="securities-addrow__btn">
            Add price
          </Button>
        </form>
      ) : null}
      <DataTable
        caption="Prices"
        frame={false}
        columns={[
          { key: 'date', label: 'Date', format: 'date', width: 150 },
          { key: 'close', label: 'Close or NAV', align: 'right', format: price4, width: 160 },
          { key: 'settle', label: 'Settlement price', align: 'right', format: price4, width: 160 },
          { key: 'source', label: 'Source', format: (v) => (v ? <Badge>{v}</Badge> : '—') },
        ]}
        rows={rows}
        loading={prices.isPending}
        error={prices.error}
        onRetry={prices.refetch}
        footer={prices.data && prices.data.total > rows.length ? <span className="securities-foot">Showing the latest {rows.length} of {formatQty(prices.data.total)} prices.</span> : null}
        empty={{ icon: Tags, title: 'No prices on file', description: canWrite ? 'Add the first price above, or use Price entry to enter many at once.' : 'Prices appear here once they are entered.' }}
      />
    </Card>
  );
}

/** One security: its terms, prices, classification and (for debt) schedule. */
const LISTING = { listed: 'Listed', unlisted: 'Unlisted', suspended: 'Trading suspended', delisted: 'Delisted' };

/** 'Trading suspended since 1 Feb 2025' */
export const listingText = (security) => [LISTING[security.listing_status] || security.listing_status, security.listing_status_date ? `since ${formatDate(security.listing_status_date)}` : null].filter(Boolean).join(' ');

/** 'OLDCODE (code, until 28 Feb 2025); INX000T01012 (ISIN, until 28 Feb 2025)' */
export const formerText = (list = []) => (list || []).map((f) => `${f.value} (${f.kind === 'isin' ? 'ISIN' : f.kind}, until ${formatDate(f.valid_until)})`).join('; ');

export function SecurityPage() {
  const { id } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const canWrite = hasRole(user, WRITE_ROLES);

  const query = useQuery({ queryKey: ['securities', 'full', String(id)], queryFn: () => api.get(`/securities/${id}/full`) });
  const security = query.data;
  const prices = usePrices(id, Boolean(security));
  const refetch = () => {
    queryClient.invalidateQueries({ queryKey: ['securities'] });
    queryClient.invalidateQueries({ queryKey: ['resource', 'securities'] });
  };
  const approval = useApproval({ resource: 'securities', row: security, label: 'Security', onDone: refetch });

  if (query.isPending) {
    return (
      <>
        <PageHeader title="Security" />
        <span className="visually-hidden" role="status">
          Loading security
        </span>
        <MetricRow className="securities-metrics">
          {['Latest price', 'High', 'Low', 'Face value'].map((label) => (
            <MetricCard key={label} label={label} loading />
          ))}
        </MetricRow>
        <div className="securities-skeletoncard" aria-hidden="true">
          <Skeleton width={140} height={16} />
          <SkeletonText lines={6} />
        </div>
      </>
    );
  }
  if (query.error) {
    const missing = query.error.status === 404;
    return (
      <>
        <PageHeader title="Security" />
        <ErrorState error={query.error} title={missing ? 'This security no longer exists' : 'The security could not be loaded'} onRetry={missing ? undefined : query.refetch} />
      </>
    );
  }

  const tabs = [
    { id: 'details', label: 'Overview' },
    { id: 'prices', label: 'Prices', count: prices.data?.total || undefined },
    { id: 'classification', label: 'Classification', count: security.dimensions?.length || undefined },
    ...(hasSchedule(security.family) ? [{ id: 'schedule', label: 'Schedule', count: security.debt_schedule.length || undefined }] : []),
  ];
  const wanted = searchParams.get('tab');
  const tab = tabs.some((t) => t.id === wanted) ? wanted : 'details';

  return (
    <>
      <PageHeader
        title={security.name}
        description={
          <span className="securities-headline">
            <span className="mono">{security.code}</span>
            {security.isin ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="mono">{security.isin}</span>
              </>
            ) : null}
            {security.exchange_name ? (
              <>
                <span aria-hidden="true">·</span>
                <span>{security.exchange_name}</span>
              </>
            ) : null}
          </span>
        }
        status={
          <>
            <Badge tone="accent">{familyLabel(security.family)}</Badge>
            {security.security_subtype_name || security.security_type_name ? <Badge>{security.security_subtype_name || security.security_type_name}</Badge> : null}
            {approval.badge}
            {security.active ? null : <StatusBadge status="inactive" />}
          </>
        }
        actions={
          <>
            {canWrite ? (
              <LinkButton to={`/securities/${security.id}/edit`} icon={Pencil}>
                Edit security
              </LinkButton>
            ) : null}
            {approval.actions}
          </>
        }
      >
        <Tabs label="Security sections" value={tab} onChange={(next) => setSearchParams(next === 'details' ? {} : { tab: next }, { replace: true })} tabs={tabs} />
      </PageHeader>
      {approval.notices}
      {tab === 'details' || tab === 'prices' ? <Metrics security={security} prices={prices} /> : null}
      <div className="securities-tabpanel" role="tabpanel">
        {tab === 'details' ? <Details security={security} prices={prices} /> : null}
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
            empty={{ icon: CalendarDays, title: 'No schedule entries', description: 'Add the coupon, call, put and principal dates of this instrument.' }}
          />
        ) : null}
      </div>
      {approval.dialog}
    </>
  );
}
