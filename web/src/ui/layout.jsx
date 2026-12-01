import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDownRight, ArrowLeft, ArrowUpRight, Check, ChevronDown, ChevronRight, Minus, X } from 'lucide-react';
import { signClass } from '../lib/format.js';
import { cx } from './cx.js';
import { DropdownMenu, MenuItem, Popover } from './overlay.jsx';
import { setPageTitle } from './pageTitle.js';
import './layout.css';

/**
 * The title row of every page. Also sets the browser tab title and the last breadcrumb
 * in the top bar.
 *
 * <PageHeader title="Fee templates" description="Rules used to bill each account."
 *             status={<StatusBadge status="pending" />}
 *             actions={<Button variant="primary">New fee template</Button>} />
 *
 * status       a node beside the title (usually a <StatusBadge />)
 * actions      buttons at the right; one primary at most, and it goes last
 * back         { to, label } renders a "Back to <label>" link above the title
 * breadcrumbs  [{ label, to? }] for pages that need their own trail above the title;
 *              most pages do not, because the top bar already shows where you are
 * meta         a quiet line under the description (ids, dates)
 * children     rendered under the header, inside it (Tabs go here on detail pages)
 */
export function PageHeader({ title, description, actions, back, status, breadcrumbs, meta, children }) {
  useEffect(() => {
    if (typeof title === 'string') document.title = `${title} | WealthCortex`;
    setPageTitle(typeof title === 'string' ? title : '');
    return () => setPageTitle('');
  }, [title]);
  return (
    <header className={cx('wc-pagehead', children && 'wc-pagehead--with-tabs')}>
      <div className="wc-pagehead__row">
        <div className="wc-pagehead__main">
          {breadcrumbs && breadcrumbs.length ? (
            <nav className="wc-crumbs wc-pagehead__crumbs" aria-label="Breadcrumb">
              {breadcrumbs.map((crumb, index) => (
                <Fragment key={`${crumb.label}-${index}`}>
                  {index ? <ChevronRight size={12} aria-hidden="true" /> : null}
                  {crumb.to ? <Link to={crumb.to}>{crumb.label}</Link> : <span>{crumb.label}</span>}
                </Fragment>
              ))}
            </nav>
          ) : null}
          {back ? (
            <Link className="wc-pagehead__back" to={back.to}>
              <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
              Back to {back.label}
            </Link>
          ) : null}
          <div className="wc-pagehead__titleline">
            <h1>{title}</h1>
            {status}
          </div>
          {description ? <p className="wc-pagehead__desc">{description}</p> : null}
          {meta ? <div className="wc-pagehead__meta">{meta}</div> : null}
        </div>
        {actions ? <div className="wc-pagehead__actions">{actions}</div> : null}
      </div>
      {children}
    </header>
  );
}

/**
 * A plain row of controls above a table. Prefer <FilterBar> for search and filters;
 * Toolbar stays for rows that are not filters (layout switches, bulk actions).
 * <Toolbar>
 *   <Select ... /> <Checkbox ... />
 *   <ToolbarSpacer />
 *   <Button>Export CSV</Button>
 * </Toolbar>
 */
export function Toolbar({ children, className, ...rest }) {
  return (
    <div className={cx('wc-toolbar', className)} role="group" {...rest}>
      {children}
    </div>
  );
}

/** Pushes whatever follows it to the right edge of a Toolbar or FilterBar. */
export function ToolbarSpacer() {
  return <span className="wc-toolbar__spacer" />;
}

/**
 * The row above a table: search first, then filter chips, then (right-aligned) view
 * options and export.
 *
 * <FilterBar aria-label="Filters" onClear={anyFilter ? clearAll : undefined}
 *            actions={<Button icon={Download}>Export</Button>}>
 *   <SearchInput value={q} onChange={setQ} placeholder="Search brokers" aria-label="Search brokers" />
 *   <FilterChip label="Status" value={status} onChange={setStatus} options={statuses} />
 *   <FilterChip label="Active" value={active} onChange={setActive} options={yesNo} />
 * </FilterBar>
 *
 * `onClear` shows a "Clear filters" button; pass it only while a filter is set.
 */
export function FilterBar({ children, actions, onClear, className, ...rest }) {
  return (
    <div className={cx('wc-filterbar', className)} role="group" {...rest}>
      <div className="wc-filterbar__filters">
        {children}
        {onClear ? (
          <button type="button" className="wc-filterbar__clear" onClick={onClear}>
            Clear filters
          </button>
        ) : null}
      </div>
      {actions ? <div className="wc-filterbar__actions">{actions}</div> : null}
    </div>
  );
}

