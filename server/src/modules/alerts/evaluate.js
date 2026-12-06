// Gathers the figures a rule needs, runs the pure evaluators and stores what fired.

import { insert, many, one } from '../../db.js';
import { badRequest } from '../../http.js';
import { resolveAccounts, scopeLabel } from '../../lib/coverage.js';
import { addDays, isDate, today } from '../../lib/dates.js';
import { D, ZERO } from '../../lib/money.js';
import { getPrices } from '../securities/prices.js';
import { holdingRule, longTermOn } from '../transactions/engine.js';
import { HOLDING_COLS, termThresholds } from '../transactions/service.js';
import { valuationAsOf } from '../valuation/service.js';
import { isDue, loadHolidays } from './calendar.js';
import { evaluateCondition, normalizeCondition } from './conditions.js';
import { escalateAlerts, queueDigests, queueImmediate } from './delivery.js';

const sumOf = (rows, key) => rows.reduce((s, r) => s.plus(D(r[key])), ZERO);

/** A cache shared by the rules of one run so that rules with the same coverage value it once. */
export function newCache() {
  return new Map();
}

async function cached(cache, key, load) {
  if (!cache.has(key)) cache.set(key, load());
  return cache.get(key);
}

const idsKey = (ids) => ids.join(',');

/** Open accounts (active or suspended) of the rule's coverage that exist on the date. */
function coverageAccounts(db, rule, user, cache) {
  return cached(cache, `accounts:${rule.scope_kind}:${rule.scope_id ?? ''}:${user?.id ?? ''}`, async () => {
    const ids = await resolveAccounts(db, user, rule.scope_kind, rule.scope_id);
    if (!ids.length) return [];
    return many(db, `
      select id, code, name, status, inception_date, kyc_status from account
      where id = any($1) and status in ('active', 'suspended') order by id`, [ids]);
  });
}

const valuation = (db, ids, date, cache) => cached(cache, `val:${idsKey(ids)}:${date}`, () => valuationAsOf(db, ids, date));

const flowsSince = (db, ids, from, to, cache) => cached(cache, `flow:${idsKey(ids)}:${from}:${to}`, async () => {
  const rows = await many(db, `
    select account_id, sum(amount) as amount from capital_flow
    where account_id = any($1) and date > $2 and date <= $3 group by account_id`, [ids, from, to]);
  return new Map(rows.map((r) => [r.account_id, D(r.amount)]));
});

const label = (a) => `${a.name} (${a.code})`;

async function portfolioSubjects(db, rule, date, accounts, cache) {
  const c = rule.condition;
  const ids = accounts.map((a) => a.id);
  const core = await valuation(db, ids, date, cache);
  let then = null;
  let flow = null;
  if (c.days) {
    const from = addDays(date, -c.days);
    flow = await flowsSince(db, ids, from, date, cache);
    if (c.type === 'value_change_pct') then = new Map((await valuation(db, ids, from, cache)).accounts.map((a) => [a.account_id, D(a.net_value)]));
  }
  const byAccount = new Map(core.accounts.map((a) => [a.account_id, a]));
  // Holdings grouped by account in one pass (filtering every holding for each account was quadratic for a firm).
  const holdingsOf = new Map();
  for (const h of core.holdings) (holdingsOf.get(h.account_id) ?? holdingsOf.set(h.account_id, []).get(h.account_id)).push(h);
  const subjects = accounts.map((a) => {
    const v = byAccount.get(a.id);
    const holdings = holdingsOf.get(a.id) ?? [];
    return {
      account_id: a.id, label: label(a), net_value: v.net_value, cash: v.cash, cost: v.cost,
      unrealized_gain: sumOf(holdings, 'unrealized_gain').toFixed(4), holdings,
      // An account that did not exist at the start of the period has no starting value to compare with.
      value_then: then && (!a.inception_date || a.inception_date <= addDays(date, -c.days)) ? then.get(a.id)?.toFixed(4) ?? null : null,
      flow_since: flow ? (flow.get(a.id) ?? ZERO).toFixed(4) : '0',
    };
  });
  if (c.level !== 'coverage') return subjects;

  // The coverage as one portfolio: the same security held in several accounts is one position.
  const merged = new Map();
  for (const h of core.holdings) {
    const m = merged.get(h.security_id) || { security_id: h.security_id, security_name: h.security_name, priced: h.priced, market_value: ZERO, accrued_income: ZERO, cost: ZERO, unrealized_gain: ZERO };
    for (const k of ['market_value', 'accrued_income', 'cost', 'unrealized_gain']) m[k] = m[k].plus(D(h[k]));
    merged.set(h.security_id, m);
  }
  const holdings = [...merged.values()].map((m) => ({
    ...m, market_value: m.market_value.toFixed(4), accrued_income: m.accrued_income.toFixed(4), cost: m.cost.toFixed(4), unrealized_gain: m.unrealized_gain.toFixed(4),
  }));
  return [{
    account_id: null, label: await scopeLabel(db, rule.scope_kind, rule.scope_id),
    net_value: sumOf(subjects, 'net_value').toFixed(4), cash: sumOf(subjects, 'cash').toFixed(4), cost: sumOf(subjects, 'cost').toFixed(4),
    unrealized_gain: sumOf(subjects, 'unrealized_gain').toFixed(4), holdings,
    value_then: then ? [...then.values()].reduce((s, v) => s.plus(v), ZERO).toFixed(4) : null,
    flow_since: sumOf(subjects, 'flow_since').toFixed(4),
  }];
}

