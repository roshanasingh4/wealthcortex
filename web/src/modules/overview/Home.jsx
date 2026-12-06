import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  ArrowLeftRight,
  Banknote,
  Bell,
  CalendarClock,
  ChartLine,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Circle,
  CircleAlert,
  CircleCheck,
  CirclePlay,
  ClipboardList,
  FileSpreadsheet,
  GitCompareArrows,
  HandCoins,
  ListTodo,
  Plus,
  Receipt,
  ShieldAlert,
  ShoppingCart,
  Split,
  Tags,
  TrendingUp,
  UserCheck,
  Users,
  Wallet,
} from 'lucide-react';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatDate, formatMoney, formatPct, formatQty, signClass, signOf } from '../../lib/format.js';
import { useNav } from '../../shell/nav.js';
import { Badge, Card, DataTable, Delta, EmptyState, ErrorState, LinkButton, MetricCard, MetricRow, PageHeader, ProgressBar, SegmentedControl, Skeleton, StackedBar, Swatch, compactNumber, seriesColor } from '../../ui';
import { NOTE_ROLES } from '../notes/NotesPanel.jsx';
import { TaskList, TaskQuickAdd } from '../notes/TaskList.jsx';
import { FLOW_IN, FLOW_OUT, FlowChart, ValueChart, monthLabel } from './charts.jsx';
import { RoleHome } from './RoleHome.jsx';
import './home.css';

const count = (n, one, many) => `${formatQty(n)} ${n === 1 ? one : many}`;
const unsigned = (v) => String(v).replace('-', '');

/** The first module link whose label or path matches, else the fallback path. */
function findLink(groups, pattern, fallback) {
  for (const { links } of groups) {
    const hit = links.find((link) => pattern.test(link.label) || pattern.test(link.path));
    if (hit) return hit.path;
  }
  return fallback;
}

/** Headline cards show whole rupees; the exact figure is in the tooltip. */
function Whole({ value, currency, sign = false }) {
  return <span title={formatMoney(value, { currency, sign })}>{formatMoney(value, { currency, sign, decimals: 0 })}</span>;
}

function Metrics({ data, currency }) {
  const s = data.summary;
  const change = s.change_since_month_end;
  const hasChange = change !== null && change !== undefined;
  return (
    <MetricRow className="overview-metrics">
      <MetricCard
        label="Net value"
        icon={Wallet}
        value={
          <span data-testid="net-value">
            <Whole value={s.net_value} currency={currency} />
          </span>
        }
        delta={hasChange && s.change_since_month_end_pct ? <Delta value={s.change_since_month_end_pct} /> : undefined}
        hint={
          hasChange ? (
            <span data-testid="net-change" title={`${signOf(change) < 0 ? 'Down' : 'Up'} ${formatMoney(unsigned(change))} since ${formatDate(s.previous_month_end)}`}>
              since {formatDate(s.previous_month_end)}
            </span>
          ) : (
            `As of ${formatDate(data.as_of)}`
          )
        }
      />
      <MetricCard
        label="Unrealized gain"
        icon={TrendingUp}
        signValue={s.unrealized_gain}
        value={<Whole value={s.unrealized_gain} sign />}
        delta={s.unrealized_gain_pct !== null ? <Delta value={s.unrealized_gain_pct} /> : undefined}
        hint={<span title={`Cost ${formatMoney(s.cost)}`}>on cost of {compactNumber(Number(s.cost))}</span>}
      />
      <MetricCard label="Cash" icon={Banknote} value={<Whole value={s.cash} />} hint={s.cash_pct !== null ? `${formatPct(s.cash_pct)} of net value` : 'Cash and equivalents'} />
      <MetricCard
        label="Net capital flow this month"
        icon={ArrowLeftRight}
        signValue={s.net_flow_mtd}
        value={<Whole value={s.net_flow_mtd} sign />}
        hint={
          <span>
            <span className={signClass(s.net_flow_fytd)}>{formatMoney(s.net_flow_fytd, { sign: true, decimals: 0 })}</span> since {formatDate(s.fy_start)}
          </span>
        }
      />
      <MetricCard label="Active accounts" icon={Users} value={formatQty(s.accounts)} hint={`${count(s.owners, 'owner', 'owners')}, ${count(s.family_groups, 'family group', 'family groups')}`} to="/clients" />
    </MetricRow>
  );
}

