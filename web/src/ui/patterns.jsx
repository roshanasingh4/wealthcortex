import { useEffect, useId, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronRight, Copy, FileUp, X } from 'lucide-react';
import { exactTime, relativeTime } from '../lib/format.js';
import { Button } from './Button.jsx';
import { cx } from './cx.js';
import { useFieldLabelId, useFieldProps } from './Field.jsx';
import { Tooltip } from './overlay.jsx';
import './patterns.css';

// Building blocks for the screens modules compose: a description list, an activity
// timeline, a file drop zone, a bulk action bar, a two-column page layout, collapsible
// sections, copy buttons, relative times, a date range field and editable grid cells.
// Each one is shown live at /styleguide.

const EMPTY = '—';
const blank = (v) => v === null || v === undefined || v === '';

/* ---------------------------------------------------------------- CopyButton */

async function writeClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the selection-based copy.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/**
 * Copies a code, an ISIN or an id to the clipboard.
 *
 * <CopyButton value={security.isin} label="Copy ISIN" />                icon only
 * <CopyButton value={security.isin} label="Copy ISIN">{security.isin}</CopyButton>   the text, then the icon
 *
 * The icon turns into a tick for a moment and "Copied" is announced. With children the
 * text is set in the monospace face (pass `mono={false}` for plain text). `onCopy(value)`
 * is called after a successful copy.
 */
export function CopyButton({ value, label = 'Copy', children, mono = true, onCopy, className }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async (e) => {
    e.stopPropagation();
    const ok = await writeClipboard(String(value ?? ''));
    if (!ok) return;
    setCopied(true);
    if (onCopy) onCopy(value);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1600);
  };

  const Icon = copied ? Check : Copy;
  const button = (
    <Tooltip content={copied ? 'Copied' : label}>
      <button type="button" className={cx('wc-copy__btn', copied && 'is-copied')} onClick={copy} aria-label={label} disabled={blank(value)}>
        <Icon size={13} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </Tooltip>
  );
  return (
    <span className={cx('wc-copy', className)}>
      {children !== undefined && children !== null ? <span className={cx('wc-copy__text', mono && 'mono')}>{children}</span> : null}
      {button}
      <span className="visually-hidden" role="status">
        {copied ? 'Copied' : ''}
      </span>
    </span>
  );
}

/* -------------------------------------------------------------- RelativeTime */

/**
 * A timestamp as people say it ("3 h ago", "Yesterday", "In 2 days"), with the exact date
 * and time as the tooltip.
 * <RelativeTime value={row.created_at} />
 * It keeps itself current (once a minute). Beyond `maxDays` (default 30) it shows the
 * date instead, because "4 months ago" is less use than "12 Aug 2026". The wording comes
 * from `relativeTime` in lib/format.js, which is there for plain strings.
 */
export function RelativeTime({ value, maxDays, absoluteAfterDays, className }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 60 * 1000);
    return () => clearInterval(timer);
  }, []);
  const date = blank(value) ? null : value instanceof Date ? value : new Date(value);
  if (!date || !Number.isFinite(date.getTime())) return <span className={className}>{EMPTY}</span>;
  const iso = date.toISOString();
  return (
    <time className={cx('wc-reltime', className)} dateTime={iso} title={exactTime(iso)}>
      {relativeTime(iso, { maxDays: maxDays ?? absoluteAfterDays ?? 30 })}
    </time>
  );
}

/* ----------------------------------------------------------- DescriptionList */

/**
 * Label and value rows for a record: the label in a fixed left column, the value beside
 * it, a hairline between rows. Use it for the long "about this record" lists on detail
 * pages; KeyValue remains the grid of label-above-value pairs.
 *
 * <DescriptionList items={[
 *   { label: 'ISIN', value: security.isin, mono: true, copy: true },
 *   { label: 'Listed on', value: security.exchange_name },
 *   { label: 'Maturity', value: formatDate(security.maturity_date), hidden: !security.maturity_date },
 *   { label: 'Notes', value: security.notes, help: 'Shown on the contract note' },
 * ]} />
 *
 * item      { label, value, mono, copy, help, hidden, action }
 *           copy: true copies the value (a string) and adds a copy button; action is a
 *           node at the right end of the row (an "Edit" link)
 * variant   'divided' (default) | 'plain' (no hairlines) | 'striped'
 * labelWidth  px or any CSS length (default 180)
 * dense     28px rows for side panels
 * Under 560px the label moves above the value.
 */
