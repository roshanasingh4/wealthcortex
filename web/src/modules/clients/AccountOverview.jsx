import { Link } from 'react-router-dom';
import { useResourceMeta } from '../../crud/useResourceMeta.js';
import { formatDate, formatMoney, formatPct } from '../../lib/format.js';
import { KeyValue, LinkButton } from '../../ui';
import { optionLabel } from './util.js';

const ADDRESS_ORDER = ['line1', 'line2', 'line3', 'street', 'area', 'city', 'district', 'state', 'postal_code', 'pincode', 'country'];
const yesNo = (v) => (v === null || v === undefined ? null : v ? 'Yes' : 'No');

/** An address stored as JSON ({ line1, city, ... }) or as plain text, on separate lines. */
function Address({ value }) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  // jsonb does not keep key order, so the usual parts are put in postal order first.
  const keys = [...ADDRESS_ORDER.filter((k) => k in value), ...Object.keys(value).filter((k) => !ADDRESS_ORDER.includes(k))];
  const lines = keys.map((k) => value[k]).filter((part) => part !== null && part !== undefined && typeof part !== 'object' && String(part).trim() !== '');
  if (!lines.length) return null;
  return (
    <span className="clients-address">
      {lines.map((line, index) => (
        <span key={index}>{String(line)}</span>
      ))}
    </span>
  );
}

function Group({ title, items, columns = 3 }) {
  return (
    <section aria-label={title}>
      <h2>{title}</h2>
      <KeyValue columns={columns} items={items} />
    </section>
  );
}

/** The Overview tab: the account's own fields, grouped. Editing happens on the generic account form. */
export function AccountOverview({ account, canWrite }) {
  const { resource } = useResourceMeta('accounts');
  const pick = (field) => optionLabel(resource, field, account[field]);
  const here = `/clients/accounts/${account.id}`;
  const address = <Address value={account.address} />;
  const mailing = <Address value={account.mailing_address} />;
  const hasAddress = (v) => v && (typeof v === 'string' ? v.trim() : Object.values(v).some((part) => part !== null && String(part).trim() !== ''));

  return (
    <div className="stack-lg">
      <Group
        title="Identity"
        items={[
          { label: 'Account code', value: account.code },
          { label: 'Account name', value: account.name },
          { label: 'Owner', value: <Link to={`/r/owners/${account.owner_id}?return_to=${here}`}>{account.owner_name}</Link> },
          { label: 'Family group', value: <Link to={`/r/family-groups/${account.family_group_id}?return_to=${here}`}>{account.family_group_name}</Link> },
          { label: 'Account kind', value: pick('account_kind') },
          { label: 'Holding mode', value: pick('holding_mode') },
          { label: 'Pool', value: account.pool_name, hidden: !account.pool_id },
          { label: 'Inception date', value: formatDate(account.inception_date) },
          { label: 'Performance start date', value: formatDate(account.performance_start_date) },
          { label: 'Closed on', value: formatDate(account.closed_date), hidden: !account.closed_date },
        ]}
      />
      <Group
        title="Service type and strategy"
        items={[
          { label: 'Service type', value: pick('service_type') },
          { label: 'Strategy', value: account.strategy_name ? `${account.strategy_name} (${account.strategy_code})` : null },
          { label: 'Risk profile', value: pick('risk_profile') },
          { label: 'Investor classification', value: account.investor_class },
          { label: 'Occupation', value: account.occupation },
          { label: 'Annual income', value: account.annual_income ? formatMoney(account.annual_income) : null },
          { label: 'Net worth', value: account.net_worth ? formatMoney(account.net_worth) : null },
        ]}
      />
      <Group
        title="Tax and lot method"
        items={[
          { label: 'Taxable', value: yesNo(account.taxable) },
          { label: 'Residency', value: pick('residency') },
          { label: 'Tax-lot method', value: pick('lot_method') },
          { label: 'Default treatment of inflows', value: pick('default_capital_treatment') },
          { label: 'KYC status', value: pick('kyc_status') },
          { label: 'KYC reference', value: account.kyc_ref },
        ]}
      />
      <Group
        title="Distributor"
        items={[
          { label: 'Distributor', value: account.distributor_name ? `${account.distributor_name} (${account.distributor_code})` : null },
          { label: 'Distributor share of fees', value: account.distributor_share_pct ? formatPct(account.distributor_share_pct) : null },
          { label: 'Share reports with distributor', value: yesNo(account.share_reports_with_distributor) },
        ]}
      />
      <Group
        title="Contact and addresses"
        columns={2}
        items={[
          { label: 'Email', value: account.email },
          { label: 'Phone', value: account.phone },
          { label: 'Address', value: hasAddress(account.address) ? address : null },
          { label: 'Mailing address', value: hasAddress(account.mailing_address) ? mailing : null },
          { label: 'Notes', value: account.notes, hidden: !account.notes },
        ]}
      />
      {canWrite ? (
        <div>
          <LinkButton to={`/r/accounts/${account.id}?return_to=${here}`}>Edit details</LinkButton>
        </div>
      ) : null}
    </div>
  );
}