/**
 * A filter as a chip: it shows its label, and its value once set, with a clear ×.
 *
 * <FilterChip label="Status" value={status} onChange={setStatus}
 *             options={[{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }]} />
 *
 * With `options` it opens a menu and calls onChange(value); clearing calls onChange('').
 * For anything else (a record picker, a date range) pass children and say what is set:
 *
 * <FilterChip label="Broker" valueLabel={broker?.label} onClear={() => setBroker(null)}>
 *   {({ close }) => <RefPicker resource="brokers" value={broker?.id} onChange={(id, o) => { setBroker(o); close(); }} />}
 * </FilterChip>
 *
 * `icon` is a lucide icon shown before the label. The accessible name is
 * "Filter by <label>" unless you pass aria-label.
 */
export function FilterChip({ label, value, onChange, options, valueLabel, onClear, icon: Icon, children, width, 'aria-label': ariaLabel, disabled = false }) {
  const [open, setOpen] = useState(false);
  const list = options || [];
  const hit = list.find((option) => String(option.value) === String(value ?? ''));
  const shown = valueLabel ?? (hit ? hit.label ?? String(hit.value) : value !== null && value !== undefined && value !== '' && !options ? String(value) : null);
  const isSet = shown !== null && shown !== undefined && shown !== '';
  const clear = () => {
    if (onClear) onClear();
    else if (onChange) onChange('');
  };

  const trigger = (
    <button type="button" className="wc-chip__main" aria-label={ariaLabel || `Filter by ${String(label).toLowerCase()}`} disabled={disabled}>
      {Icon ? <Icon size={14} strokeWidth={1.75} aria-hidden="true" /> : null}
      <span className="wc-chip__label">{label}</span>
      {isSet ? <span className="wc-chip__value">{shown}</span> : <ChevronDown className="wc-chip__chevron" size={14} strokeWidth={1.75} aria-hidden="true" />}
    </button>
  );

  return (
    <span className={cx('wc-chip', isSet && 'is-set', open && 'is-open')}>
      {options ? (
        <DropdownMenu trigger={trigger} label={String(label)} open={open} onOpenChange={setOpen} width={width}>
          {list.map((option) => (
            <MenuItem key={String(option.value)} checked={String(option.value) === String(value ?? '')} disabled={option.disabled} onSelect={() => onChange && onChange(option.value)}>
              {option.label ?? String(option.value)}
            </MenuItem>
          ))}
        </DropdownMenu>
      ) : (
        <Popover trigger={trigger} label={String(label)} open={open} onOpenChange={setOpen} width={width || 280}>
          {children}
        </Popover>
      )}
      {isSet && !disabled ? (
        <button type="button" className="wc-chip__clear" onClick={clear} aria-label={`Clear ${String(label).toLowerCase()} filter`}>
          <X size={12} strokeWidth={2} aria-hidden="true" />
        </button>
      ) : null}
    </span>
  );
}

/**
 * const [tab, setTab] = useState('lots');
 * <Tabs value={tab} onChange={setTab}
 *       tabs={[{ id: 'lots', label: 'Tax lots' }, { id: 'income', label: 'Income', count: 4 }]} />
 * {tab === 'lots' ? <Lots /> : <Income />}
 * Underlined tabs; `count` shows as a small badge, `icon` is a lucide icon.
 * Left/Right arrows move between tabs.
 */