export function DescriptionList({ items, variant = 'divided', labelWidth, dense = false, className, ...rest }) {
  const width = labelWidth === undefined ? undefined : typeof labelWidth === 'number' ? `${labelWidth}px` : labelWidth;
  return (
    <dl className={cx('wc-desc', `wc-desc--${variant}`, dense && 'wc-desc--dense', className)} style={width ? { '--wc-desc-label': width } : undefined} {...rest}>
      {(items || [])
        .filter((item) => item && !item.hidden)
        .map((item, index) => {
          const empty = blank(item.value);
          return (
            <div className="wc-desc__row" key={typeof item.label === 'string' ? item.label : index}>
              <dt className="wc-desc__label">{item.label}</dt>
              <dd className="wc-desc__value">
                <span className="wc-desc__main">
                  {empty ? (
                    <span className="wc-desc__empty">{EMPTY}</span>
                  ) : item.copy && (typeof item.value === 'string' || typeof item.value === 'number') ? (
                    <CopyButton value={item.value} label={`Copy ${typeof item.label === 'string' ? item.label.toLowerCase() : 'value'}`} mono={Boolean(item.mono)}>
                      {item.value}
                    </CopyButton>
                  ) : (
                    <span className={item.mono ? 'mono' : undefined}>{item.value}</span>
                  )}
                  {item.help ? <span className="wc-desc__help">{item.help}</span> : null}
                </span>
                {item.action ? <span className="wc-desc__action">{item.action}</span> : null}
              </dd>
            </div>
          );
        })}
    </dl>
  );
}

/* ------------------------------------------------------------------ Timeline */

/**
 * An activity list: what happened, who did it and when, newest first or oldest first
 * as you pass them.
 *
 * <Timeline items={[
 *   { id: 3, title: 'Approved', actor: 'Asha Menon', time: row.approved_at, tone: 'positive', icon: Check },
 *   { id: 2, title: 'Rate changed', description: '1.25% to 1.10%', actor: 'Test operator', time: row.updated_at },
 *   { id: 1, title: 'Created', actor: 'Test operator', time: row.created_at },
 * ]} />
 *
 * item     { id, title, description, actor, time, tone, icon, children }
 *          time: a date or ISO timestamp (shown as relative time) or a ready node
 *          tone: 'neutral' (default) | 'positive' | 'warning' | 'negative' | 'info' | 'accent'
 *          icon: a lucide icon in the marker instead of a dot
 *          children: anything under the description (a quoted reason, a diff)
 * compact  tighter rows for cards and side panels
 * empty    text shown when there are no items
 */
