// Compliance registers and filing packs: complaints over the history, the related-party register, and filings
// in each state. A filing is prepared by `compliance` and reviewed by `compliance2` (the reviewer must be a
// different compliance user), through the regulatory routes.

import { addDays, addMonths } from '../lib/dates.js';
import { FUND_HOUSES, ROLES_NOTE } from './names.js';
import { ROLES } from './masters.js';

// [when: a fraction of the history, or days before the as-of date (negative); category; who: 'pms' | 'investor';
//  description; days to resolve (null: still open); resolution]
const COMPLAINTS = [
  [0.14, 'reporting', 'pms', 'Quarterly statement not received by e-mail for the second quarter running.', 6, 'Statement sent again and the e-mail address on file corrected; the client confirmed receipt.'],
  [0.3, 'fees', 'pms', 'Disputes the management fee: says a top-up made in the last month was billed for the whole quarter.', 14, 'Shared the fee calculation with the daily values: the top-up was billed from the day it was received. Client accepted the invoice.'],
  [0.46, 'transactions', 'pms', 'Withdrawal request took eight working days to reach the bank account.', 9, 'Delay traced to a signature mismatch on the request form. Process note issued to the operations desk; apology sent.'],
  [0.63, 'service', 'pms', 'Relationship manager did not return calls for two weeks.', 4, 'Manager was on leave without a stand-in. A second contact has been named for the family.'],
  [0.8, 'performance', 'pms', 'Portfolio lagged its benchmark over the year; asks for a written explanation.', 21, 'Attribution note sent and a review meeting held with the fund manager. No change to the mandate.'],
  [-44, 'fees', 'investor', 'Questions the performance fee: asks how the hurdle and the high-water mark were applied to the fund.', null, null],
  [-9, 'reporting', 'pms', 'Capital gains statement does not agree with the broker contract notes for two sales.', null, null],
];
const TINY = [0, 2, 5, 6];

/** Quarter and half-year periods around a date: the current quarter to date, the last quarter, the last financial half-year. */
export function filingPeriods(asOf) {
  const month = Number(asOf.slice(5, 7));
  const currentFrom = `${asOf.slice(0, 4)}-${String(month - ((month - 1) % 3)).padStart(2, '0')}-01`;
  const quarterTo = addDays(currentFrom, -1);
  const quarterFrom = addMonths(currentFrom, -3);
  // financial half-years end on 31 March and 30 September
  const year = Number(quarterTo.slice(0, 4));
  const halfTo = [`${year}-09-30`, `${year}-03-31`, `${year - 1}-09-30`].find((d) => d <= quarterTo);
  return { current: [currentFrom, asOf], quarter: [quarterFrom, quarterTo], half: [addMonths(addDays(halfTo, 1), -6), halfTo] };
}

export async function seedRegulatory(S) {
  const { days, asOf, plan } = S;
  const compliance = S.api.as(S.users.compliance);
  const second = S.api.as(S.users.compliance2);
  const ops = S.api.as(S.users.ops);

  // complaints
  const pms = S.clients.accounts.filter((a) => !a.fund && a.state === 'active');
  const defs = S.profile.name === 'tiny' ? TINY.map((k) => COMPLAINTS[k]) : COMPLAINTS;
  let open = 0;
  for (const [k, [when, category, who, description, daysToResolve, resolution]] of defs.entries()) {
    const idx = when < 0 ? days.findLastIndex((d) => d <= addDays(asOf, when)) : plan.at(when);
    const received = days[Math.max(0, idx)];
    const from = who === 'investor' ? S.clients.investors.filter((i) => days[i.joinIdx] <= received) : pms.filter((a) => a.incIdx <= idx);
    const account = from.length ? from[(k * 3 + 1) % from.length] : null;
    const row = await (k % 3 === 1 ? ops : compliance).post('/complaints', {
      received_date: received, account_id: account?.id ?? null, complainant_name: account ? account.owner.name : 'Prospective client (no account)', category, description,
    });
    const resolved = daysToResolve === null ? null : addDays(received, daysToResolve);
    if (resolved && resolved <= asOf) await compliance.post(`/regulatory/complaints/${row.id}/resolve`, { resolved_date: resolved, resolution });
    else open += 1;
  }

  // related parties: an issuer and two securities, all of them held in client portfolios or the fund
  const from = addMonths(S.histStart, -12);
  const { rows: [house] } = await S.db.query('select id from issuer where code = $1', [FUND_HOUSES[0].code]);
  const equity = S.sec.byCode.get(ROLES.mergerInto);
  const unlisted = S.sec.of('unlisted')[0];
  const parties = [
    { issuer_id: house.id, relationship: 'Group company', note: `${FUND_HOUSES[0].name} is under common ownership with the firm's sponsor. ${ROLES_NOTE}`, valid_from: from },
    { security_id: equity.id, relationship: 'Entity of a director', note: `An independent director of the firm sits on the board of ${equity.name}.`, valid_from: from },
    { security_id: unlisted.id, relationship: 'Associate', note: 'A partner of the firm holds 4% of the company and a seat on its board.', valid_from: days[0] },
  ];
  for (const body of parties) await compliance.post('/related-parties', body);

  // filings: prepared by one compliance user, reviewed by the other
  const P = filingPeriods(asOf);
  const onOrBefore = (date) => (date > asOf ? asOf : date);
  const create = async (kind, [period_from, period_to], notes) => compliance.post('/regulatory/filings', { kind, period_from, period_to, notes });
  const review = (f) => second.post(`/regulatory/filings/${f.id}/review`, {});
  const file = (f, on) => compliance.post(`/regulatory/filings/${f.id}/file`, { filed_on: on });

  const half = await create('portfolio_manager', P.half, 'Half-yearly report. Figures agreed with the fee register and the custodian statements.');
  await review(half);
  await file(half, onOrBefore(addDays(P.half[1], 24)));
  const fund = await create('alternative_fund', P.quarter, 'Quarterly fund report for the trustee.');
  await review(fund);
  await file(fund, onOrBefore(addDays(P.quarter[1], 12)));
  const quarter = await create('portfolio_manager', P.quarter, 'Quarterly report. Reviewed; to be filed once the complaint still open over 30 days is closed.');
  await review(quarter);
  await create('portfolio_manager', P.current, 'Working draft for the current quarter; rebuild after the quarter end.');
  S.log(`regulatory… ${defs.length} complaints (${open} open), ${parties.length} related parties, 4 filings (2 filed, 1 reviewed, 1 draft)`);
}
