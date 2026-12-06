// The part of the home page that follows what the user does: a row of figures for operations, fund managers,
// relationship managers and compliance, each opening the screen where that work is done.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney, formatQty } from '../../lib/format.js';
import { MetricCard, MetricRow, Section, SegmentedControl } from '../../ui';

const TITLES = {
  operations: 'Operations today',
  fund_manager: 'Your portfolios',
  relationship_manager: 'Your clients',
  compliance: 'Compliance today',
};

function shown(card, currency) {
  if (card.format === 'money') return <span title={formatMoney(card.value, { currency })}>{formatMoney(card.value, { currency, decimals: 0 })}</span>;
  if (card.format === 'date') return formatDate(card.value);
  if (card.format === 'count') return formatQty(card.value);
  return String(card.value);
}

/** Nothing is drawn for a user who holds none of the four roles, or when the figures cannot be read. */
export function RoleHome({ currency }) {
  const coverage = useCoverage();
  const [picked, setPicked] = useState('');
  const params = { ...coverage.params, ...(picked ? { role: picked } : {}) };
  const home = useQuery({
    queryKey: ['dashboard', 'role-home', params],
    queryFn: () => api.get('/dashboard/role-home', params),
    placeholderData: (previous) => previous,
    retry: false,
  });
  const data = home.data;
  if (!data?.role || !data.cards?.length) return null;
  const roles = data.roles || [];
  return (
    <Section
      className="overview-role"
      title={TITLES[data.role] || data.label}
      actions={roles.length > 1 ? (
        <SegmentedControl size="sm" aria-label="Show the figures for" value={data.role} onChange={setPicked} options={roles.map((r) => ({ value: r.role, label: r.label }))} />
      ) : null}
    >
      <MetricRow className="overview-role__cards">
        {data.cards.map((card) => (
          <MetricCard key={card.key} label={card.label} value={shown(card, currency)} hint={card.hint || undefined} tone={card.tone || undefined} to={card.link} />
        ))}
      </MetricRow>
    </Section>
  );
}