export function Timeline({ items, compact = false, empty = 'Nothing has happened yet.', label = 'Activity', className }) {
  const list = (items || []).filter(Boolean);
  if (!list.length) return <p className="wc-timeline__empty">{empty}</p>;
  return (
    <ol className={cx('wc-timeline', compact && 'wc-timeline--compact', className)} aria-label={label}>
      {list.map((item, index) => {
        const Icon = item.icon;
        const time = item.time;
        const isStamp = typeof time === 'string' || typeof time === 'number' || time instanceof Date;
        return (
          <li key={item.id ?? index} className={cx('wc-timeline__item', item.tone && `is-${item.tone}`)}>
            <span className={cx('wc-timeline__marker', Icon && 'has-icon')} aria-hidden="true">
              {Icon ? <Icon size={12} strokeWidth={2} /> : null}
            </span>
            <div className="wc-timeline__body">
              <div className="wc-timeline__head">
                <span className="wc-timeline__title">{item.title}</span>
                {item.actor ? <span className="wc-timeline__actor">{item.actor}</span> : null}
                {time ? <span className="wc-timeline__time">{isStamp ? <RelativeTime value={time} /> : time}</span> : null}
              </div>
              {item.description ? <p className="wc-timeline__desc">{item.description}</p> : null}
              {item.children ? <div className="wc-timeline__extra">{item.children}</div> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/* ------------------------------------------------------------------ DropZone */

function matchesAccept(file, accept) {
  if (!accept) return true;
  const rules = accept
    .split(',')
    .map((rule) => rule.trim().toLowerCase())
    .filter(Boolean);
  if (!rules.length) return true;
  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  return rules.some((rule) => (rule.startsWith('.') ? name.endsWith(rule) : rule.endsWith('/*') ? type.startsWith(rule.slice(0, -1)) : type === rule));
}

function fileSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * A place to drop a file, with a button for people who would rather browse.
 *
 * <DropZone accept=".csv,.xlsx" onFiles={(files) => setFile(files[0])}
 *           files={file ? [file] : []} onRemove={() => setFile(null)}
 *           title="Drop the custodian file here" hint="CSV or Excel, up to 10 MB" />
 *
 * onFiles   (File[]) the accepted files; files of another type are refused with a message
 * accept    the same string an <input type="file"> takes (".csv,.xlsx", "image/*")
 * multiple  allow more than one file
 * files     the chosen File objects (or { name, size }) to list under the zone
 * onRemove  (file, index) adds a remove button to each listed file
 * busy      shows "Uploading" and blocks another drop
 * error     a message under the zone (also set when a dropped file is the wrong type)
 * icon      a lucide icon (default: a file with an up arrow); `compact` makes it one row
 * Works inside a <Field>, which gives it its label.
 */
export function DropZone({ onFiles, accept, multiple = false, files, onRemove, title, hint, busy = false, disabled = false, error, icon: Icon = FileUp, compact = false, browseLabel, className, ...rest }) {
  const { id, 'aria-describedby': describedBy, 'aria-invalid': invalid } = useFieldProps(rest);
  const inputRef = useRef(null);
  const depth = useRef(0);
  const [over, setOver] = useState(false);
  const [refused, setRefused] = useState('');
  const errorId = useId();
  const blocked = disabled || busy;

  const take = (list) => {
    const all = [...(list || [])];
    if (!all.length) return;
    const good = all.filter((file) => matchesAccept(file, accept));
    const picked = multiple ? good : good.slice(0, 1);
    if (good.length < all.length) setRefused(`${all.length - good.length === 1 ? 'That file is' : 'Some files are'} not ${accept ? `one of ${accept.split(',').join(', ')}` : 'an accepted type'}. Choose another.`);
    else setRefused('');
    if (picked.length && onFiles) onFiles(picked);
  };

  const message = error || refused;
  const shown = files || [];
  const heading = busy ? 'Uploading' : title || (multiple ? 'Drop files here' : 'Drop a file here');

  return (
    <div className={cx('wc-dropzone-wrap', className)}>
      <div
        className={cx('wc-dropzone', compact && 'wc-dropzone--compact', over && 'is-over', blocked && 'is-disabled', (message || invalid) && 'is-invalid')}
        onDragEnter={(e) => {
          if (blocked) return;
          e.preventDefault();
          depth.current += 1;
          setOver(true);
        }}
        onDragOver={(e) => {
          if (blocked) return;
          e.preventDefault();
        }}
        onDragLeave={() => {
          depth.current = Math.max(0, depth.current - 1);
          if (!depth.current) setOver(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          depth.current = 0;
          setOver(false);
          if (!blocked) take(e.dataTransfer && e.dataTransfer.files);
        }}
      >
        {Icon ? <Icon className="wc-dropzone__icon" size={compact ? 16 : 24} strokeWidth={compact ? 1.75 : 1.25} aria-hidden="true" /> : null}
        <div className="wc-dropzone__text">
          <p className="wc-dropzone__title">{over ? 'Release to add' : heading}</p>
          {hint && !busy ? <p className="wc-dropzone__hint">{hint}</p> : null}
        </div>
        <Button size="sm" className="wc-dropzone__browse" disabled={blocked} onClick={() => inputRef.current && inputRef.current.click()}>
          {browseLabel || (multiple ? 'Choose files' : 'Choose a file')}
        </Button>
        <input
          ref={inputRef}
          id={id}
          type="file"
          className="visually-hidden"
          tabIndex={-1}
          accept={accept}
          multiple={multiple}
          disabled={blocked}
          aria-describedby={[describedBy, message ? errorId : null].filter(Boolean).join(' ') || undefined}
          aria-invalid={invalid || Boolean(message) || undefined}
          onChange={(e) => {
            take(e.target.files);
            e.target.value = '';
          }}
        />
      </div>
      {message ? (
        <p className="wc-field__error" id={errorId} role="alert">
          {message}
        </p>
      ) : null}
      {shown.length ? (
        <ul className="wc-dropzone__files" aria-label="Chosen files">
          {shown.map((file, index) => (
            <li key={`${file.name}-${index}`} className="wc-dropzone__file">
              <FileUp size={14} strokeWidth={1.75} aria-hidden="true" />
              <span className="wc-dropzone__filename">{file.name}</span>
              {Number.isFinite(file.size) ? <span className="wc-dropzone__filesize">{fileSize(file.size)}</span> : null}
              {onRemove && !busy ? (
                <button type="button" className="wc-dropzone__remove" onClick={() => onRemove(file, index)} aria-label={`Remove ${file.name}`}>
                  <X size={14} strokeWidth={1.75} aria-hidden="true" />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------- BulkBar */

/**
 * The bar that appears while things are selected, for grids and lists that are not a
 * DataTable (DataTable has its own: pass `bulkActions`).
 *
 * <BulkBar count={selected.length} onClear={() => setSelected([])} noun="order">
 *   <Button size="sm" onClick={release}>Release</Button>
 *   <Button size="sm" variant="danger" onClick={cancel}>Cancel orders</Button>
 * </BulkBar>
 *
 * It renders nothing while `count` is 0. `floating` (default) sticks it to the bottom of
 * the page over the content; `floating={false}` leaves it in the flow above a table.
 * `noun` names what is selected ("3 orders selected"); the default is "row".
 */
export function BulkBar({ count = 0, onClear, noun = 'row', nounPlural, floating = true, className, children }) {
  if (!count) return null;
  const what = count === 1 ? noun : nounPlural || `${noun}s`;
  return (
    <div className={cx('wc-bulkbar', floating && 'wc-bulkbar--floating', className)} role="region" aria-label="Selection">
      <div className="wc-bulkbar__inner">
        <span className="wc-bulkbar__count" role="status">
          <span className="wc-bulkbar__n">{count}</span> {what} selected
        </span>
        <div className="wc-bulkbar__actions">{children}</div>
        {onClear ? (
          <button type="button" className="wc-bulkbar__clear" onClick={onClear} aria-label="Clear selection">
            <X size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------- SplitPane */

/**
 * A two-column page: the main content and a narrower aside that stays in view while
 * the main column scrolls. One column under 1100px, the aside after the main content
 * (or before it with `asideFirst`).
 *
 * <SplitPane aside={<><Card title="Record history">…</Card><Card title="Documents">…</Card></>}>
 *   <FormSection title="Identity">…</FormSection>
 * </SplitPane>
 *
 * asideWidth  px (default 320)
 * side        'right' (default) | 'left'
 * sticky      false lets the aside scroll with the page
 * asideLabel  the accessible name of the aside
 */
export function SplitPane({ children, aside, asideWidth = 320, side = 'right', sticky = true, asideFirst = false, asideLabel, gap, className }) {
  const style = { '--wc-split-aside': typeof asideWidth === 'number' ? `${asideWidth}px` : asideWidth };
  if (gap !== undefined) style['--wc-split-gap'] = typeof gap === 'number' ? `${gap}px` : gap;
  return (
    <div className={cx('wc-split', side === 'left' && 'wc-split--left', asideFirst && 'wc-split--asidefirst', className)} style={style}>
      <div className="wc-split__main">{children}</div>
      {aside ? (
        <aside className={cx('wc-split__aside', sticky && 'is-sticky')} aria-label={asideLabel}>
          {aside}
        </aside>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------ Collapsible/Accordion */

/**
 * A titled block that opens and closes.
 *
 * <Collapsible title="Advanced settings" description="Rarely changed" defaultOpen={false}>
 *   …
 * </Collapsible>
 *
 * open / onOpenChange   to control it yourself; otherwise `defaultOpen` (default true)
 * count      a small badge after the title;  actions  nodes at the right of the header
 * variant    'plain' (default: a heading row and the content) | 'card' (bordered)
 * The content stays mounted while closed unless you pass `unmount`.
 */
export function Collapsible({ title, description, count, actions, open: controlled, onOpenChange, defaultOpen = true, variant = 'plain', unmount = false, className, children }) {
  const [inner, setInner] = useState(defaultOpen);
  const open = controlled !== undefined ? controlled : inner;
  const id = useId();
  const toggle = () => {
    if (controlled === undefined) setInner(!open);
    if (onOpenChange) onOpenChange(!open);
  };
  return (
    <section className={cx('wc-collapsible', `wc-collapsible--${variant}`, open && 'is-open', className)}>
      <div className="wc-collapsible__head">
        <h3 className="wc-collapsible__heading">
          <button type="button" className="wc-collapsible__trigger" aria-expanded={open} aria-controls={`${id}-panel`} id={`${id}-head`} onClick={toggle}>
            <ChevronRight className="wc-collapsible__chevron" size={14} strokeWidth={2} aria-hidden="true" />
            <span className="wc-collapsible__title">{title}</span>
            {count !== undefined && count !== null ? <span className="wc-collapsible__count">{count}</span> : null}
            {description ? <span className="wc-collapsible__desc">{description}</span> : null}
          </button>
        </h3>
        {actions ? <div className="wc-collapsible__actions">{actions}</div> : null}
      </div>
      <div className="wc-collapsible__panel" id={`${id}-panel`} role="region" aria-labelledby={`${id}-head`} hidden={!open}>
        {open || !unmount ? children : null}
      </div>
    </section>
  );
}

/**
 * A stack of collapsible sections in one bordered box.
 *
 * <Accordion defaultOpen={['fees']} items={[
 *   { id: 'fees', title: 'Fees', count: 3, content: <Fees /> },
 *   { id: 'limits', title: 'Limits', description: 'Per security and per issuer', content: <Limits /> },
 * ]} />
 *
 * multiple   false allows one open section at a time
 * open / onOpenChange   an array of open ids, to control it yourself
 * Up/Down move between headers, Home/End jump to the first and last.
 */
export function Accordion({ items, multiple = true, open: controlled, onOpenChange, defaultOpen = [], className }) {
  const [inner, setInner] = useState(defaultOpen);
  const open = controlled !== undefined ? controlled : inner;
  const ref = useRef(null);
  const toggle = (id) => {
    const isOpen = open.includes(id);
    const next = isOpen ? open.filter((x) => x !== id) : multiple ? [...open, id] : [id];
    if (controlled === undefined) setInner(next);
    if (onOpenChange) onOpenChange(next);
  };
  const onKeyDown = (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    if (!(e.target instanceof HTMLElement) || !e.target.classList.contains('wc-collapsible__trigger')) return;
    const heads = [...ref.current.querySelectorAll(':scope > .wc-collapsible > .wc-collapsible__head .wc-collapsible__trigger')];
    const at = heads.indexOf(e.target);
    if (at === -1) return;
    e.preventDefault();
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? heads.length - 1 : (at + (e.key === 'ArrowDown' ? 1 : -1) + heads.length) % heads.length;
    heads[next].focus();
  };
  return (
    <div ref={ref} className={cx('wc-accordion', className)} onKeyDown={onKeyDown}>
      {(items || []).filter(Boolean).map((item) => (
        <Collapsible key={item.id} title={item.title} description={item.description} count={item.count} actions={item.actions} open={open.includes(item.id)} onOpenChange={() => toggle(item.id)} unmount={item.unmount}>
          {item.content}
        </Collapsible>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------ DateRangeField */

/**
 * From and to dates in one control.
 *
 * <Field label="Trade date">
 *   <DateRangeField value={range} onChange={setRange} max={today()} />
 * </Field>
 *
 * value / onChange   { from: 'YYYY-MM-DD' | '', to: 'YYYY-MM-DD' | '' }
 * presets   [{ label, from, to }] adds a "Quick range" select before the dates
 * min, max  limit both dates; the "to" date cannot be before the "from" date
 * size      'md' | 'sm'.  Without a Field, pass aria-label.
 */
export function DateRangeField({ value, onChange, presets, min, max, size = 'md', disabled = false, className, ...rest }) {
  const { id, 'aria-invalid': invalid, 'aria-describedby': describedBy, 'aria-label': ariaLabel, 'aria-required': required } = useFieldProps(rest);
  const labelId = useFieldLabelId();
  const from = (value && value.from) || '';
  const to = (value && value.to) || '';
  const set = (patch) => onChange && onChange({ from, to, ...patch });
  const hit = presets ? presets.findIndex((preset) => (preset.from || '') === from && (preset.to || '') === to) : -1;
  return (
    <div className={cx('wc-daterange', size === 'sm' && 'wc-daterange--sm', invalid && 'is-invalid', disabled && 'is-disabled', className)} role="group" aria-label={ariaLabel} aria-labelledby={ariaLabel ? undefined : labelId} aria-describedby={describedBy}>
      {presets && presets.length ? (
        <select
          className="wc-daterange__preset"
          aria-label="Quick range"
          value={hit === -1 ? '' : String(hit)}
          disabled={disabled}
          onChange={(e) => {
            const preset = presets[Number(e.target.value)];
            if (e.target.value !== '' && preset && onChange) onChange({ from: preset.from || '', to: preset.to || '' });
          }}
        >
          <option value="">Custom</option>
          {presets.map((preset, index) => (
            <option key={preset.label} value={String(index)}>
              {preset.label}
            </option>
          ))}
        </select>
      ) : null}
      <input id={id} type="date" className="wc-daterange__input" aria-label="From" aria-invalid={invalid} aria-required={required} value={from} min={min} max={to || max} disabled={disabled} onChange={(e) => set({ from: e.target.value })} />
      <ArrowRight className="wc-daterange__arrow" size={12} strokeWidth={2} aria-hidden="true" />
      <input type="date" className="wc-daterange__input" aria-label="To" aria-invalid={invalid} value={to} min={from || min} max={max} disabled={disabled} onChange={(e) => set({ to: e.target.value })} />
    </div>
  );
}

/* ------------------------------------------------------------- Editable cells */

/**
 * An input that fills a table cell, for editable grids (batch entry, allocation
 * tables). It has no frame until it is hovered or focused, so a grid of them reads as a
 * table, not as a wall of boxes.
 *
 * columns={[{ key: 'quantity', label: 'Quantity', align: 'right',
 *            render: (row) => <CellInput numeric aria-label={`Quantity, row ${row.n}`} value={row.quantity} onChange={(v) => edit(row, 'quantity', v)} /> }]}
 *
 * value / onChange(value)   strings, like every other control
 * numeric   right-aligned, tabular; `type` passes through ('date', 'text')
 * invalid   red ring; put the message in `title` or under the grid
 * Arrow Up/Down move to the same column in the row above or below; Enter moves down.
 * Give every cell an aria-label: a grid cell has no visible label of its own.
 */
export function CellInput({ value, onChange, numeric = false, invalid = false, type = 'text', className, onKeyDown, ...rest }) {
  const move = (e) => {
    if (onKeyDown) onKeyDown(e);
    if (e.defaultPrevented) return;
    const step = e.key === 'ArrowDown' || e.key === 'Enter' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!step || e.altKey || e.metaKey || e.ctrlKey || (type === 'date' && e.key !== 'Enter')) return;
    const cell = e.currentTarget.closest('td, th');
    const row = cell && cell.parentElement;
    if (!row) return;
    const at = [...row.children].indexOf(cell);
    let target = row;
    for (;;) {
      target = step > 0 ? target.nextElementSibling : target.previousElementSibling;
      if (!target) return;
      const next = target.children[at] && target.children[at].querySelector('.wc-cell:not(:disabled)');
      if (next) {
        e.preventDefault();
        next.focus();
        if (typeof next.select === 'function') next.select();
        return;
      }
    }
  };
  return (
    <input
      type={type}
      inputMode={numeric ? 'decimal' : undefined}
      autoComplete="off"
      className={cx('wc-cell', numeric && 'wc-cell--num', className)}
      aria-invalid={invalid || undefined}
      value={value ?? ''}
      onChange={(e) => onChange && onChange(e.target.value, e)}
      onKeyDown={move}
      {...rest}
    />
  );
}

/**
 * The select that goes with CellInput.
 * <CellSelect aria-label="Type, row 1" value={row.type} onChange={(v) => edit(row, 'type', v)} options={types} />
 */
export function CellSelect({ value, onChange, options = [], placeholder, invalid = false, className, ...rest }) {
  const current = blank(value) ? '' : String(value);
  return (
    <select
      className={cx('wc-cell wc-cell--select', className)}
      aria-invalid={invalid || undefined}
      value={current}
      onChange={(e) => {
        if (!onChange) return;
        const hit = options.find((option) => String(option.value) === e.target.value);
        onChange(hit ? hit.value : '', e);
      }}
      {...rest}
    >
      {placeholder !== undefined ? <option value="">{placeholder}</option> : null}
      {options.map((option) => (
        <option key={String(option.value)} value={String(option.value)} disabled={option.disabled}>
          {option.label ?? String(option.value)}
        </option>
      ))}
    </select>
  );
}
