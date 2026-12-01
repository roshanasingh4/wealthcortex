import { today as localToday } from '../../lib/format.js';
import { DateInput, Select } from '../../ui';
import { RANGE_PRESETS, matchPreset, presetRange } from './lib/dates.js';

/**
 * A from/to period with presets on Indian financial year boundaries.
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
  const range = value || { from: '', to: '' };
  const matched = matchPreset(range, base);
  const preset = matched === 'all' && !allowAll ? 'custom' : matched;
  return (
    <span className="transactions-daterange" role="group" aria-label={label}>
      <Select
        aria-label={`${label}: preset`}
        value={preset}
        options={[...(allowAll ? [{ value: 'all', label: 'All dates' }] : []), ...RANGE_PRESETS.map((p) => ({ value: p.id, label: p.label }))]}
        onChange={(id) => {
          const next = id === 'all' ? { from: '', to: '' } : presetRange(id, base);
          if (next) onChange(next);
        }}
      />
      <DateInput aria-label={`${label}: from`} value={range.from} max={range.to || undefined} onChange={(from) => onChange({ ...range, from })} />
      <span className="muted">to</span>
      <DateInput aria-label={`${label}: to`} value={range.to} min={range.from || undefined} onChange={(to) => onChange({ ...range, to })} />
    </span>
  );
}