function ProcessingStatus({ summary }) {
  const s = summary;
  if (!s.processing_date) {
    return (
      <Badge tone="warning" dot>
        Daily processing has not been run yet
      </Badge>
    );
  }
  if (s.processing_behind) {
    return (
      <Badge tone="warning" dot>
        Processed up to {formatDate(s.processing_date)}, behind the last business day ({formatDate(s.last_business_day)})
      </Badge>
    );
  }
  return (
    <Badge tone="positive" dot>
      Processed up to {formatDate(s.processing_date)}
    </Badge>
  );
}

const ATTENTION_ICONS = [
  [/^approval:/, UserCheck],
  [/^negative_cash/, Banknote],
  [/^stale_prices/, Tags],
  [/^pending_activation/, Users],
  [/^maturing_debt/, CalendarClock],
  [/^drawdown/, HandCoins],
  [/^open_alerts/, Bell],
  [/^overdue_tasks/, ListTodo],
  [/^constraint/, ShieldAlert],
  [/^import/, FileSpreadsheet],
  [/^corporate_actions/, Split],
  [/^fee_runs/, Receipt],
  [/^orders/, ShoppingCart],
  [/^recon/, GitCompareArrows],
  [/^processing/, CirclePlay],
];
const attentionIcon = (kind) => (ATTENTION_ICONS.find(([pattern]) => pattern.test(kind)) || [null, CircleAlert])[1];
const ATTENTION_SHOWN = 7;

function Attention({ rows }) {
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, ATTENTION_SHOWN);
  const hidden = rows.length - ATTENTION_SHOWN;
  return (
    <Card title="Needs attention" description={rows.length ? `${count(rows.length, 'item', 'items')} waiting on someone` : undefined} flush className="overview-attention">
      {rows.length ? (
        <>
          <ul className="overview-rows">
            {shown.map((row) => {
              const Icon = attentionIcon(row.kind);
              return (
                <li key={row.kind}>
                  <Link to={row.link} className="overview-row">
                    <Icon className="overview-row__icon" size={16} strokeWidth={1.75} aria-hidden="true" />
                    <span className="overview-row__label">{row.label}</span>
                    <span className="overview-row__count">{formatQty(row.count)}</span>
                    <ChevronRight className="overview-row__chevron" size={14} strokeWidth={1.75} aria-hidden="true" />
                  </Link>
                </li>
              );
            })}
          </ul>
          {hidden > 0 ? (
            <button type="button" className="overview-more" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? <ChevronUp size={14} strokeWidth={1.75} aria-hidden="true" /> : <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />}
              {all ? 'Show fewer' : `Show ${hidden} more`}
            </button>
          ) : null}
        </>
      ) : (
        <p className="overview-quiet">
          <CircleCheck size={16} strokeWidth={1.75} aria-hidden="true" />
          Nothing needs attention.
        </p>
      )}
    </Card>
  );
}

const RANGES = [
  { value: '6', label: '6M', ariaLabel: 'Last 6 months' },
  { value: '12', label: '1Y', ariaLabel: 'Last year' },
  { value: 'all', label: 'All', ariaLabel: 'All dates' },
];

function ValueOverTime({ series }) {
  const [range, setRange] = useState('12');
  const rows = useMemo(() => (range === 'all' ? series : series.slice(-(Number(range) + 1))), [series, range]);
  const drawable = rows.length > 1;
  return (
    <Card
      title="Value over time"
      description={drawable ? `Net value at month end, ${monthLabel(rows[0].date)} to ${monthLabel(rows[rows.length - 1].date)}` : 'Net value at month end'}
      actions={series.length > 7 ? <SegmentedControl size="sm" aria-label="Range" value={range} onChange={setRange} options={RANGES} /> : null}
      className="overview-value"
    >
      {drawable ? <ValueChart rows={rows} /> : <p className="overview-quiet overview-quiet--tall">The chart appears once daily values have been built for at least two month ends.</p>}
    </Card>
  );
}