async function marketSubjects(db, rule, date, accounts, cache) {
  const c = rule.condition;
  let securityIds;
  if (c.security_id) securityIds = [c.security_id];
  else {
    const ids = accounts.map((a) => a.id);
    securityIds = ids.length ? [...new Set((await valuation(db, ids, date, cache)).holdings.map((h) => h.security_id))] : [];
  }
  if (!securityIds.length) return [];
  const names = await many(db, 'select id, name from security where id = any($1) order by name, id', [securityIds]);
  const now = await getPrices(db, securityIds, date);
  const before = c.days ? await getPrices(db, securityIds, addDays(date, -c.days)) : new Map();
  return names.map((s) => ({
    account_id: null, security_id: s.id, security_name: s.name,
    price: now.get(s.id)?.close ?? null, price_date: now.get(s.id)?.date ?? null,
    price_then: before.get(s.id)?.close ?? null, price_then_date: before.get(s.id)?.date ?? null,
  }));
}

async function accountSubjects(db, rule, date, accounts, cache) {
  const c = rule.condition;
  const ids = accounts.map((a) => a.id);
  const maturities = new Map();
  const lots = new Map();
  let lastActivity = new Map();
  const push = (map, accountId, row) => { if (!map.has(accountId)) map.set(accountId, []); map.get(accountId).push(row); };

  if (c.type === 'maturity_within_days') {
    const core = await valuation(db, ids, date, cache);
    const held = [...new Set(core.holdings.filter((h) => ['debt', 'deposit', 'discounted'].includes(h.security_family)).map((h) => h.security_id))];
    const dates = new Map((held.length ? await many(db, 'select id, maturity_date from security where id = any($1)', [held]) : []).map((s) => [s.id, s.maturity_date]));
    for (const h of core.holdings) {
      if (dates.get(h.security_id)) push(maturities, h.account_id, { security_id: h.security_id, security_name: h.security_name, maturity_date: dates.get(h.security_id) });
    }
  }
  if (c.type === 'no_activity_days') {
    lastActivity = new Map((await many(db, `
      select account_id, max(trade_date) as last from txn
      where account_id = any($1) and status = 'posted' and trade_date <= $2 group by account_id`, [ids, date])).map((r) => [r.account_id, r.last]));
  }
  if (c.type === 'lots_turning_long_term_within_days') {
    const thresholds = await termThresholds(db);
    const rows = await many(db, `
      select l.account_id, l.security_id, s.name as security_name, l.acquired_date, l.quantity_remaining as quantity,
        ${HOLDING_COLS}
      from tax_lot l join security s on s.id = l.security_id left join security_subtype ss on ss.id = s.security_subtype_id
      where l.account_id = any($1) and l.side = 'long' and l.quantity_remaining > 0 and l.open_date <= $2
      order by l.account_id, s.name, l.acquired_date`, [ids, date]);
    // long_term_on: the first date the lot is long term (null when its kind of security never is), by the shared rule.
    for (const r of rows) push(lots, r.account_id, { ...r, long_term_on: longTermOn(r.acquired_date, holdingRule(r, thresholds)) });
  }
  return accounts.map((a) => ({
    account_id: a.id, label: label(a), status: a.status, inception_date: a.inception_date, kyc_status: a.kyc_status,
    last_activity_date: lastActivity.get(a.id) ?? null, maturities: maturities.get(a.id) ?? [], lots: lots.get(a.id) ?? [],
  }));
}

