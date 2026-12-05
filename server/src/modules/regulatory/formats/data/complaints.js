// Complaint data formats: by source for the period, the monthly trend of the financial year, and the annual trend.

import { addDays } from '../../../../lib/dates.js';
import { complaintTally, financialYear, monthsBetween } from '../calc.js';
import { complaintsFor } from './common.js';

const pick = ({ opening, received, resolved, closing, over_3_months, average_days }) => ({ opening, received, resolved, closing, over_3_months, average_days });
const sumRows = (rows) => rows.reduce((t, r) => ({ received: t.received + r.received, resolved: t.resolved + r.resolved }), { received: 0, resolved: 0 });

export async function complaints(db, { from, to, template, f }) {
  const { activity, annualYears = 4, completedYearsOnly = false } = template.options;
  const all = await complaintsFor(db, activity, f);
  // Complaints raised only because someone impersonated the adviser are shown on their own line and left out of the counts.
  const impersonation = all.filter((c) => c.impersonation && c.received_date >= from && c.received_date <= to).length;
  const counted = activity === 'ia' ? all.filter((c) => !c.impersonation) : all;
  const period = {};
  for (const source of ['direct', 'scores', 'other']) period[source] = pick(complaintTally(counted.filter((c) => c.source === source), from, to));
  period.total = pick(complaintTally(counted, from, to));

  const fy = financialYear(to);
  const months = monthsBetween(fy.from, to).map((m) => ({ label: m.label, ...pick(complaintTally(counted, m.from, m.to)) }));
  const lastYear = completedYearsOnly && to < fy.to ? financialYear(addDays(fy.from, -1)) : fy;
  const years = [];
  for (let y = lastYear, i = 0; i < annualYears; i += 1, y = financialYear(addDays(y.from, -1))) years.unshift({ label: y.label, ...pick(complaintTally(counted, y.from, y.to > to ? to : y.to)) });
  const totalOf = (rows) => ({ opening: rows[0]?.opening ?? 0, ...sumRows(rows), closing: rows[rows.length - 1]?.closing ?? 0 });

  const checks = [];
  for (const [label, t] of [['Complaints of the period', period.total], ...months.map((m) => [m.label, m])]) {
    checks.push({ check: `${label}: pending at the start + received - resolved = pending at the end`, expected: String(t.opening + t.received - t.resolved), reported: String(t.closing), difference: String(t.closing - (t.opening + t.received - t.resolved)), ok: t.opening + t.received - t.resolved === t.closing });
  }
  const bySource = ['direct', 'scores', 'other'].reduce((n, s) => n + period[s].closing, 0);
  checks.push({ check: 'Pending by source adds up to the total pending', expected: String(period.total.closing), reported: String(bySource), difference: String(bySource - period.total.closing), ok: bySource === period.total.closing });
  if (!counted.length) f.info('no_complaints', 'No complaints are recorded for this activity, so every count is zero.');
  return { data: { period, monthly: { rows: months, total: totalOf(months) }, annual: { rows: years, total: totalOf(years) } }, vars: { impersonation }, checks };
}
