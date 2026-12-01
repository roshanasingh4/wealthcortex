import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDownRight, ArrowLeft, ArrowUpRight, Check, ChevronDown, ChevronRight, Minus, X } from 'lucide-react';
import { signClass } from '../lib/format.js';
import { cx } from './cx.js';
import { DropdownMenu, MenuItem, Popover } from './overlay.jsx';
import { setPageTitle } from './pageTitle.js';

const TabsMenu = DropdownMenu;
import './layout.css';

/**
 * The title row of every page. Also sets the browser tab title and the last breadcrumb
 * in the top bar.
 *
 * <PageHeader title="Fee templates" description="Rules used to bill each account."
 *             status={<StatusBadge status="pending" />}
 *             actions={<Button variant="primary">New fee template</Button>} />
 *
 * icon         a lucide icon in a small tile before the title (a kind of record, a module)
 * avatar       any node before the title instead (an <Avatar name=… size={32} />)
 * status       a node beside the title (usually a <StatusBadge />)
 * actions      buttons at the right; one primary at most, and it goes last
 * back         { to, label } renders a "Back to <label>" link above the title
 * breadcrumbs  [{ label, to? }] for pages that need their own trail above the title;
 *              most pages do not, because the top bar already shows where you are
 * meta         a quiet line under the description (ids, dates)
 * children     rendered under the header, inside it (Tabs go here on detail pages)
 */
export function PageHeader({ title, description, actions, back, status, breadcrumbs, meta, icon: TitleIcon, avatar, children }) {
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
            {avatar ? (
              <span className="wc-pagehead__avatar">{avatar}</span>
            ) : TitleIcon ? (
              <span className="wc-pagehead__icon" aria-hidden="true">
                <TitleIcon size={16} strokeWidth={1.75} />
              </span>
            ) : null}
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
 * `padded={false}` drops the panel's padding for content that runs edge to edge (a list, a
 * two-pane picker). A picker's own list inside the panel is never clipped by it.
 *
 * Two more shapes:
 *
 * <FilterChip label="Account" valueLabel={account.name} onClear={clearAccount} />
 *     display only: no options and no children. It shows what is set (a filter that
 *     came with the link) and lets the user remove it.
 * <FilterChip label="Unmatched only" pressed={onlyUnmatched} onToggle={setOnlyUnmatched} count={12} />
 *     an on/off switch: `pressed` and `onToggle(next)`, with an optional `count`.
 *
 * `icon` is a lucide icon shown before the label. The accessible name is
 * "Filter by <label>" unless you pass aria-label.
 */
