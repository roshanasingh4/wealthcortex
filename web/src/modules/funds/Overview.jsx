import { ChevronRight } from 'lucide-react';
import { Link } from 'react-router-dom';
import { formatDate, formatMoney, formatPct } from '../../lib/format.js';
import { Banner, Card, DataTable, EmptyState, KeyValue, LinkButton, ProgressBar } from '../../ui';
import { NavChart } from './NavTab.jsx';
import { formatNav, formatUnits } from './util.js';

/** Commitments drawn against undrawn: one bar with the figures under it. */
export function DrawnBar({ commitments }) {
  const c = commitments;
  if (!c || !/[1-9]/.test(String(c.committed))) {
    return <EmptyState compact title="No commitments recorded" description="This fund's investors have not committed capital." />;
  }
  return (
    <div className="funds-drawn">
      {/* A bar needs a width, so this is the one place the percentage becomes a float. */}
      <ProgressBar value={Number(c.pct_drawn ?? 0)} max={100} label={`${formatPct(c.pct_drawn)} of commitments drawn`} />
      <div className="funds-drawn__figures">
        <span>Drawn {formatMoney(c.called)} ({formatPct(c.pct_drawn)})</span>
        <span>Undrawn {formatMoney(c.undrawn)}</span>
      </div>
      <KeyValue layout="rows" className="funds-drawn__detail" items={[
        { label: 'Committed', value: <span className="num">{formatMoney(c.committed)}</span> },
        { label: 'Received', value: <span className="num">{formatMoney(c.received)}</span> },
        { label: 'Called, not yet received', value: <span className="num">{formatMoney(c.outstanding)}</span> },
      ]} />
    </div>
  );
}

export function Overview({ summary, series }) {
  const s = summary;
  const fund = s.fund;
  const waiting = [
    s.draft_navs ? <>{s.draft_navs} draft NAV{s.draft_navs === 1 ? ' is' : 's are'} waiting to be published on the <Link to="?tab=nav">NAV tab</Link>.</> : null,
    s.pending_transactions ? <>{s.pending_transactions} unit transaction{s.pending_transactions === 1 ? ' is' : 's are'} pending a NAV on the <Link to="?tab=transactions">unit transactions tab</Link>.</> : null,
  ].filter(Boolean);
  return (
    <div className="funds-stack">
      {waiting.length ? (
        <Banner tone="warning" title="Waiting for action">
          {waiting.map((line, i) => <p key={i}>{line}</p>)}
        </Banner>
      ) : null}
      <div className="funds-grid">
        <Card
          className="funds-grid__main" title="NAV per unit" description="Published NAVs since launch"
          actions={<LinkButton to="?tab=nav" size="sm" variant="ghost" iconRight={ChevronRight}>NAV history</LinkButton>}
        >
          <NavChart rows={series?.data?.rows} loading={series?.isPending} />
        </Card>
        <Card className="funds-grid__side" title="Commitments" description="Capital drawn against what investors committed">
          <DrawnBar commitments={s.commitments} />
        </Card>
        {s.navs.length > 1 ? (
          <Card className="funds-grid__full" title="NAV by class" description="Latest published NAV of each class" flush>
            <DataTable
              caption="NAV by class" maxHeight="none" rowKey="fund_class_id" frame={false} density="compact"
              columns={[
                { key: 'class_code', label: 'Class', mono: true },
                { key: 'date', label: 'NAV date', format: 'date' },
                { key: 'nav_per_unit', label: 'NAV per unit', align: 'right', format: (v) => formatNav(v) },
                { key: 'units_outstanding', label: 'Units before dealing', align: 'right', format: (v) => formatUnits(v) }, { key: 'net_assets', label: 'Net assets', format: 'money' },
              ]}
              rows={s.navs}
            />
          </Card>
        ) : null}
        <KeyValue card title="Fund details" className="funds-grid__full" columns={3} items={[
          { label: 'Launch date', value: formatDate(fund.launch_date) },
          { label: 'NAV frequency', value: { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' }[fund.nav_frequency] },
          { label: 'Unit face value', value: formatMoney(fund.unit_face_value) },
          { label: 'Unit decimals', value: `${fund.unit_precision}, ${fund.unit_rounding === 'down' ? 'rounded down' : 'rounded half up'}` },
          { label: 'Unit classes', value: fund.classes_enabled ? s.classes.map((c) => c.code).join(', ') || 'Enabled, none added' : 'Not used' },
          { label: 'Fund account', value: fund.fund_account_code, mono: true },
        ]} />
      </div>
    </div>
  );
}
