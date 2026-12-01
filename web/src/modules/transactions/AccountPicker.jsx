import { api } from '../../lib/api.js';
import { SearchPicker } from './SearchPicker.jsx';

const searchAccounts = async (q, options) => {
  const rows = await api.get('/clients/search', { q }, options);
  return (Array.isArray(rows) ? rows : []).filter((row) => row.kind === 'account').map(({ id, code, name }) => ({ id, code, name }));
};

const resolveAccount = async (id) => {
  const row = await api.get(`/accounts/${id}`);
  return row ? { id: row.id, code: row.code, name: row.name } : null;
};

/** 'AC001 - Sample account' */
export const accountLabel = (account) => [account.code, account.name].filter(Boolean).join(' - ');

/**
 * Pick one account by code or name. Only accounts the user may see are offered.
 *
 * <AccountPicker value={accountId} onChange={(id, account) => setAccountId(id)} />
 *
 * value     account id or null
 * onChange  (id | null, { id, code, name } | null)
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
        <>
          <span className="transactions-picker__code">{a.code}</span> {a.name}
        </>
      )}
      placeholder={placeholder}
      {...rest}
    />
  );
}