function Allocation({ allocation }) {
  const rows = allocation.rows;
  return (
    <Card title="Allocation" description="Share of net value by asset class" className="overview-allocation">
      {rows.length ? (
        <>
          <StackedBar label="Allocation" height={10} segments={rows.map((r) => ({ key: r.code, label: r.label, value: r.weight_pct !== null && signOf(r.weight_pct) > 0 ? r.weight_pct : 0, display: formatPct(r.weight_pct) }))} />
          <table className="overview-legend">
            <thead>
              <tr>
                <th scope="col">Asset class</th>
                <th scope="col" className="num">
                  Weight
                </th>
                <th scope="col" className="num">
                  Value
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.code}>
                  <th scope="row">
                    <Swatch color={seriesColor(i)} />
                    {r.label}
                  </th>
                  <td className="num">{formatPct(r.weight_pct)}</td>
                  <td className="num">{formatMoney(r.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : (
        <p className="overview-quiet">Nothing is held on this date.</p>
      )}
    </Card>
  );
}

const securityCell = (row) => (
  <span className="overview-security">
    <Link to={`/securities/${row.security_id}`}>{row.security_name}</Link>
    {row.security_code ? <span className="overview-code">{row.security_code}</span> : null}
  </span>
);
const POSITION_COLUMNS = [
  { key: 'security_name', label: 'Security', render: securityCell },
  { key: 'market_value', label: 'Market value', format: 'money' },
  { key: 'gain_pct', label: 'Gain', format: (v) => formatPct(v, { sign: true }), align: 'right', signed: true },
];

function Flows({ flows }) {
  const hasFlows = flows.rows.some((r) => signOf(r.inflow) !== 0 || signOf(r.outflow) !== 0);
  return (
    <Card
      title="Capital flows by month"
      description={hasFlows ? `${monthLabel(flows.rows[0].month)} to ${monthLabel(flows.rows[flows.rows.length - 1].month)}` : undefined}
      className="overview-flows"
      footer={
        hasFlows ? (
          <dl className="overview-flowtotals">
            <div>
              <dt>
                <Swatch color={FLOW_IN} />
                In
              </dt>
              <dd className="num">{formatMoney(flows.totals.inflow)}</dd>
            </div>
            <div>
              <dt>
                <Swatch color={FLOW_OUT} />
                Out
              </dt>
              <dd className="num">{formatMoney(unsigned(flows.totals.outflow))}</dd>
            </div>
            <div>
              <dt>Net</dt>
              <dd className={`num ${signClass(flows.totals.net)}`}>{formatMoney(flows.totals.net, { sign: true })}</dd>
            </div>
          </dl>
        ) : null
      }
    >
      {hasFlows ? <FlowChart rows={flows.rows} /> : <p className="overview-quiet overview-quiet--tall">No capital was added or withdrawn in the last 12 months.</p>}
    </Card>
  );
}

/** Tone of a transaction type's badge: money in is positive, money out neutral, the rest info. */
function activityTone(row) {
  const s = signOf(row.net_amount);
  if (/DEPOSIT|DIVIDEND|INTEREST|SELL|SALE|REDEMPTION|MATURITY/i.test(row.type_code || '')) return s < 0 ? 'neutral' : 'positive';
  if (/WITHDRAW|FEE|TAX|CHARGE/i.test(row.type_code || '')) return 'warning';
  if (/BUY|PURCHASE|SUBSCRIPTION/i.test(row.type_code || '')) return 'info';
  return 'neutral';
}

function Activity({ rows, link }) {
  return (
    <Card
      title="Recent activity"
      description="The latest posted transactions"
      flush
      className="overview-activity"
      actions={
        <LinkButton to={link} size="sm" variant="ghost" iconRight={ChevronRight}>
          All transactions
        </LinkButton>
      }
    >
      {rows.length ? (
        <ul className="overview-rows">
          {rows.map((row) => (
            <li key={row.id} className="overview-act">
              <span className="overview-act__date">{formatDate(row.trade_date).replace(/ \d{4}$/, '')}</span>
              <Badge tone={activityTone(row)}>{row.type_name}</Badge>
              <span className="overview-act__what">
                <Link to={`/clients/accounts/${row.account_id}`} title={row.account_name}>
                  {row.account_code}
                </Link>
                {row.security_name ? <span className="overview-act__security">{row.security_name}</span> : null}
              </span>
              <span className={`num overview-act__amount ${signClass(row.net_amount)}`}>{formatMoney(row.net_amount, { sign: true })}</span>
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState compact icon={ArrowLeftRight} title="No transactions up to this date" />
      )}
    </Card>
  );
}

function MyTasks({ tasks, canWrite }) {
  return (
    <Card
      title="My open tasks"
      description={tasks.total ? count(tasks.total, 'task', 'tasks') : undefined}
      className="overview-tasks"
      actions={
        <LinkButton to="/tasks" size="sm" variant="ghost" iconRight={ChevronRight}>
          {tasks.total > tasks.rows.length ? `All ${tasks.total} tasks` : 'All tasks'}
        </LinkButton>
      }
    >
      {canWrite ? <TaskQuickAdd /> : null}
      <TaskList tasks={tasks.rows} empty="You have no open tasks." />
    </Card>
  );
}

function GettingStarted({ steps, links }) {
  const items = [
    { done: steps.has_firm, label: 'Add firm details', to: '/r/firms', help: 'The name on reports and the base currency.' },
    { done: steps.has_client, label: 'Add a client', to: '/clients', help: 'A family group, an owner and an account.' },
    { done: steps.has_security, label: 'Add a security', to: '/securities/new', help: 'Shares, funds, bonds or deposits the accounts will hold.' },
    { done: steps.has_transaction, label: 'Enter a transaction', to: links.transactions, help: 'Start with the capital deposit, then the purchases.' },
    { done: steps.has_processing, label: 'Run daily processing', to: links.processing, help: 'Sets the date the books are processed up to.' },
  ];
  const done = items.filter((item) => item.done).length;
  return (
    <Card title="Getting started" description="There are no transactions yet. These five steps put the first figures on this page." className="overview-start">
      <ProgressBar value={done} max={items.length} label={`${done} of ${items.length} done`} tone="positive" size="sm" />
      <ol className="overview-checklist">
        {items.map((item) => (
          <li key={item.label} className={item.done ? 'is-done' : undefined}>
            {item.done ? <CircleCheck className="overview-checklist__mark" size={18} strokeWidth={1.75} aria-hidden="true" /> : <Circle className="overview-checklist__mark" size={18} strokeWidth={1.5} aria-hidden="true" />}
            <span className="overview-checklist__text">
              <Link to={item.to}>{item.label}</Link>
              <span className="overview-checklist__help">{item.help}</span>
            </span>
            {item.done ? <Badge tone="positive">Done</Badge> : <ChevronRight className="overview-checklist__go" size={16} strokeWidth={1.75} aria-hidden="true" />}
          </li>
        ))}
      </ol>
    </Card>
  );
}

function HomeSkeleton() {
  return (
    <div className="overview" role="status" aria-label="Loading the day's figures">
      <span className="visually-hidden">Loading the day's figures</span>
      <MetricRow className="overview-metrics">
        {['Net value', 'Unrealized gain', 'Cash', 'Net capital flow this month', 'Active accounts'].map((label) => (
          <MetricCard key={label} label={label} loading />
        ))}
      </MetricRow>
      <div className="overview-grid">
        <div className="overview-value">
          <Skeleton width="100%" height={340} radius="var(--radius-lg)" />
        </div>
        <div className="overview-attention">
          <Skeleton width="100%" height={340} radius="var(--radius-lg)" />
        </div>
        <div className="overview-allocation">
          <Skeleton width="100%" height={280} radius="var(--radius-lg)" />
        </div>
        <div className="overview-holdings">
          <Skeleton width="100%" height={280} radius="var(--radius-lg)" />
        </div>
      </div>
    </div>
  );
}

/** The dashboard: what the coverage is worth, what needs doing, and where the money is. */
export function Home() {
  const coverage = useCoverage();
  const firm = useFirmContext();
  const { user } = useAuth();
  const { groups } = useNav();
  const canWrite = hasRole(user, ...NOTE_ROLES);
  const canPost = hasRole(user, 'admin', 'operations');

  // One request for the whole page; it refetches when the coverage or the as-of date changes.
  const overview = useQuery({
    queryKey: ['dashboard', 'overview', coverage.params],
    queryFn: () => api.get('/dashboard/overview', coverage.params),
  });

  if (overview.isPending) {
    return (
      <>
        <PageHeader title="Home" description="Loading the day's figures" />
        <HomeSkeleton />
      </>
    );
  }
  if (overview.error) {
    return (
      <>
        <PageHeader title="Home" />
        <ErrorState error={overview.error} title="The home page could not be loaded" onRetry={overview.refetch} />
      </>
    );
  }

  const data = overview.data;
  const started = data.getting_started;
  const links = { transactions: findLink(groups, /transaction/i, '/transactions'), processing: findLink(groups, /processing/i, '/processing') };
  const tasks = data.my_tasks || { rows: [], total: 0 };
  const currency = firm.base_currency || undefined;
  const header = (
    <PageHeader
      title="Home"
      description={`${data.scope_label} as of ${formatDate(data.as_of)}`}
      status={<ProcessingStatus summary={data.summary} />}
      actions={
        canPost ? (
          <LinkButton to={links.transactions} variant="primary" icon={Plus}>
            New transaction
          </LinkButton>
        ) : null
      }
    />
  );

  if (started && !started.has_transaction) {
    return (
      <>
        {header}
        <div className="overview">
          <Metrics data={data} currency={currency} />
          <RoleHome currency={currency} />
          <div className="overview-grid">
            <GettingStarted steps={started} links={links} />
            <Attention rows={data.attention} />
            <MyTasks tasks={tasks} canWrite={canWrite} />
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      {header}
      <div className="overview">
        <Metrics data={data} currency={currency} />
        <RoleHome currency={currency} />
        <div className="overview-grid">
          <ValueOverTime series={data.aum_series} />
          <Attention rows={data.attention} />
          <Allocation allocation={data.allocation} />

          <Card
            title="Top holdings"
            description="Largest positions by market value"
            flush
            className="overview-holdings"
            actions={
              <LinkButton to="/portfolio/holdings" size="sm" variant="ghost" iconRight={ChevronRight}>
                All holdings
              </LinkButton>
            }
          >
            <DataTable
              frame={false}
              density="compact"
              maxHeight="none"
              rowKey="security_id"
              columns={[
                { key: 'security_name', label: 'Security', render: securityCell },
                { key: 'market_value', label: 'Market value', format: 'money' },
                { key: 'weight_pct', label: 'Weight', format: 'pct' },
                { key: 'unrealized_gain', label: 'Unrealized gain', format: (v) => formatMoney(v, { sign: true }), align: 'right', signed: true },
              ]}
              rows={data.top_holdings}
              empty={{ icon: ChartLine, title: 'No holdings on this date', description: 'Pick a later as-of date in the bar at the top.' }}
            />
          </Card>

          <Flows flows={data.flows} />

          <Card
            title="Top clients"
            description="Family groups by net value"
            flush
            className="overview-clients"
            actions={
              <LinkButton to="/clients" size="sm" variant="ghost" iconRight={ChevronRight}>
                All clients
              </LinkButton>
            }
          >
            <DataTable
              frame={false}
              density="compact"
              maxHeight="none"
              columns={[
                {
                  key: 'label',
                  label: 'Family group',
                  render: (row) => (
                    <span className="overview-security">
                      <span className="truncate">{row.label}</span>
                      <span className="overview-count">{count(row.accounts, 'account', 'accounts')}</span>
                    </span>
                  ),
                },
                { key: 'net_value', label: 'Net value', format: 'money' },
                { key: 'weight_pct', label: 'Share', format: 'pct' },
              ]}
              rows={data.top_clients.rows}
              empty={{ icon: Users, title: 'No client has a value on this date', description: 'Pick a later as-of date or a wider coverage in the bar at the top.' }}
            />
          </Card>

          <Card title="Best positions" description="Highest gain on cost" flush className="overview-best">
            <DataTable frame={false} density="compact" maxHeight="none" rowKey="security_id" columns={POSITION_COLUMNS} rows={data.best_worst.best} empty={{ icon: TrendingUp, title: 'No position is showing a gain' }} />
          </Card>
          <Card title="Worst positions" description="Largest loss on cost" flush className="overview-worst">
            <DataTable frame={false} density="compact" maxHeight="none" rowKey="security_id" columns={POSITION_COLUMNS} rows={data.best_worst.worst} empty={{ icon: TrendingUp, title: 'No position is showing a loss' }} />
          </Card>

          <Activity rows={data.recent_activity} link="/transactions" />
          <MyTasks tasks={tasks} canWrite={canWrite} />

          {data.new_accounts.length ? (
            <Card title="New accounts in the last 90 days" description={count(data.new_accounts.length, 'account', 'accounts')} flush className="overview-new" icon={ClipboardList}>
              <DataTable
                frame={false}
                density="compact"
                maxHeight="none"
                columns={[
                  { key: 'inception_date', label: 'Opened', format: 'date', width: 120 },
                  { key: 'code', label: 'Account', width: 130, mono: true, render: (row) => <Link to={`/clients/accounts/${row.id}`}>{row.code}</Link> },
                  { key: 'name', label: 'Name' },
                  { key: 'family_group_name', label: 'Family group' },
                  { key: 'net_value', label: 'Net value', format: 'money' },
                ]}
                rows={data.new_accounts}
              />
            </Card>
          ) : null}
        </div>
      </div>
    </>
  );
}
