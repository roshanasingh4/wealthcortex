import { Link } from 'react-router-dom';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatMoney } from '../../lib/format.js';
import { StatusBadge } from '../../ui';

/** An investor account in a table cell: the code in the monospace face, then the name. */
export function Investor({ code, name, to }) {
  return (
    <span className="funds-investor">
      {to ? <Link to={to} className="mono funds-investor__code">{code}</Link> : <span className="mono funds-investor__code">{code}</span>}
      {name ? <span className="funds-investor__name">{name}</span> : null}
    </span>
  );
}

/** A status pill whose label (and, where the shared badge has no mapping, tone) comes from one of the maps in util.js. */
export function MappedStatus({ status, map }) {
  return <StatusBadge status={status} tone={map[status]?.tone} label={map[status]?.label} />;
}

/** A headline amount: whole rupees with the rupee sign, the exact figure as the tooltip. */
export function Whole({ value }) {
  const firm = useFirmContext();
  if (value === null || value === undefined || value === '') return '—';
  return <span title={formatMoney(value)}>{formatMoney(value, { currency: firm.base_currency || 'INR', decimals: 0 })}</span>;
}
