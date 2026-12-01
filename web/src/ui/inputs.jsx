import { useFieldProps } from './Field.jsx';
import './fields.css';

// Every control here is controlled and calls onChange with the VALUE, not the event:
//   <TextInput value={name} onChange={setName} />

function cx(...parts) {
  return parts.filter(Boolean).join(' ');
}

/** <TextInput value={name} onChange={setName} placeholder="Search brokers" /> */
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

/** <DateInput value={tradeDate} onChange={setTradeDate} max={today()} />   value: 'YYYY-MM-DD' or '' */
export function DateInput({ value, onChange, className, ...rest }) {
  const props = useFieldProps(rest);
  return <input type="date" className={cx('wc-input wc-input--date', className)} value={value ?? ''} onChange={(e) => onChange && onChange(e.target.value, e)} {...props} />;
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
    <select className={cx('wc-input wc-select', className)} value={current} onChange={handle} {...props}>
      {placeholder !== undefined ? <option value="">{placeholder}</option> : null}
      {options.map((option) => (
        <option key={String(option.value)} value={String(option.value)} disabled={option.disabled}>
          {option.label ?? String(option.value)}
        </option>
      ))}
    </select>
  );
}

/** <Checkbox checked={active} onChange={setActive} label="Active" /> */
export function Checkbox({ checked, onChange, label, className, disabled, ...rest }) {
  const props = useFieldProps(rest);
  const input = <input type="checkbox" className="wc-checkbox__box" checked={Boolean(checked)} disabled={disabled} onChange={(e) => onChange && onChange(e.target.checked, e)} {...props} />;
  if (!label) return input;
  return (
    <label className={cx('wc-checkbox', disabled && 'is-disabled', className)}>
      {input}
      <span>{label}</span>
    </label>
  );
}

/** <Textarea value={notes} onChange={setNotes} rows={4} /> */
export function Textarea({ value, onChange, rows = 3, className, ...rest }) {
  const props = useFieldProps(rest);
  return <textarea className={cx('wc-input wc-textarea', className)} rows={rows} value={value ?? ''} onChange={(e) => onChange && onChange(e.target.value, e)} {...props} />;
}
