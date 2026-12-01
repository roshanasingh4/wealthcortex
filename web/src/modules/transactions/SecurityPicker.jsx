import { api } from '../../lib/api.js';
import { formatDate, formatQty } from '../../lib/format.js';
import { SearchPicker } from './SearchPicker.jsx';

const resolveSecurity = async (id) => {
  const row = await api.get(`/securities/${id}/full`);
  if (!row) return null;
  return { id: row.id, code: row.code, name: row.name, isin: row.isin, family: row.family, price: row.latest_price?.close ?? row.price ?? null, price_date: row.latest_price?.date ?? row.price_date ?? null };
};

/** 'ALPHA - Alpha Industries' */
export const securityLabel = (security) => [security.code, security.name].filter(Boolean).join(' - ');

/**
 * Pick one security by code, name or ISIN. Each match shows its ISIN and latest price.
 *
 * <SecurityPicker value={securityId} onChange={(id, security) => setSecurityId(id)} families={['equity']} />
 *
 * value     security id or null
 * onChange  (id | null, { id, code, name, isin, family, price, price_date } | null)
 * families  optional security families to limit the search to (equity, fund, debt,
 *           discounted, deposit, future, option, other)
 */
export function SecurityPicker({ value, onChange, selected, families, placeholder = 'Code, name or ISIN', ...rest }) {
  const allowed = Array.isArray(families) && families.length ? families : null;
  const search = async (q, options) => {
    // The search takes one family; for several, ask for everything and keep the ones allowed.
    const rows = await api.get('/securities/search', { q, family: allowed && allowed.length === 1 ? allowed[0] : undefined }, options);
    const list = Array.isArray(rows) ? rows : [];
    return allowed ? list.filter((row) => allowed.includes(row.family)) : list;
  };
  return (
    <SearchPicker
      value={value}
      selected={selected}
      onChange={onChange}
      search={search}
      searchKey={allowed ? allowed.join(',') : ''}
      resolve={resolveSecurity}
      labelOf={securityLabel}
      renderOption={(s) => (
        <span className="transactions-picker__security">
          <span>
            <span className="transactions-picker__code">{s.code}</span> {s.name}
          </span>
          <span className="transactions-picker__meta">
            {s.isin || 'No ISIN'}
            {' · '}
            {s.price ? `${formatQty(s.price, { minDecimals: 2 })} on ${formatDate(s.price_date)}` : 'No price'}
          </span>
        </span>
      )}
      placeholder={placeholder}
      {...rest}
    />
  );
}
