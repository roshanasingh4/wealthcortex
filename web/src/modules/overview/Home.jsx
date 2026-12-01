import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatDate, formatMoney, formatPct, formatQty, signClass, signOf } from '../../lib/format.js';
import { useNav } from '../../shell/nav.js';
import { DataTable, ErrorState, Spinner } from '../../ui';
import { NOTE_ROLES } from '../notes/NotesPanel.jsx';
import { TaskList, TaskQuickAdd } from '../notes/TaskList.jsx';
import { FlowChart, ValueChart, monthLabel } from './charts.jsx';
import './home.css';

const count = (n, one, many) => `${formatQty(n)} ${n === 1 ? one : many}`;

/** The first module link whose label or path matches, else the fallback path. */
function findLink(groups, pattern, fallback) {
  for (const { links } of groups) {
    const hit = links.find((link) => pattern.test(link.label) || pattern.test(link.path));
    if (hit) return hit.path;
  }
  return fallback;
}

function Headline({ data, currency }) {
  const s = data.summary;
  const change = s.change_since_month_end;
  return (
    <header className="overview-top">
      <h1 className="visually-hidden">Home</h1>
      <div className="overview-top__main">
        <p className="overview-top__value" data-testid="net-value">{formatMoney(s.net_value, { currency })}</p>
        <p className="overview-top__caption">
          Net value of {data.scope_label} as of {formatDate(data.as_of)}
          {change !== null && change !== undefined ? (
            <>
              , <span className={signClass(change)}>{signOf(change) < 0 ? 'down' : 'up'} {formatMoney(String(change).replace('-', ''))}{s.change_since_month_end_pct ? ` (${formatPct(String(s.change_since_month_end_pct).replace('-', ''))})` : ''}</span> since {formatDate(s.previous_month_end)}
            </>
          ) : null}
        </p>
      </div>
      <dl className="overview-top__figures">
        <div>
          <dt>Cost</dt>
          <dd className="num">{formatMoney(s.cost)}</dd>
        </div>
        <div>
          <dt>Unrealized gain</dt>
          <dd className={`num ${signClass(s.unrealized_gain)}`}>
            {formatMoney(s.unrealized_gain, { sign: true })}
            {s.unrealized_gain_pct !== null ? <span className="overview-top__pct"> {formatPct(s.unrealized_gain_pct, { sign: true })}</span> : null}
          </dd>
        </div>
        <div>
          <dt>Cash</dt>
          <dd className="num">
            {formatMoney(s.cash)}
            {s.cash_pct !== null ? <span className="overview-top__pct"> {formatPct(s.cash_pct)}</span> : null}
          </dd>
        </div>
      </dl>
    </header>
  );
}

function Facts({ summary }) {
  const s = summary;
  return (
    <p className="overview-facts">
      {count(s.accounts, 'active account', 'active accounts')}, {count(s.owners, 'owner', 'owners')}, {count(s.family_groups, 'family group', 'family groups')}.
      {' '}Net capital flow this month <span className={`num ${signClass(s.net_flow_mtd)}`}>{formatMoney(s.net_flow_mtd, { sign: true })}</span>,
      {' '}since {formatDate(s.fy_start)} <span className={`num ${signClass(s.net_flow_fytd)}`}>{formatMoney(s.net_flow_fytd, { sign: true })}</span>.
      {' '}
      {s.processing_date ? (
        <>
          Processed up to {formatDate(s.processing_date)}
          {s.processing_behind ? <span className="overview-facts__behind">, behind the last business day ({formatDate(s.last_business_day)})</span> : null}.
        </>
      ) : (
        <span className="overview-facts__behind">Daily processing has not been run yet.</span>
      )}
    </p>
  );
}

