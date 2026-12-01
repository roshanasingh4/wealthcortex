import { useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { signClass } from '../lib/format.js';
import './layout.css';

/**
 * The title row of every page. Also sets the browser tab title.
 *
 * <PageHeader title="Fee templates" description="Rules used to bill each account."
 *             back={{ to: '/fees', label: 'Fees' }}
 *             actions={<Button variant="primary">New fee template</Button>} />
 *
 * `status` takes a node shown beside the title (usually a <StatusBadge />).
 */
export function PageHeader({ title, description, actions, back, status }) {
  useEffect(() => {
    if (typeof title === 'string') document.title = `${title} | WealthCortex`;
  }, [title]);
  return (
    <header className="wc-pagehead">
      <div className="wc-pagehead__main">
        {back ? (
          <Link className="wc-pagehead__back" to={back.to}>
            Back to {back.label}
          </Link>
        ) : null}
        <div className="wc-pagehead__titleline">
          <h1>{title}</h1>
          {status}
        </div>
        {description ? <p className="wc-pagehead__desc">{description}</p> : null}
      </div>
      {actions ? <div className="wc-pagehead__actions">{actions}</div> : null}
    </header>
  );
}

/**
 * A row of filters and actions above a table.
 * <Toolbar>
 *   <TextInput ... /> <Select ... />
 *   <ToolbarSpacer />
 *   <Button>Export CSV</Button>
 * </Toolbar>
 */
export function Toolbar({ children, className, ...rest }) {
  return (
    <div className={['wc-toolbar', className].filter(Boolean).join(' ')} role="group" {...rest}>
      {children}
    </div>
  );
}

/** Pushes whatever follows it to the right edge of a Toolbar. */
export function ToolbarSpacer() {
  return <span className="wc-toolbar__spacer" />;
}

/**
 * const [tab, setTab] = useState('lots');
 * <Tabs value={tab} onChange={setTab}
 *       tabs={[{ id: 'lots', label: 'Tax lots' }, { id: 'income', label: 'Income', count: 4 }]} />
 * {tab === 'lots' ? <Lots /> : <Income />}
 * Left/Right arrows move between tabs.
 */
export function Tabs({ tabs, value, onChange, label }) {
  const refs = useRef({});
  const move = (e, index) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = tabs[(index + step + tabs.length) % tabs.length];
    onChange(next.id);
    if (refs.current[next.id]) refs.current[next.id].focus();
  };
  return (
    <div className="wc-tabs" role="tablist" aria-label={label}>
      {tabs.map((tab, index) => {
        const selected = tab.id === value;
        return (
          <button
            key={tab.id}
            ref={(el) => {
              refs.current[tab.id] = el;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            className={['wc-tabs__tab', selected && 'is-selected'].filter(Boolean).join(' ')}
            onClick={() => onChange(tab.id)}
            onKeyDown={(e) => move(e, index)}
          >
            {tab.label}
            {tab.count !== undefined && tab.count !== null ? <span className="wc-tabs__count">{tab.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Label and value pairs for detail views.
 * <KeyValue columns={3} items={[
 *   { label: 'Account code', value: account.code },
 *   { label: 'Opened', value: formatDate(account.opened_on) },
 * ]} />
 * Items with `hidden: true` are skipped; empty values show a dash.
 */
export function KeyValue({ items, columns = 2 }) {
  return (
    <dl className="wc-kv" style={{ '--wc-kv-cols': columns }}>
      {items
        .filter((item) => item && !item.hidden)
        .map((item) => (
          <div className="wc-kv__item" key={item.label}>
            <dt>{item.label}</dt>
            <dd>{item.value === null || item.value === undefined || item.value === '' ? '—' : item.value}</dd>
          </div>
        ))}
    </dl>
  );
}

/**
 * One summary figure. Place several in a <StatRow>.
 * <StatRow>
 *   <Stat label="Market value" value={formatMoney(s.market_value)} />
 *   <Stat label="Unrealized gain" value={formatMoney(s.gain)} signValue={s.gain} hint="Since inception" />
 * </StatRow>
 * `signValue` colours the figure by the sign of that number.
 */
export function Stat({ label, value, hint, signValue }) {
  return (
    <div className="wc-stat">
      <dt className="wc-stat__label">{label}</dt>
      <dd className={['wc-stat__value', signValue !== undefined && signClass(signValue)].filter(Boolean).join(' ')}>{value}</dd>
      {hint ? <dd className="wc-stat__hint">{hint}</dd> : null}
    </div>
  );
}

/** Lays Stats out in a ruled row. */
export function StatRow({ children }) {
  return <dl className="wc-statrow">{children}</dl>;
}
