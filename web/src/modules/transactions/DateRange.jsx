import { CalendarDays, Check, ChevronDown } from 'lucide-react';
import { formatDate, today as localToday } from '../../lib/format.js';
import { Button, DateInput, Popover, cx } from '../../ui';
import { RANGE_PRESETS, matchPreset, presetRange } from './lib/dates.js';
import './transactions.css';

const blankRange = { from: '', to: '' };

/** '1 Apr 2026 – 1 Dec 2026', 'From 1 Apr 2026', 'Until 1 Dec 2026' or 'All dates'. */
export function rangeText(range) {
  const { from, to } = range || blankRange;
  if (from && to) return `${formatDate(from)} – ${formatDate(to)}`;
  if (from) return `From ${formatDate(from)}`;
  if (to) return `Until ${formatDate(to)}`;
  return 'All dates';
}

/** The preset a range matches as of `today`, as { id, label }; 'custom' when it is none of them. */
export function rangePreset(range, today, allowAll = false) {
  const matched = matchPreset(range || blankRange, today || localToday());
  if (matched === 'all') return allowAll ? { id: 'all', label: 'All dates' } : { id: 'custom', label: 'Custom dates' };
  return { id: matched, label: RANGE_PRESETS.find((p) => p.id === matched)?.label || 'Custom dates' };
}

/**
 * The body of the date range popover: the presets as a list, then from and to.
 * Used by DateRange, and directly inside a FilterChip on list pages.
 * `onDone` is called after a preset is chosen (close the popover there). `inset` undoes the
 * padding of a padded popover (FilterChip) so the list and the rule run edge to edge.
 */
export function DateRangePanel({ value, onChange, today, label = 'Period', allowAll = false, onDone, inset = false }) {
  const base = today || localToday();
  const range = value || blankRange;
  const current = rangePreset(range, base, allowAll).id;
  const presets = [...(allowAll ? [{ id: 'all', label: 'All dates' }] : []), ...RANGE_PRESETS.filter((p) => p.id !== 'custom')];
  const choose = (id) => {
    const next = id === 'all' ? blankRange : presetRange(id, base);
    if (!next) return;
    onChange(next);
    if (onDone) onDone();
  };
  return (
    <div className={cx('transactions-daterange__panel', inset && 'transactions-daterange__panel--inset')}>
      <ul className="transactions-daterange__presets" role="listbox" aria-label={`${label}: preset`}>
        {presets.map((p) => (
          <li key={p.id} role="presentation">
            <button type="button" role="option" aria-selected={p.id === current} className={cx('transactions-daterange__preset', p.id === current && 'is-current')} onClick={() => choose(p.id)}>
              <span>{p.label}</span>
              {p.id === current ? <Check size={14} strokeWidth={2} aria-hidden="true" /> : null}
            </button>
          </li>
        ))}
      </ul>
      <div className="transactions-daterange__custom">
        <label className="transactions-daterange__field">
          <span>From</span>
          <DateInput aria-label={`${label}: from`} value={range.from} max={range.to || undefined} onChange={(from) => onChange({ ...range, from })} />
        </label>
        <label className="transactions-daterange__field">
          <span>To</span>
          <DateInput aria-label={`${label}: to`} value={range.to} min={range.from || undefined} onChange={(to) => onChange({ ...range, to })} />
        </label>
      </div>
    </div>
  );
}

/**
 * A from/to period with presets on Indian financial year boundaries: one compact button
 * that names the period and opens a popover with the presets and the two dates.
 *
 * const [range, setRange] = useState(() => presetRange('fytd', today()));
 * <DateRange value={range} onChange={setRange} />
 *
 * value     { from, to } as 'YYYY-MM-DD' (either may be '')
 * onChange  ({ from, to })
 * today     the date presets are worked out from (defaults to the local date)
 * label     names the period for screen readers, e.g. "Trade date"
 * allowAll  adds an "All dates" choice that yields { from: '', to: '' }
 */
export function DateRange({ value, onChange, today, label = 'Period', allowAll = false }) {
  const base = today || localToday();
  const range = value || blankRange;
  const preset = rangePreset(range, base, allowAll);
  const named = preset.id !== 'custom' && preset.id !== 'all';
  const dates = rangeText(range);
  const incomplete = !allowAll && (!range.from || !range.to);
  return (
    <span className="transactions-daterange" role="group" aria-label={label}>
      <Popover
        label={label}
        width={288}
        padded={false}
        trigger={
          <Button icon={CalendarDays} className={cx('transactions-daterange__trigger', incomplete && 'is-incomplete')} aria-label={`${label}: ${named ? `${preset.label}, ` : ''}${incomplete ? 'choose both dates' : dates}`}>
            <span className="transactions-daterange__name">{named ? preset.label : incomplete ? 'Choose dates' : dates}</span>
            {named ? <span className="transactions-daterange__dates">{dates}</span> : null}
            <ChevronDown className="transactions-daterange__chevron" size={14} strokeWidth={1.75} aria-hidden="true" />
          </Button>
        }
      >
        {({ close }) => <DateRangePanel value={range} onChange={onChange} today={base} label={label} allowAll={allowAll} onDone={close} />}
      </Popover>
    </span>
  );
}
