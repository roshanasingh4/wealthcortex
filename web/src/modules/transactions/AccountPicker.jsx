import { api } from '../../lib/api.js';
import { humanize } from '../../lib/format.js';
import { SearchPicker } from './SearchPicker.jsx';

const searchAccounts = async (q, options) => {
  const rows = await api.get('/clients/search', { q }, options);
  return (Array.isArray(rows) ? rows : []).filter((row) => row.kind === 'account').map(({ id, code, name, status }) => ({ id, code, name, status }));
};

const resolveAccount = async (id) => {
  const row = await api.get(`/accounts/${id}`);
  return row ? { id: row.id, code: row.code, name: row.name, status: row.status } : null;
};

/** 'AC001 - Sample account' */
export const accountLabel = (account) => [account.code, account.name].filter(Boolean).join(' - ');

/**
 * Pick one account by code or name. Only accounts the user may see are offered.
 *
 * <AccountPicker value={accountId} onChange={(id, account) => setAccountId(id)} />
 *
 * value     account id or null
 * onChange  (id | null, { id, code, name, status } | null); accounts that are not active say so in the list
 * selected  optional { id, code, name } if you already have it (saves a request)
 */
export function AccountPicker({ value, onChange, selected, placeholder = 'Account code or name', ...rest }) {
  return (
    <SearchPicker
      value={value}
      selected={selected}
      onChange={onChange}
      search={searchAccounts}
      resolve={resolveAccount}
      labelOf={accountLabel}
      renderOption={(a) => (
        <span className="transactions-picker__row">
          <span className="transactions-picker__code">{a.code}</span>
          <span className="transactions-picker__name">{a.name}</span>
          {a.status && a.status !== 'active' ? <span className="transactions-picker__meta">{humanize(a.status)}</span> : null}
        </span>
      )}
      placeholder={placeholder}
      {...rest}
    />
  );
}
