import { useId, useRef } from 'react';
import { Search, X } from 'lucide-react';
import { cx } from './cx.js';
import { useFieldLabelId, useFieldProps } from './Field.jsx';
import './fields.css';

// Every control here is controlled and calls onChange with the VALUE, not the event:
//   <TextInput value={name} onChange={setName} />

/** <TextInput value={name} onChange={setName} placeholder="Northfield Broking" /> */
export function TextInput({ value, onChange, className, type = 'text', ...rest }) {
  const props = useFieldProps(rest);
  return <input type={type} className={cx('wc-input', className)} value={value ?? ''} onChange={(e) => onChange && onChange(e.target.value, e)} {...props} />;
}

function cleanNumber(text, { integer, allowNegative }) {
  let out = text.replace(/[^\d.-]/g, '');
  const negative = allowNegative && out.startsWith('-');
  out = out.replace(/-/g, '');
  if (integer) out = out.replace(/\./g, '');
  else {
    const dot = out.indexOf('.');
    if (dot !== -1) out = out.slice(0, dot + 1) + out.slice(dot + 1).replace(/\./g, '');
  }
  return (negative ? '-' : '') + out;
}

/**
 * Decimal entry that keeps the value as a string, so nothing is lost to floats.
 * <NumberInput value={rate} onChange={setRate} />      value: '1250.75'
 * <NumberInput integer value={lot} onChange={setLot} />
 * Pasted values with commas ("12,34,567.50") are accepted and cleaned.
 */
export function NumberInput({ value, onChange, integer = false, allowNegative = true, className, ...rest }) {
  const props = useFieldProps(rest);
  return (
    <input
      type="text"
      inputMode={integer ? 'numeric' : 'decimal'}
      autoComplete="off"
      className={cx('wc-input wc-input--num', className)}
      value={value ?? ''}
      onChange={(e) => onChange && onChange(cleanNumber(e.target.value, { integer, allowNegative }), e)}
      {...props}
    />
  );
}

/**
 * <DateInput value={tradeDate} onChange={setTradeDate} max={today()} />   value: 'YYYY-MM-DD' or ''
 * It fills its container like every input. `inline` makes it just wide enough for a date,
 * for a toolbar, a sentence or a table cell; `size="sm"` is the 28px height.
 */
export function DateInput({ value, onChange, inline = false, size = 'md', className, ...rest }) {
  const props = useFieldProps(rest);
  return <input type="date" className={cx('wc-input wc-input--date', inline && 'wc-input--inline', size === 'sm' && 'wc-input--sm', className)} value={value ?? ''} onChange={(e) => onChange && onChange(e.target.value, e)} {...props} />;
}

/**
 * <Select value={kind} onChange={setKind} options={[{ value: 'a', label: 'A' }]} placeholder="Any kind" />
 * `placeholder` adds an empty first option; choosing it calls onChange('').
 * onChange receives the option's original value (numbers stay numbers).
 */
export function Select({ value, onChange, options = [], placeholder, className, ...rest }) {
  const props = useFieldProps(rest);
  const current = value === null || value === undefined ? '' : String(value);
  const handle = (e) => {
    if (!onChange) return;
    const hit = options.find((option) => String(option.value) === e.target.value);
    onChange(hit ? hit.value : '', e);
  };
  return (
    <select className={cx('wc-input wc-select', current === '' && placeholder !== undefined && 'is-placeholder', className)} value={current} onChange={handle} {...props}>
      {placeholder !== undefined ? <option value="">{placeholder}</option> : null}
      {options.map((option) => (
        <option key={String(option.value)} value={String(option.value)} disabled={option.disabled}>
          {option.label ?? String(option.value)}
        </option>
      ))}
    </select>
  );
}

/**
 * <Checkbox checked={active} onChange={setActive} label="Active" description="Shown in pickers" />
 * The label names the box; the description is read after it (aria-describedby), not as
 * part of the name. Without a `label` it is a bare box: give it an aria-label.
 */
export function Checkbox({ checked, onChange, label, description, className, disabled, ...rest }) {
  const props = useFieldProps(rest);
  const ownId = useId();
  const id = props.id || ownId;
  const descId = description ? `${id}-desc` : undefined;
  const describedBy = [props['aria-describedby'], descId].filter(Boolean).join(' ') || undefined;
  const input = (
    <input type="checkbox" className={cx('wc-checkbox__box', !label && className)} checked={Boolean(checked)} disabled={disabled} onChange={(e) => onChange && onChange(e.target.checked, e)} {...props} id={label ? id : props.id} aria-describedby={describedBy} />
  );
  if (!label) return input;
  if (!description) {
    return (
      <label className={cx('wc-checkbox', disabled && 'is-disabled', className)}>
        {input}
        <span className="wc-checkbox__text">
          <span>{label}</span>
        </span>
      </label>
    );
  }
  return (
    <span className={cx('wc-checkbox', disabled && 'is-disabled', className)}>
      {input}
      <span className="wc-checkbox__text">
        <label htmlFor={id}>{label}</label>
        <span className="wc-checkbox__desc" id={descId}>
          {description}
        </span>
      </span>
    </span>
  );
}

/**
 * An on/off setting that takes effect as a state, not as an action.
 * <Switch checked={enabled} onChange={setEnabled} label="Send a daily summary" />
 * Use Checkbox inside forms that are saved; use Switch for a setting that applies at once.
 */
