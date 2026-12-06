import { formatQty } from '../../lib/format.js';

export const WRITE_ROLES = ['admin', 'operations'];
export const NAV_COMPUTE_ROLES = ['admin', 'operations', 'fund_manager'];
export const NAV_PUBLISH_ROLES = ['admin', 'checker', 'fund_manager'];

export const formatNav = (v) => formatQty(v, { minDecimals: 4, maxDecimals: 4 });
/** Units to the fund's own number of decimals (4 unless the fund says otherwise). */
export const formatUnits = (v, decimals = 4) => formatQty(v, { minDecimals: decimals, maxDecimals: decimals });

/** '15:00:00' -> '15:00'. */
export const shortTime = (v) => (v ? String(v).slice(0, 5) : '');
/** True for a time of day typed as hours and minutes, like 14:30. */
export const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v ?? '').trim());
/** Whether an instruction received at `time` ('HH:MM') misses the fund's dealing cut-off (at the cut-off is in time). */
export const afterCutoff = (fund, time) => Boolean(fund?.dealing_cutoff_time) && isTime(time) && `${String(time).trim()}:00` > String(fund.dealing_cutoff_time).padEnd(8, ':00').slice(0, 8);

export const KIND_LABELS = {
  subscription: 'Subscription', redemption: 'Redemption', transfer_in: 'Transfer in', transfer_out: 'Transfer out', distribution_reinvest: 'Distribution reinvested',
};

/** How a unit transaction's status reads on screen. `tone` is set only where the shared badge has no mapping. */
export const TXN_STATUS = {
  pending: { label: 'Pending NAV' },
  allotted: { tone: 'positive', label: 'Allotted' },
  cancelled: { label: 'Cancelled' },
};
export const NAV_STATUS = {
  draft: { label: 'Draft, awaiting publication' },
  published: { label: 'Published' },
  superseded: { label: 'Superseded' },
};
export const DISTRIBUTION_STATUS = {
  declared: { tone: 'warning', label: 'Declared, not paid' },
  paid: { label: 'Paid' },
  cancelled: { label: 'Cancelled' },
};
export const DISTRIBUTION_KINDS = [{ value: 'income', label: 'Income' }, { value: 'capital', label: 'Return of capital' }];
export const distributionKind = (v) => (v === 'capital' ? 'Return of capital' : 'Income');

/** True when a decimal string is a number greater than zero (no float arithmetic on money). */
export const isPositive = (v) => /^\d+(\.\d+)?$/.test(String(v ?? '').trim()) && /[1-9]/.test(String(v));

/** Compare two non-negative decimal strings: -1, 0 or 1. */
export function compareDecimal(a, b) {
  const norm = (v) => {
    const [i, f = ''] = String(v || '0').trim().split('.');
    return [i.replace(/^0+(?=\d)/, ''), f.replace(/0+$/, '')];
  };
  const [ai, af] = norm(a);
  const [bi, bf] = norm(b);
  if (ai.length !== bi.length) return ai.length < bi.length ? -1 : 1;
  if (ai !== bi) return ai < bi ? -1 : 1;
  const len = Math.max(af.length, bf.length);
  const x = af.padEnd(len, '0');
  const y = bf.padEnd(len, '0');
  return x === y ? 0 : x < y ? -1 : 1;
}

export const investorOptions = (rows) => (rows || []).map((r) => ({ value: String(r.id), label: `${r.code} ${r.name}` }));
export const classOptions = (rows) => (rows || []).filter((c) => c.active).map((c) => ({ value: c.code, label: `${c.code} ${c.name}` }));