export function FilterChip({ label, value, onChange, options, valueLabel, onClear, icon: Icon, children, width, pressed, onToggle, count, padded = true, 'aria-label': ariaLabel, disabled = false }) {
  const [open, setOpen] = useState(false);
  if (onToggle || pressed !== undefined) {
    return (
      <span className={cx('wc-chip', 'wc-chip--toggle', pressed && 'is-pressed')}>
        <button type="button" className="wc-chip__main" aria-pressed={Boolean(pressed)} aria-label={ariaLabel} disabled={disabled} onClick={() => onToggle && onToggle(!pressed)}>
          {Icon ? <Icon size={14} strokeWidth={1.75} aria-hidden="true" /> : null}
          <span className="wc-chip__label">{label}</span>
          {count !== undefined && count !== null ? <span className="wc-chip__count">{count}</span> : null}
        </button>
      </span>
    );
  }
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

  if (!options && !children) {
    // Display only: what is set, and a way to remove it.
    if (!isSet) return null;
    return (
      <span className="wc-chip wc-chip--static is-set">
        <span className="wc-chip__main" aria-label={ariaLabel}>
          {Icon ? <Icon size={14} strokeWidth={1.75} aria-hidden="true" /> : null}
          <span className="wc-chip__label">{label}</span>
          <span className="wc-chip__value">{shown}</span>
        </span>
        {(onClear || onChange) && !disabled ? (
          <button type="button" className="wc-chip__clear" onClick={clear} aria-label={`Clear ${String(label).toLowerCase()} filter`}>
            <X size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        ) : null}
      </span>
    );
  }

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
        <Popover trigger={trigger} label={String(label)} open={open} onOpenChange={setOpen} width={width || 280} padded={padded}>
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
 * Left/Right arrows move between tabs, Home/End jump to the first and last.
 *
 * When there are more tabs than fit, the ones that do not fit move into a "More" menu at
 * the end of the strip (the selected tab always stays in the strip). Pass
 * `overflow="scroll"` for the old behaviour, a strip that scrolls sideways.
 */
export function Tabs({ tabs, value, onChange, label, className, overflow = 'menu' }) {
  const refs = useRef({});
  const wrapRef = useRef(null);
  const moreRef = useRef(null);
  const widths = useRef({});
  const focusNext = useRef(null);
  const [fit, setFit] = useState(null); // how many tabs fit in the strip; null = all of them
  const signature = tabs.map((tab) => `${tab.id}:${typeof tab.label === 'string' ? tab.label : ''}:${tab.count ?? ''}`).join('|');

  // New tabs or labels: measure them all again.
  const measured = useRef(signature);
  if (measured.current !== signature) {
    measured.current = signature;
    widths.current = {};
    if (fit !== null) setFit(null);
  }

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (overflow !== 'menu' || !wrap) return undefined;
    const measure = () => {
      const room = wrap.clientWidth;
      if (!room) return; // not laid out (tests, a hidden panel): show every tab
      for (const tab of tabs) {
        const el = refs.current[tab.id];
        if (el && el.offsetWidth) widths.current[tab.id] = el.offsetWidth;
      }
      if (tabs.some((tab) => !widths.current[tab.id])) {
        setFit(null); // something has not been measured yet: render all, then come back
        return;
      }
      const list = wrap.firstElementChild;
      const gap = (list && parseFloat(getComputedStyle(list).columnGap)) || 0;
      const total = tabs.reduce((sum, tab, index) => sum + widths.current[tab.id] + (index ? gap : 0), 0);
      if (total <= room + 0.5) {
        setFit(null);
        return;
      }
      const more = (moreRef.current && moreRef.current.offsetWidth) || 76;
      const available = room - more - gap;
      // The selected tab is always shown, so its width is spoken for first.
      const selected = tabs.find((tab) => tab.id === value);
      let used = selected ? widths.current[selected.id] + gap : 0;
      let count = 0;
      for (const tab of tabs) {
        if (tab.id === value) {
          count += 1;
          continue;
        }
        if (used + widths.current[tab.id] > available) break;
        used += widths.current[tab.id] + gap;
        count += 1;
      }
      setFit(Math.max(1, count));
    };
    measure();
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(wrap);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overflow, signature, value, fit]);

  // Which tabs are in the strip: the first `fit`, with the selected one swapped in if it would be cut.
  let shown = tabs;
  let hidden = [];
  if (overflow === 'menu' && fit !== null && fit < tabs.length) {
    shown = tabs.slice(0, fit);
    const selected = tabs.find((tab) => tab.id === value);
    if (selected && !shown.includes(selected)) shown = [...shown.slice(0, Math.max(0, fit - 1)), selected];
    hidden = tabs.filter((tab) => !shown.includes(tab));
  }

  // Arrow keys walk every tab, including those in the menu: the chosen one moves into the strip.
  useLayoutEffect(() => {
    if (!focusNext.current) return;
    const el = refs.current[focusNext.current];
    if (el) {
      el.focus();
      focusNext.current = null;
    }
  });

  const move = (e, id) => {
    const index = tabs.findIndex((tab) => tab.id === id);
    let next = -1;
    if (e.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    if (next === -1 || e.altKey || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    const target = tabs[next];
    focusNext.current = target.id;
    onChange(target.id);
    if (refs.current[target.id]) refs.current[target.id].focus();
  };

  return (
    <div ref={wrapRef} className={cx('wc-tabs', overflow === 'scroll' && 'wc-tabs--scroll', className)}>
      <div className="wc-tabs__list" role="tablist" aria-label={label}>
        {shown.map((tab) => {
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
              onKeyDown={(e) => move(e, tab.id)}
            >
              {Icon ? <Icon size={14} strokeWidth={1.75} aria-hidden="true" /> : null}
              {tab.label}
              {tab.count !== undefined && tab.count !== null ? <span className="wc-tabs__count">{tab.count}</span> : null}
            </button>
          );
        })}
      </div>
      {hidden.length ? (
        <TabsMenu
          align="end"
          label="More tabs"
          trigger={
            <button ref={moreRef} type="button" className="wc-tabs__more">
              More
              <span className="wc-tabs__count">{hidden.length}</span>
              <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          }
        >
          {hidden.map((tab) => (
            <MenuItem key={tab.id} icon={tab.icon} hint={tab.count !== undefined && tab.count !== null ? String(tab.count) : undefined} onSelect={() => onChange(tab.id)}>
              {tab.label}
            </MenuItem>
          ))}
        </TabsMenu>
      ) : null}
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

const VALUE_TONES = new Set(['positive', 'negative', 'warning', 'info', 'muted']);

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
 * tone       colours the value when it is a state and not a gain or loss: 'positive' |
 *            'negative' | 'warning' | 'info' | 'muted' (3 breaches in red, 0 in the usual
 *            colour: tone={n ? 'negative' : undefined}). `signValue` wins when both are given
 * children   anything under the value and above the hint line: a ProgressBar, a
 *            StackedBar, a sparkline (it does not take the value's large type)
 * to         makes the whole card a link
 * onClick    makes the whole card a button (a card that filters the table below);
 *            `selected` marks the one in force
 * loading    shows skeleton blocks instead of the value; the skeleton is as tall as the
 *            loaded card. It includes the line under the value when `hint` or `delta` is
 *            already known, or when you pass `loadingFoot` (so nothing moves on arrival)
 */
export function MetricCard({ label, value, delta, deltaTone: tone, tone: valueTone, hint, icon: Icon, signValue, to, onClick, selected = false, loading = false, loadingFoot, size = 'md', className, children }) {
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
          <span className="wc-skeleton" style={{ display: 'block', width: '62%', height: size === 'lg' ? 28 : 22, margin: size === 'lg' ? '4px 0' : '3px 0' }} />
        </dd>
      ) : (
        <dd className={cx('wc-metric__value wc-stat__value', signValue !== undefined ? signClass(signValue) : VALUE_TONES.has(valueTone) && `wc-metric__value--${valueTone}`)}>{value}</dd>
      )}
      {children !== undefined && children !== null && children !== false && !loading ? <dd className="wc-metric__body">{children}</dd> : null}
      {loading && (loadingFoot ?? Boolean(hint || (delta !== undefined && delta !== null && delta !== ''))) ? (
        <dd className="wc-metric__foot" aria-hidden="true">
          <span className="wc-skeleton" style={{ display: 'block', width: '44%', height: 12 }} />
        </dd>
      ) : null}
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
  const cls = cx('wc-metric wc-stat', size === 'lg' && 'wc-metric--lg', (to || onClick) && 'wc-metric--link', selected && 'is-selected', className);
  if (onClick && !to) {
    return (
      <div className={cls}>
        <button type="button" className="wc-metric__link" aria-label={typeof label === 'string' ? label : undefined} aria-pressed={selected} onClick={onClick} />
        {body}
      </div>
    );
  }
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

/**
 * Lays MetricCards out in an even row: <MetricRow columns={4}>…</MetricRow>
 * `columns` is the most there will be: fewer on a narrower screen, two on a phone.
 * The row keeps 16px under it (none when it is the last thing in its container).
 */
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
 * `complete` marks every step done (the flow has finished: all ticks, none current).
 */
export function Stepper({ steps, current, complete = false, onStepClick, orientation = 'horizontal', label = 'Progress', className }) {
  const at = complete
    ? steps.length
    : Math.max(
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