export function Switch({ checked, onChange, label, description, disabled = false, className, ...rest }) {
  const props = useFieldProps(rest);
  const labelId = useId();
  const control = (
    <button
      type="button"
      role="switch"
      aria-checked={Boolean(checked)}
      aria-labelledby={label ? labelId : undefined}
      disabled={disabled}
      className={cx('wc-switch', checked && 'is-on')}
      onClick={(e) => onChange && onChange(!checked, e)}
      {...props}
    >
      <span className="wc-switch__thumb" aria-hidden="true" />
    </button>
  );
  if (!label) return control;
  return (
    <span className={cx('wc-switchrow', disabled && 'is-disabled', className)}>
      {control}
      <span className="wc-checkbox__text" onClick={() => !disabled && onChange && onChange(!checked)}>
        <span id={labelId}>{label}</span>
        {description ? <span className="wc-checkbox__desc">{description}</span> : null}
      </span>
    </span>
  );
}

/** <Textarea value={notes} onChange={setNotes} rows={4} /> */
export function Textarea({ value, onChange, rows = 3, className, ...rest }) {
  const props = useFieldProps(rest);
  return <textarea className={cx('wc-input wc-textarea', className)} rows={rows} value={value ?? ''} onChange={(e) => onChange && onChange(e.target.value, e)} {...props} />;
}

/**
 * A search box with a leading icon and a clear button.
 * <SearchInput value={q} onChange={setQ} placeholder="Search brokers" aria-label="Search brokers" />
 * `className` goes on the wrapper (set a width there); `shortcut` shows a key hint while empty.
 * Escape clears the text.
 */
export function SearchInput({ value, onChange, placeholder = 'Search', className, size = 'md', shortcut, inputRef, onKeyDown, ...rest }) {
  const props = useFieldProps(rest);
  const own = useRef(null);
  const ref = inputRef || own;
  const text = value ?? '';
  return (
    <span className={cx('wc-search', size === 'sm' && 'wc-search--sm', className)}>
      <Search className="wc-search__icon" size={14} strokeWidth={1.75} aria-hidden="true" />
      <input
        ref={ref}
        type="text"
        role="searchbox"
        autoComplete="off"
        spellCheck={false}
        className="wc-input wc-search__input"
        placeholder={placeholder}
        value={text}
        onChange={(e) => onChange && onChange(e.target.value, e)}
        onKeyDown={(e) => {
          if (onKeyDown) onKeyDown(e);
          if (e.key === 'Escape' && text && !e.defaultPrevented) {
            e.stopPropagation();
            e.preventDefault();
            if (onChange) onChange('', e);
          }
        }}
        {...props}
      />
      {text ? (
        <button
          type="button"
          className="wc-search__clear"
          aria-label="Clear search"
          onClick={() => {
            if (onChange) onChange('');
            if (ref.current) ref.current.focus();
          }}
        >
          <X size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      ) : shortcut ? (
        <kbd className="wc-search__kbd">{shortcut}</kbd>
      ) : null}
    </span>
  );
}

/**
 * Two to five exclusive choices shown side by side.
 * <SegmentedControl aria-label="Range" value={range} onChange={setRange}
 *   options={[{ value: '6m', label: '6M' }, { value: '1y', label: '1Y' }, { value: 'all', label: 'All' }]} />
 * Options may carry a lucide `icon`. Left/Right arrows move the choice, Home/End jump to
 * the first and last. size: 'md' | 'sm'. It is as wide as its options; `block` stretches
 * it to the width of its container. Inside a <Field> it is named by the field's label;
 * elsewhere give it an aria-label.
 */
export function SegmentedControl({ value, onChange, options = [], size = 'md', block = false, className, ...rest }) {
  const { id, ...props } = useFieldProps(rest);
  const labelId = useFieldLabelId();
  if (!props['aria-label'] && !props['aria-labelledby'] && labelId) props['aria-labelledby'] = labelId;
  const refs = useRef({});
  const move = (e, index) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'Home' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'End' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    // Home and End start from just outside the row and walk inwards.
    let i = e.key === 'Home' ? -1 : e.key === 'End' ? options.length : index;
    for (let n = 0; n < options.length; n += 1) {
      i = (i + step + options.length) % options.length;
      if (!options[i].disabled) break;
    }
    const next = options[i];
    if (onChange) onChange(next.value);
    const el = refs.current[String(next.value)];
    if (el) el.focus();
  };
  const hasValue = options.some((option) => option.value === value);
  return (
    <div id={id} role="radiogroup" className={cx('wc-segmented', size === 'sm' && 'wc-segmented--sm', block && 'wc-segmented--block', className)} {...props}>
      {options.map((option, index) => {
        const selected = option.value === value;
        const Icon = option.icon;
        return (
          <button
            key={String(option.value)}
            ref={(el) => {
              refs.current[String(option.value)] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={option.ariaLabel}
            tabIndex={selected || (!hasValue && index === 0) ? 0 : -1}
            disabled={option.disabled}
            className={cx('wc-segmented__item', selected && 'is-selected')}
            onClick={() => onChange && onChange(option.value)}
            onKeyDown={(e) => move(e, index)}
          >
            {Icon ? <Icon size={14} strokeWidth={1.75} aria-hidden="true" /> : null}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