function Attention({ rows }) {
  return (
    <section aria-labelledby="overview-attention" className="overview-region">
      <h2 id="overview-attention">Needs attention</h2>
      {rows.length ? (
        <ul className="overview-attention">
          {rows.map((row) => (
            <li key={row.kind}>
              <span className="num overview-attention__count">{formatQty(row.count)}</span>
              <Link to={row.link}>{row.label}</Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="overview-quiet">Nothing needs attention.</p>
      )}
    </section>
  );
}

function Allocation({ allocation }) {
  const rows = allocation.rows;
  if (!rows.length) return <p className="overview-quiet">Nothing is held on this date.</p>;
  const drawable = rows.filter((r) => r.weight_pct !== null && signOf(r.weight_pct) > 0);
  return (
    <>
      {drawable.length ? (
        <div className="overview-bar" role="img" aria-label={`Allocation: ${drawable.map((r) => `${r.label} ${formatPct(r.weight_pct)}`).join(', ')}`}>
          {drawable.map((r) => (
            <span key={r.code} className={`overview-bar__part overview-series-${rows.indexOf(r) % 8}`} style={{ flexGrow: Number(r.weight_pct) }} title={`${r.label} ${formatPct(r.weight_pct)}`} />
          ))}
        </div>
      ) : null}
      <table className="overview-legend">
        <thead>
          <tr>
            <th scope="col">Asset class</th>
            <th scope="col" className="num">Value</th>
            <th scope="col" className="num">Weight</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.code}>
              <th scope="row">
                <span className={`overview-swatch overview-series-${i % 8}`} aria-hidden="true" />
                {r.label}
              </th>
              <td className="num">{formatMoney(r.value)}</td>
              <td className="num">{formatPct(r.weight_pct)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

const securityLink = (row) => <Link to={`/securities/${row.security_id}`}>{row.security_name}</Link>;
const POSITION_COLUMNS = [
  { key: 'security_name', label: 'Security', render: securityLink },
  { key: 'market_value', label: 'Market value', format: 'money' },
  { key: 'gain_pct', label: 'Gain', format: (v) => formatPct(v, { sign: true }), align: 'right', signed: true },
];

function GettingStarted({ steps, links }) {
  const items = [
    { done: steps.has_firm, label: 'Add firm details', to: '/r/firms', help: 'The name on reports and the base currency.' },
    { done: steps.has_client, label: 'Add a client', to: '/clients', help: 'A family group, an owner and an account.' },
    { done: steps.has_security, label: 'Add a security', to: '/securities/new', help: 'Shares, funds, bonds or deposits the accounts will hold.' },
    { done: steps.has_transaction, label: 'Enter a transaction', to: links.transactions, help: 'Start with the capital deposit, then the purchases.' },
    { done: steps.has_processing, label: 'Run daily processing', to: links.processing, help: 'Sets the date the books are processed up to.' },
  ];
  return (
    <section aria-labelledby="overview-start" className="overview-region">
      <h2 id="overview-start">Getting started</h2>
      <p className="overview-quiet">There are no transactions yet. These five steps put the first figures on this page.</p>
      <ol className="overview-start">
        {items.map((item, i) => (
          <li key={item.label} className={item.done ? 'is-done' : undefined}>
            <span className="num overview-start__n">{i + 1}</span>
            <Link to={item.to}>{item.label}</Link>
            <span className="muted">{item.done ? 'Done' : item.help}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function MyTasks({ tasks, canWrite }) {
  return (
    <section aria-labelledby="overview-tasks" className="overview-region">
      <div className="overview-regionhead">
        <h2 id="overview-tasks">My open tasks</h2>
        <Link to="/tasks">{tasks.total > tasks.rows.length ? `All ${tasks.total} tasks` : 'All tasks'}</Link>
      </div>
      {canWrite ? <TaskQuickAdd /> : null}
      <TaskList tasks={tasks.rows} empty="You have no open tasks." />
    </section>
  );
}

/** The day's ledger: what the coverage is worth, what needs doing, and where the money is. */
export function Home() {
  const coverage = useCoverage();
  const firm = useFirmContext();
  const { user } = useAuth();
  const { groups } = useNav();
  const canWrite = hasRole(user, ...NOTE_ROLES);

  useEffect(() => {
    document.title = 'Home | WealthCortex';
  }, []);

  // One request for the whole page; it refetches when the coverage or the as-of date changes.
  const overview = useQuery({
    queryKey: ['dashboard', 'overview', coverage.params],
    queryFn: () => api.get('/dashboard/overview', coverage.params),
  });

  if (overview.isPending) {
    return (
      <>
        <h1 className="visually-hidden">Home</h1>
        <Spinner label="Loading the day's figures" />
      </>
    );
  }
  if (overview.error) {
    return (
      <>
        <h1 className="visually-hidden">Home</h1>
        <ErrorState error={overview.error} title="The home page could not be loaded" onRetry={overview.refetch} />
      </>
    );
  }

  const data = overview.data;
  const started = data.getting_started;
  const links = { transactions: findLink(groups, /transaction/i, '/transactions'), processing: findLink(groups, /processing/i, '/processing') };
  const tasks = data.my_tasks || { rows: [], total: 0 };

  if (started && !started.has_transaction) {
    return (
      <div className="overview">
        <Headline data={data} currency={firm.base_currency || undefined} />
        <Attention rows={data.attention} />
        <GettingStarted steps={started} links={links} />
        <MyTasks tasks={tasks} canWrite={canWrite} />
      </div>
    );
  }

  const flows = data.flows;
  const hasFlows = flows.rows.some((r) => signOf(r.inflow) !== 0 || signOf(r.outflow) !== 0);

  return (
    <div className="overview">
      <Headline data={data} currency={firm.base_currency || undefined} />
      <Facts summary={data.summary} />
      <Attention rows={data.attention} />

      <div className="overview-columns overview-region">
        <div className="overview-column">
          <section aria-labelledby="overview-allocation">
            <h2 id="overview-allocation">Allocation</h2>
            <Allocation allocation={data.allocation} />
          </section>
          <section aria-labelledby="overview-value">
            <h2 id="overview-value">Value at month end</h2>
            {data.aum_series.length > 1 ? (
              <ValueChart rows={data.aum_series} />
            ) : (
              <p className="overview-quiet">The line appears once daily values have been built for at least two month ends.</p>
            )}
          </section>
        </div>
        <div className="overview-column">
          <section aria-labelledby="overview-holdings">
            <h2 id="overview-holdings">Top holdings</h2>
            <DataTable
              maxHeight="none"
              rowKey="security_id"
              columns={[
                { key: 'security_name', label: 'Security', render: securityLink },
                { key: 'market_value', label: 'Market value', format: 'money' },
                { key: 'weight_pct', label: 'Weight', format: 'pct' },
                { key: 'unrealized_gain', label: 'Unrealized gain', format: 'money', signed: true },
              ]}
              rows={data.top_holdings}
              empty={{ title: 'No holdings on this date', description: 'Pick a later as-of date in the bar at the top.' }}
            />
          </section>
          <section aria-labelledby="overview-flows">
            <h2 id="overview-flows">Capital flows by month</h2>
            {hasFlows ? (
              <>
                <FlowChart rows={flows.rows} />
                <p className="overview-chartnote">
                  {monthLabel(flows.rows[0].month)} to {monthLabel(flows.rows[flows.rows.length - 1].month)}: in <span className="num num-pos">{formatMoney(flows.totals.inflow)}</span>, out{' '}
                  <span className="num num-neg">{formatMoney(String(flows.totals.outflow).replace('-', ''))}</span>, net{' '}
                  <span className={`num ${signClass(flows.totals.net)}`}>{formatMoney(flows.totals.net, { sign: true })}</span>.
                </p>
              </>
            ) : (
              <p className="overview-quiet">No capital was added or withdrawn in the last 12 months.</p>
            )}
          </section>
        </div>
      </div>

      <section aria-labelledby="overview-clients" className="overview-region">
        <h2 id="overview-clients">Top clients</h2>
        <DataTable
          maxHeight="none"
          columns={[
            { key: 'label', label: 'Family group' },
            { key: 'accounts', label: 'Accounts', format: 'qty' },
            { key: 'net_value', label: 'Net value', format: 'money' },
            { key: 'weight_pct', label: 'Share of total', format: 'pct' },
          ]}
          rows={data.top_clients.rows}
          empty={{ title: 'No client has a value on this date', description: 'Pick a later as-of date or a wider coverage in the bar at the top.' }}
        />
      </section>

      <div className="overview-columns overview-region">
        <section aria-labelledby="overview-best">
          <h2 id="overview-best">Best positions</h2>
          <DataTable maxHeight="none" rowKey="security_id" columns={POSITION_COLUMNS} rows={data.best_worst.best} empty={{ title: 'No position is showing a gain' }} />
        </section>
        <section aria-labelledby="overview-worst">
          <h2 id="overview-worst">Worst positions</h2>
          <DataTable maxHeight="none" rowKey="security_id" columns={POSITION_COLUMNS} rows={data.best_worst.worst} empty={{ title: 'No position is showing a loss' }} />
        </section>
      </div>

      <section aria-labelledby="overview-activity" className="overview-region">
        <h2 id="overview-activity">Recent activity</h2>
        <DataTable
          maxHeight="none"
          columns={[
            { key: 'trade_date', label: 'Date', format: 'date', width: 110 },
            { key: 'account_code', label: 'Account', width: 120, render: (row) => <Link to={`/clients/accounts/${row.account_id}`} title={row.account_name}>{row.account_code}</Link> },
            { key: 'type_name', label: 'Transaction', width: 180 },
            { key: 'security_name', label: 'Security' },
            { key: 'quantity', label: 'Quantity', format: 'qty' },
            { key: 'net_amount', label: 'Cash in or out', format: 'money', signed: true },
          ]}
          rows={data.recent_activity}
          empty={{ title: 'No transactions up to this date' }}
        />
      </section>

      {data.new_accounts.length ? (
        <section aria-labelledby="overview-new" className="overview-region">
          <h2 id="overview-new">New accounts in the last 90 days</h2>
          <DataTable
            maxHeight="none"
            columns={[
              { key: 'inception_date', label: 'Opened', format: 'date', width: 110 },
              { key: 'code', label: 'Account', width: 120, render: (row) => <Link to={`/clients/accounts/${row.id}`}>{row.code}</Link> },
              { key: 'name', label: 'Name' },
              { key: 'family_group_name', label: 'Family group' },
              { key: 'net_value', label: 'Net value', format: 'money' },
            ]}
            rows={data.new_accounts}
          />
        </section>
      ) : null}

      <MyTasks tasks={tasks} canWrite={canWrite} />
    </div>
  );
}