const SUBJECTS = { portfolio: portfolioSubjects, market: marketSubjects, account: accountSubjects };

/**
 * Evaluate one rule on a date without storing anything.
 * @param rule  { kind, scope_kind, scope_id, condition, ... } (a row of alert_rule, or an unsaved one)
 * @param user  limits the coverage to what this user may see; null evaluates the rule's whole coverage
 * @returns [{ account_id, security_id, value, threshold, message }]
 */
export async function evaluateRule(db, rule, date, { user = null, cache = newCache() } = {}) {
  if (typeof rule?.kind !== 'string' || !Object.prototype.hasOwnProperty.call(SUBJECTS, rule.kind)) throw badRequest('Unknown kind of alert rule', [{ path: 'kind', message: 'Unknown' }]);
  const clean = { ...rule, condition: normalizeCondition(rule.kind, rule.condition) };
  const accounts = (await coverageAccounts(db, clean, user, cache)).filter((a) => !a.inception_date || a.inception_date <= date);
  const subjects = await SUBJECTS[clean.kind](db, clean, date, accounts, cache);
  const out = [];
  for (const subject of subjects) {
    for (const r of evaluateCondition(clean.condition, subject, { date })) {
      out.push({ account_id: subject.account_id ?? null, security_id: r.security_id ?? subject.security_id ?? null, value: r.value, threshold: r.threshold, message: r.message });
    }
  }
  return out;
}

/** The message that would be e-mailed for an event (nothing is sent; it is stored with the event). */
export function emailFor(rule, date, message) {
  if (!rule.notify_email) return { notify_email: null, email_subject: null, email_body: null };
  return {
    notify_email: rule.notify_email,
    email_subject: `WealthCortex alert: ${rule.name}`,
    email_body: `${message}\n\nRule: ${rule.name}\nDate: ${date}\n\nOpen the Alerts page to acknowledge or close this alert.`,
  };
}

/**
 * Store what a rule fired. Returns { created, existing, suppressed, events }: `suppressed` counts what the rule's
 * quiet period held back, `events` are the rows created ({ id, account_id, message }).
 */
async function storeEvents(db, rule, date, fired, user) {
  let created = 0;
  let existing = 0;
  let suppressed = 0;
  const events = [];
  const quiet = Number(rule.cooldown_days) || 0;
  for (const f of fired) {
    if (rule.keep_open) {
      const open = await one(db, `
        update alert_event set last_seen_on = $4, value = $5, updated_at = now()
        where id = (select id from alert_event where alert_rule_id = $1 and status = 'open'
          and coalesce(account_id, 0) = coalesce($2::bigint, 0) and coalesce(security_id, 0) = coalesce($3::bigint, 0)
          order by triggered_on desc limit 1)
        returning id`, [rule.id, f.account_id, f.security_id, date, f.value]);
      if (open) { existing += 1; continue; }
    }
    // Quiet period: the same account and security was raised less than `cooldown_days` days ago, whatever became of it.
    if (quiet > 0) {
      const recent = await one(db, `
        select id from alert_event where alert_rule_id = $1 and coalesce(account_id, 0) = coalesce($2::bigint, 0)
          and coalesce(security_id, 0) = coalesce($3::bigint, 0) and triggered_on < $4::date and triggered_on > $4::date - $5::int limit 1`,
      [rule.id, f.account_id, f.security_id, date, quiet]);
      if (recent) { suppressed += 1; continue; }
    }
    const mail = emailFor(rule, date, f.message);
    const row = await one(db, `
      insert into alert_event (alert_rule_id, account_id, security_id, triggered_on, last_seen_on, value, threshold, message,
        notify_email, email_subject, email_body, created_by, updated_by)
      values ($1, $2, $3, $4, $4, $5, $6, $7, $8, $9, $10, $11, $11)
      on conflict (alert_rule_id, coalesce(account_id, 0), coalesce(security_id, 0), triggered_on) do nothing
      returning id`,
    [rule.id, f.account_id, f.security_id, date, f.value, f.threshold, f.message, mail.notify_email, mail.email_subject, mail.email_body, user?.id ?? null]);
    if (row) {
      created += 1;
      events.push({ id: row.id, account_id: f.account_id, message: f.message });
    } else existing += 1;
  }
  return { created, existing, suppressed, events };
}