export function Tabs({ tabs, value, onChange, label, className }) {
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
    <div className={cx('wc-tabs', className)} role="tablist" aria-label={label}>
      {tabs.map((tab, index) => {
        const selected = tab.id === value;
        const Icon = tab.icon;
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
            className={cx('wc-tabs__tab', selected && 'is-selected')}
            onClick={() => onChange(tab.id)}
            onKeyDown={(e) => move(e, index)}
          >
            {Icon ? <Icon size={14} strokeWidth={1.75} aria-hidden="true" /> : null}
            {tab.label}
            {tab.count !== undefined && tab.count !== null ? <span className="wc-tabs__count">{tab.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Label and value pairs for detail views: a grid with the label above each value.
 * <KeyValue columns={3} items={[
 *   { label: 'Account code', value: account.code, mono: true },
 *   { label: 'Opened', value: formatDate(account.opened_on) },
 * ]} />
 * Items with `hidden: true` are skipped; empty values show a dash; `mono` sets the value
 * in the monospace face (codes, ISINs); `span` makes an item wider.
 * `card` puts the grid in a bordered card, with an optional `title`.
 * `layout="rows"` gives the label-left, value-right rows for narrow side panels.
 */
export function KeyValue({ items, columns = 2, card = false, title, layout = 'grid', className }) {
  const list = (
    <dl className={cx('wc-kv', layout === 'rows' && 'wc-kv--rows', !card && className)} style={{ '--wc-kv-cols': columns }}>
      {items
        .filter((item) => item && !item.hidden)
        .map((item) => (
          <div className="wc-kv__item" key={item.label} style={item.span ? { gridColumn: `span ${item.span}` } : undefined}>
            <dt>{item.label}</dt>
            <dd className={item.mono ? 'mono' : undefined}>{item.value === null || item.value === undefined || item.value === '' ? '—' : item.value}</dd>
          </div>
        ))}
    </dl>
  );
  if (!card) return list;
  return (
    <Card title={title} className={className}>
      {list}
    </Card>
  );
}

function deltaTone(delta, tone) {
  if (tone) return tone;
  const text = typeof delta === 'string' || typeof delta === 'number' ? String(delta).trim() : '';
  if (/^[-−]/.test(text)) return 'negative';
  if (/^\+/.test(text)) return 'positive';
  return 'neutral';
}

/**
 * One headline figure in a card. Place three to five in a <MetricRow>.
 *
 * <MetricRow>
 *   <MetricCard label="Net value" value={formatMoney(s.net_value, { currency })} delta="+2.39%" hint="since 30 Apr 2025" icon={Wallet} />
 *   <MetricCard label="Unrealized gain" value={formatMoney(s.gain, { sign: true })} signValue={s.gain} delta={formatPct(s.gain_pct, { sign: true })} />
 * </MetricRow>
 *
 * delta      a short figure shown as a coloured chip with an arrow ("+2.39%"), or a node
 * deltaTone  'positive' | 'negative' | 'neutral'; left out, it follows the sign delta starts with
 * hint       a quiet line beside the chip or under the value
 * icon       a lucide icon in the corner
 * signValue  colours the value itself by the sign of this number (gains and losses only)
 * to         makes the whole card a link
 * loading    shows skeleton blocks instead of the value
 */
export function MetricCard({ label, value, delta, deltaTone: tone, hint, icon: Icon, signValue, to, loading = false, size = 'md', className }) {
  const resolved = deltaTone(delta, tone);
  const Arrow = resolved === 'positive' ? ArrowUpRight : resolved === 'negative' ? ArrowDownRight : Minus;
  const isText = typeof delta === 'string' || typeof delta === 'number';
  const body = (
    <>
      <dt className="wc-metric__label wc-stat__label">
        {label}
        {Icon ? <Icon className="wc-metric__icon" size={16} strokeWidth={1.5} aria-hidden="true" /> : null}
      </dt>
      {loading ? (
        <dd className="wc-metric__value" aria-hidden="true">
          <span className="wc-skeleton" style={{ display: 'block', width: '62%', height: 22, margin: '3px 0' }} />
        </dd>
      ) : (
        <dd className={cx('wc-metric__value wc-stat__value', signValue !== undefined && signClass(signValue))}>{value}</dd>
      )}
      {!loading && ((delta !== undefined && delta !== null && delta !== '') || hint) ? (
        <dd className="wc-metric__foot wc-stat__hint">
          {delta !== undefined && delta !== null && delta !== '' ? (
            isText ? (
              <span className={`wc-delta wc-delta--${resolved}`}>
                <Arrow size={12} strokeWidth={2.25} aria-hidden="true" />
                {String(delta).replace(/^[+\-−]\s?/, '')}
                <span className="visually-hidden">{resolved === 'positive' ? ' up' : resolved === 'negative' ? ' down' : ''}</span>
              </span>
            ) : (
              delta
            )
          ) : null}
          {hint ? <span className="wc-metric__hint">{hint}</span> : null}
        </dd>
      ) : null}
    </>
  );
  const cls = cx('wc-metric wc-stat', size === 'lg' && 'wc-metric--lg', to && 'wc-metric--link', className);
  if (to) {
    return (
      <div className={cls}>
        <Link to={to} className="wc-metric__link" aria-label={typeof label === 'string' ? label : undefined} />
        {body}
      </div>
    );
  }
  return <div className={cls}>{body}</div>;
}

/** Lays MetricCards out in an even row that wraps: <MetricRow columns={4}>…</MetricRow> */
export function MetricRow({ children, columns, className }) {
  return (
    <dl className={cx('wc-metricrow wc-statrow', className)} style={columns ? { '--wc-metric-cols': columns } : undefined}>
      {children}
    </dl>
  );
}

/** The old name of MetricCard: <Stat label value hint signValue />. Use MetricCard in new code. */
export const Stat = MetricCard;
/** The old name of MetricRow. Use MetricRow in new code. */
export const StatRow = MetricRow;

/**
 * A bordered container for related content. No shadow.
 *
 * <Card title="Top holdings" description="By market value" actions={<LinkButton size="sm" variant="ghost" to="/portfolio/holdings">View all</LinkButton>}>
 *   …content with 16px padding…
 * </Card>
 * <Card title="Top holdings" flush><DataTable frame={false} … /></Card>     edge-to-edge content
 * <Card padded>Just a padded box.</Card>
 *
 * With `title` the card is a <section> labelled by its heading, and the children go in a
 * CardBody. For anything unusual compose it yourself:
 * <Card><CardHeader title="…" /><CardBody>…</CardBody><CardFooter>…</CardFooter></Card>
 */
export function Card({ title, description, actions, icon, flush = false, padded = false, footer, as, className, children, ...rest }) {
  const headingId = useId();
  const Tag = as || (title ? 'section' : 'div');
  if (!title) {
    return (
      <Tag className={cx('wc-card', padded && 'wc-card--padded', className)} {...rest}>
        {children}
      </Tag>
    );
  }
  return (
    <Tag className={cx('wc-card', className)} aria-labelledby={headingId} {...rest}>
      <CardHeader title={title} description={description} actions={actions} icon={icon} id={headingId} />
      <CardBody flush={flush}>{children}</CardBody>
      {footer ? <CardFooter>{footer}</CardFooter> : null}
    </Tag>
  );
}

/** The header row of a Card: title (14/600), optional description, icon and right-aligned actions. */
export function CardHeader({ title, description, actions, icon: Icon, id, divided = false, className, children }) {
  return (
    <header className={cx('wc-card__head', divided && 'wc-card__head--divided', className)}>
      <div className="wc-card__titles">
        <h2 className="wc-card__title" id={id}>
          {Icon ? <Icon size={16} strokeWidth={1.75} aria-hidden="true" /> : null}
          {title}
        </h2>
        {description ? <p className="wc-card__desc">{description}</p> : null}
      </div>
      {actions || children ? <div className="wc-card__actions">{actions || children}</div> : null}
    </header>
  );
}

/** The content of a Card, padded 16px. `flush` removes the padding for tables and lists that run edge to edge. */
export function CardBody({ flush = false, className, children }) {
  return <div className={cx('wc-card__body', flush && 'wc-card__body--flush', className)}>{children}</div>;
}

/** A quiet strip at the bottom of a Card for a total, a note or a "View all" link. */
export function CardFooter({ className, children }) {
  return <footer className={cx('wc-card__foot', className)}>{children}</footer>;
}

/**
 * A titled block of a page that is not a card: a heading row, then content.
 * <Section title="Joint holders" description="Up to three." actions={<Button size="sm">Add holder</Button>}>
 *   <DataTable … />
 * </Section>
 */
export function Section({ title, description, actions, className, children, ...rest }) {
  const headingId = useId();
  return (
    <section className={cx('wc-section', className)} aria-labelledby={title ? headingId : undefined} {...rest}>
      {title || actions ? (
        <div className="wc-section__head">
          <div className="wc-section__titles">
            {title ? (
              <h2 className="wc-section__title" id={headingId}>
                {title}
              </h2>
            ) : null}
            {description ? <p className="wc-section__desc">{description}</p> : null}
          </div>
          {actions ? <div className="wc-section__actions">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/**
 * The steps of a wizard, with the current one marked.
 * <Stepper current="map" steps={[
 *   { id: 'upload', label: 'Upload file' },
 *   { id: 'map', label: 'Map columns', description: '12 of 14 matched' },
 *   { id: 'review', label: 'Review and post' },
 * ]} onStepClick={(id) => setStep(id)} />
 * Steps before `current` are complete (a tick); pass `onStepClick` to let the user go
 * back to them. A step with `error: true` is marked red. orientation: 'horizontal' | 'vertical'.
 */
export function Stepper({ steps, current, onStepClick, orientation = 'horizontal', label = 'Progress', className }) {
  const at = Math.max(
    0,
    steps.findIndex((step) => step.id === current),
  );
  return (
    <ol className={cx('wc-stepper', orientation === 'vertical' && 'wc-stepper--vertical', className)} aria-label={label}>
      {steps.map((step, index) => {
        const state = step.error ? 'error' : index < at ? 'done' : index === at ? 'current' : 'todo';
        const clickable = Boolean(onStepClick) && index < at;
        const inner = (
          <>
            <span className="wc-stepper__marker" aria-hidden="true">
              {state === 'done' ? <Check size={12} strokeWidth={2.5} /> : index + 1}
            </span>
            <span className="wc-stepper__text">
              <span className="wc-stepper__label">{step.label}</span>
              {step.description ? <span className="wc-stepper__desc">{step.description}</span> : null}
            </span>
          </>
        );
        return (
          <li key={step.id} className={cx('wc-stepper__step', `is-${state}`)} aria-current={index === at ? 'step' : undefined}>
            {clickable ? (
              <button type="button" className="wc-stepper__btn" onClick={() => onStepClick(step.id)}>
                {inner}
                <span className="visually-hidden"> (completed)</span>
              </button>
            ) : (
              <span className="wc-stepper__btn">
                {inner}
                {state === 'done' ? <span className="visually-hidden"> (completed)</span> : null}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
