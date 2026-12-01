import { Link } from 'react-router-dom';
import { formatDate, formatMoney, formatPct } from '../../lib/format.js';
import { DataTable, KeyValue, Stat, StatRow } from '../../ui';
import { formatNav, formatUnits } from './util.js';

/** Commitments drawn against undrawn as one plain bar with the figures under it. */
export function DrawnBar({ commitments }) {
  const c = commitments;
  if (!c || !/[1-9]/.test(String(c.committed))) return <p className="muted">No commitments are recorded for this fund's investors.</p>;
  // A bar needs a width in pixels, so this is the one place the percentage becomes a float.
  const width = Math.max(0, Math.min(100, Number(c.pct_drawn ?? 0)));
  return (
    <div className="funds-drawn">
      <div className="funds-drawn__bar" role="img" aria-label={`${formatPct(c.pct_drawn)} of commitments drawn`}>
        <div className="funds-drawn__fill" style={{ width: `${width}%` }} />
      </div>
      <div className="funds-drawn__figures">
        <span>Drawn {formatMoney(c.called)} ({formatPct(c.pct_drawn)})</span>
        <span>Undrawn {formatMoney(c.undrawn)}</span>
      </div>
      <p className="muted">
        Committed {formatMoney(c.committed)}. Received {formatMoney(c.received)} of the amount drawn; {formatMoney(c.outstanding)} is called and not yet received.
      </p>
    </div>
  );
}

export function Overview({ summary }) {
  const s = summary;
  const fund = s.fund;
  const waiting = [
    s.draft_navs ? <>{s.draft_navs} draft NAV{s.draft_navs === 1 ? ' is' : 's are'} waiting to be published on the <Link to="?tab=nav">NAV tab</Link>.</> : null,
    s.pending_transactions ? <>{s.pending_transactions} unit transaction{s.pending_transactions === 1 ? ' is' : 's are'} pending a NAV on the <Link to="?tab=transactions">unit transactions tab</Link>.</> : null,
  ].filter(Boolean);
  return (
    <div className="stack-lg">
      <StatRow>
        <Stat label="NAV per unit" value={s.nav_per_unit ? formatNav(s.nav_per_unit) : s.navs.length ? 'By class' : 'Not published'} hint={s.nav_date ? `Published for ${formatDate(s.nav_date)}` : 'Compute and publish the first NAV'} />
        <Stat label="Net assets" value={formatMoney(s.net_assets)} hint="Units at the latest NAV" />
        <Stat label="Units outstanding" value={formatUnits(s.units_outstanding)} />
        <Stat label="Investors" value={String(s.investor_count)} />
      </StatRow>
      {waiting.length ? <div className="funds-notice funds-notice--pending">{waiting.map((line, i) => <p key={i}>{line}</p>)}</div> : null}
      {s.navs.length > 1 ? (
        <section className="funds-section">
          <h2>NAV by class</h2>
          <DataTable
            caption="NAV by class" maxHeight="none" rowKey="fund_class_id"
            columns={[
              { key: 'class_code', label: 'Class' }, { key: 'nav_per_unit', label: 'NAV per unit', align: 'right', format: (v) => formatNav(v) },
              { key: 'units_outstanding', label: 'Units before dealing', align: 'right', format: (v) => formatUnits(v) }, { key: 'net_assets', label: 'Net assets', format: 'money' },
            ]}
            rows={s.navs}
          />
        </section>
      ) : null}
      <section className="funds-section">
        <h2>Commitments</h2>
        <DrawnBar commitments={s.commitments} />
      </section>
      <section className="funds-section">
        <h2>Fund details</h2>
        <KeyValue columns={3} items={[
          { label: 'Launch date', value: formatDate(fund.launch_date) },
          { label: 'NAV frequency', value: { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' }[fund.nav_frequency] },
          { label: 'Unit face value', value: formatMoney(fund.unit_face_value) },
          { label: 'Unit decimals', value: `${fund.unit_precision}, ${fund.unit_rounding === 'down' ? 'rounded down' : 'rounded half up'}` },
          { label: 'Unit classes', value: fund.classes_enabled ? s.classes.map((c) => c.code).join(', ') || 'Enabled, none added' : 'Not used' },
          { label: 'Settings', value: <><Link to={`/r/funds/${fund.id}?return_to=/funds/${fund.id}`}>Edit fund</Link>{fund.classes_enabled ? <> · <Link to={`/r/fund-classes?fund_id=${fund.id}`}>Unit classes</Link></> : null}</> },
        ]} />
      </section>
    </div>
  );
}