/**
 * Run the alert rules that are due on `date` and store the events they raise.
 *
 * Due: daily rules on every run; weekly rules on Monday (or the first business day of the week when Monday is
 * a holiday); monthly rules on the first business day of the month. `force` runs the chosen rules whatever
 * their frequency. Inactive rules never run. The same rule + account + security is stored at most once per
 * day, so running twice on a date adds nothing. Records a job_run named 'alerts_evaluate'.
 *
 * @param db    the pool or a transaction client
 * @param date  business date 'YYYY-MM-DD' (defaults to the firm's processing date, then today)
 * @param user  who is running it (stored on the job and the events); may be null
 * @param opts  { ruleIds?: number[], force?: boolean }
 * After the rules it queues the e-mail summaries of the day and escalates alerts nobody acknowledged in time
 * (see delivery.js). A rule's `cooldown_days` holds back a repeat for the same account and security.
 *
 * @returns { job_run_id, date, rules_evaluated, rules_skipped, rules_failed, events_created, events_existing,
 *            events_suppressed, escalated, mail_queued, mail_withheld,
 *            rules: [{ id, name, due, fired, created, existing, suppressed, error? }] }
 */
export async function evaluateAlerts(db, date, user = null, { ruleIds = null, force = false } = {}) {
  let runDate = date;
  if (!runDate) runDate = (await one(db, 'select processing_date from firm where processing_date is not null order by id limit 1'))?.processing_date ?? today();
  if (!isDate(runDate)) throw new Error('evaluateAlerts needs a date (YYYY-MM-DD)');
  const job = await insert(db, 'job_run', {
    job: 'alerts_evaluate', business_date: runDate, params: JSON.stringify({ rule_ids: ruleIds, force }), created_by: user?.id ?? null, updated_by: user?.id ?? null,
  });
  try {
    const rules = await many(db, `select * from alert_rule where active and ($1::bigint[] is null or id = any($1)) order by id`, [ruleIds]);
    const holidays = await loadHolidays(db, addDays(runDate, -40), addDays(runDate, 7));
    const cache = newCache();
    const summary = { date: runDate, rules_evaluated: 0, rules_skipped: 0, rules_failed: 0, events_created: 0, events_existing: 0, events_suppressed: 0, escalated: 0, mail_queued: 0, mail_withheld: 0, rules: [] };
    for (const rule of rules) {
      const due = force || isDue(rule.frequency, runDate, holidays);
      if (!due) {
        summary.rules_skipped += 1;
        summary.rules.push({ id: rule.id, name: rule.name, due: false, fired: 0, created: 0, existing: 0, suppressed: 0 });
        continue;
      }
      try {
        // Rules run on their whole coverage: who presses the button must not change what is monitored.
        const fired = await evaluateRule(db, rule, runDate, { cache });
        const { events, ...stored } = await storeEvents(db, rule, runDate, fired, user);
        const mail = await queueImmediate(db, rule, events, runDate);
        summary.events_suppressed += stored.suppressed;
        summary.mail_queued += mail.queued;
        summary.mail_withheld += mail.withheld;
        await db.query('update alert_rule set last_evaluated_on = $2 where id = $1', [rule.id, runDate]);
        summary.rules_evaluated += 1;
        summary.events_created += stored.created;
        summary.events_existing += stored.existing;
        summary.rules.push({ id: rule.id, name: rule.name, due: true, fired: fired.length, ...stored });
      } catch (err) {
        if (!err.status) throw err; // only a rule that is itself invalid is skipped; a database failure stops the run
        summary.rules_failed += 1;
        summary.rules.push({ id: rule.id, name: rule.name, due: true, fired: 0, created: 0, existing: 0, suppressed: 0, error: err.message });
      }
    }
    // After the rules: the day's summaries, then alerts nobody acknowledged in time.
    const digests = await queueDigests(db, runDate);
    const escalation = await escalateAlerts(db, runDate, user);
    summary.mail_queued += digests.queued + escalation.queued;
    summary.mail_withheld += digests.withheld;
    summary.escalated = escalation.escalated;
    await db.query("update job_run set status = 'done', finished_at = now(), summary = $2, updated_at = now() where id = $1", [job.id, JSON.stringify(summary)]);
    return { job_run_id: job.id, ...summary };
  } catch (err) {
    await db.query("update job_run set status = 'failed', finished_at = now(), error = $2, updated_at = now() where id = $1", [job.id, String(err.message || err)]).catch(() => {});
    throw err;
  }
}
