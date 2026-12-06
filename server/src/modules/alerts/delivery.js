// E-mail for alerts: who may be written to, what is queued, escalation, and handing the queue to a transport.
//
// Nothing here opens a network connection. Messages are rows in `alert_outbox`; a transport is an object
// `{ name, async send({ to, subject, text }) }` registered with setMailTransport by the deployment. Without one
// the queue simply fills and `deliverOutbox` reports that e-mail is not set up.
//
// Two rules keep client data inside the firm and inside each person's coverage:
// - a message is only ever addressed to an active user of this system (the address on a rule must be a user's);
// - it holds only alerts that user may see (lib/access.js through visibility.js), checked when the message is
//   queued and again just before it is sent.
import { many, one } from '../../db.js';
import { audit } from '../../lib/audit.js';
import { canSeeEvent } from './visibility.js';

export const MAX_ATTEMPTS = 5;
const MAX_DIGEST_LINES = 200;

let transport = null;
/** Register the transport that sends queued mail, or null to switch sending off. Returns the previous one. */
export function setMailTransport(next) {
  const before = transport;
  if (next !== null && typeof next?.send !== 'function') throw new Error('A mail transport needs a send({ to, subject, text }) function');
  transport = next;
  return before;
}
export const getMailTransport = () => transport;

/** A transport that keeps what it is given in `sent` and sends nothing. For tests and dry runs. */
export function recordingTransport({ failFor = () => false } = {}) {
  const sent = [];
  return {
    name: 'recording',
    sent,
    async send(message) {
      if (failFor(message)) throw new Error('The mail server refused the message');
      sent.push(message);
    },
  };
}

/** One line of header text: no line breaks or control characters (they could add headers), at most `max` characters. */
export const headerText = (value, max = 200) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);

/** A plain mailbox address: one name, one domain, nothing a mail server would read as a list, a route or a comment. */
export function isMailAddress(value) {
  return typeof value === 'string' && value.length <= 254 && /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(value);
}

/** The active user an address belongs to ({ id, name, email, roles }), or null. Alerts are mailed to users only. */
export async function recipientFor(db, email) {
  if (!isMailAddress(email)) return null;
  return one(db, 'select id, name, email, roles from app_user where active and lower(email) = lower($1) order by id limit 1', [email]);
}

async function queue(db, kind, user, subject, body, events, date) {
  return one(
    db,
    `insert into alert_outbox (kind, to_user_id, to_email, subject, body, event_ids, business_date) values ($1, $2, $3, $4, $5, $6::bigint[], $7) returning id`,
    [kind, user.id, user.email, headerText(subject), body, events.map((e) => e.id), date],
  );
}

const FOOTER = '\n\nOpen the Alerts page to acknowledge, snooze or close.';

/**
 * Queue one message per new event of a rule that is delivered at once.
 * `events`: [{ id, account_id, message }] just created. Returns { queued, withheld }: withheld counts events the
 * rule's recipient is not a user for, or may not see.
 */
export async function queueImmediate(db, rule, events, date) {
  if (rule.delivery !== 'immediate' || !events.length) return { queued: 0, withheld: 0 };
  const user = await recipientFor(db, rule.notify_email);
  if (!user) return { queued: 0, withheld: events.length };
  let queued = 0;
  const cache = new Map();
  for (const e of events) {
    if (!(await canSeeEvent(db, user, e, rule, cache))) continue;
    await queue(db, 'immediate', user, `WealthCortex alert: ${rule.name}`, `${e.message}\n\nRule: ${rule.name}\nDate: ${date}${FOOTER}`, [e], date);
    queued += 1;
  }
  return { queued, withheld: events.length - queued };
}

const digestBody = (date, events) => {
  const lines = [`${events.length} new ${events.length === 1 ? 'alert' : 'alerts'} on ${date}.`];
  let rule = null;
  for (const e of events.slice(0, MAX_DIGEST_LINES)) {
    if (e.rule_name !== rule) lines.push('', `${e.rule_name}`);
    rule = e.rule_name;
    lines.push(`- ${e.message}`);
  }
  if (events.length > MAX_DIGEST_LINES) lines.push('', `And ${events.length - MAX_DIGEST_LINES} more.`);
  return lines.join('\n') + FOOTER;
};

/**
 * Queue the summary for a business date: for every person named on a rule delivered as a summary, one message
 * with that day's open alerts of those rules that they may see and have not been sent before.
 * Returns { queued, withheld }.
 */
export async function queueDigests(db, date) {
  const events = await many(
    db,
    `select e.id, e.account_id, e.message, r.id as rule_id, r.name as rule_name, r.kind, r.scope_kind, r.scope_id, lower(r.notify_email) as address
     from alert_event e join alert_rule r on r.id = e.alert_rule_id
     where r.delivery = 'digest' and r.notify_email is not null and e.triggered_on = $1 and e.status = 'open'
     order by lower(r.notify_email), r.name, r.id, e.id`,
    [date],
  );
  let queued = 0;
  let withheld = 0;
  const byAddress = new Map();
  for (const e of events) {
    if (!byAddress.has(e.address)) byAddress.set(e.address, []);
    byAddress.get(e.address).push(e);
  }
  for (const [address, list] of byAddress) {
    const user = await recipientFor(db, address);
    if (!user) { withheld += list.length; continue; }
    const already = new Set((await many(db, 'select unnest(event_ids) as id from alert_outbox where to_user_id = $1 and event_ids && $2::bigint[]', [user.id, list.map((e) => e.id)])).map((r) => Number(r.id)));
    const cache = new Map();
    const mine = [];
    for (const e of list) {
      if (already.has(Number(e.id))) continue;
      if (await canSeeEvent(db, user, e, e, cache)) mine.push(e); else withheld += 1;
    }
    if (!mine.length) continue;
    await queue(db, 'digest', user, `WealthCortex alerts: ${mine.length} new on ${date}`, digestBody(date, mine), mine, date);
    queued += 1;
  }
  return { queued, withheld };
}

/**
 * Escalate alerts nobody acknowledged in time: an open event, not snoozed on `date`, raised at least the rule's
 * `escalate_after_days` days before it, is marked escalated to the rule's `escalate_to_role` (once), audited, and
 * mailed to every active user with that role and an address who may see it (one message per person).
 * Returns { escalated, queued }.
 */
export async function escalateAlerts(db, date, actor = null) {
  const due = await many(
    db,
    `select e.id, e.account_id, e.message, e.triggered_on, r.id as rule_id, r.name as rule_name, r.kind, r.scope_kind, r.scope_id, r.escalate_to_role, r.escalate_after_days
     from alert_event e join alert_rule r on r.id = e.alert_rule_id
     where e.status = 'open' and e.escalated_at is null and r.escalate_after_days is not null and r.escalate_to_role is not null
       and e.triggered_on + r.escalate_after_days <= $1::date and (e.snoozed_until is null or e.snoozed_until <= $1::date)
     order by e.id for update of e`,
    [date],
  );
  const perUser = new Map();
  const users = new Map();
  for (const e of due) {
    await db.query('update alert_event set escalated_at = now(), escalated_on = $2, escalated_to_role = $3, updated_at = now() where id = $1', [e.id, date, e.escalate_to_role]);
    await audit(db, actor, 'alert_event', e.id, 'escalate', null, { role: e.escalate_to_role, after_days: e.escalate_after_days, on: date });
    if (!users.has(e.escalate_to_role)) {
      users.set(e.escalate_to_role, await many(db, 'select id, name, email, roles from app_user where active and email is not null and $1 = any(roles) order by id', [e.escalate_to_role]));
    }
    for (const u of users.get(e.escalate_to_role)) {
      if (!isMailAddress(u.email) || !(await canSeeEvent(db, u, e, e))) continue;
      if (!perUser.has(u.id)) perUser.set(u.id, { user: u, events: [] });
      perUser.get(u.id).events.push(e);
    }
  }
  for (const { user, events } of perUser.values()) {
    const lines = events.slice(0, MAX_DIGEST_LINES).map((e) => `- ${e.message} (${e.rule_name}, raised ${e.triggered_on})`);
    await queue(db, 'escalation', user, `WealthCortex: ${events.length} ${events.length === 1 ? 'alert needs' : 'alerts need'} attention`,
      `Nobody has acknowledged ${events.length === 1 ? 'this alert' : 'these alerts'} in time:\n\n${lines.join('\n')}${FOOTER}`, events, date);
  }
  return { escalated: due.length, queued: perUser.size };
}

/**
 * Hand queued messages to the transport. Before each one the recipient is checked again: still an active user
 * with the same address, and still allowed to see every alert in the message; otherwise it is cancelled, not sent.
 * A message that fails stays queued and is given up as `failed` after MAX_ATTEMPTS tries.
 * Returns { configured, sent, failed, cancelled, waiting }.
 */
export async function deliverOutbox(db, { transport: using = transport, limit = 200 } = {}) {
  const waiting = async () => (await one(db, "select count(*)::int as n from alert_outbox where status = 'queued'")).n;
  if (!using) return { configured: false, sent: 0, failed: 0, cancelled: 0, waiting: await waiting() };
  const rows = await many(db, "select * from alert_outbox where status = 'queued' order by id limit $1 for update skip locked", [Math.min(1000, Math.max(1, Number(limit) || 200))]);
  const out = { configured: true, sent: 0, failed: 0, cancelled: 0 };
  const cancel = async (row, why) => {
    await db.query("update alert_outbox set status = 'cancelled', last_error = $2, updated_at = now() where id = $1", [row.id, why]);
    out.cancelled += 1;
  };
  for (const row of rows) {
    const user = await one(db, 'select id, name, email, roles from app_user where id = $1 and active', [row.to_user_id]);
    if (!user || !isMailAddress(user.email) || user.email.toLowerCase() !== row.to_email.toLowerCase()) {
      await cancel(row, 'The recipient is no longer an active user with this address');
      continue;
    }
    const events = await many(
      db,
      `select e.id, e.account_id, r.kind, r.scope_kind, r.scope_id from alert_event e join alert_rule r on r.id = e.alert_rule_id where e.id = any($1::bigint[])`,
      [row.event_ids],
    );
    let visible = events.length === row.event_ids.length;
    for (const e of events) visible = visible && (await canSeeEvent(db, user, e, e));
    if (!visible) {
      await cancel(row, 'The recipient may no longer see every alert in this message');
      continue;
    }
    try {
      await using.send({ to: user.email, subject: headerText(row.subject), text: row.body });
      await db.query("update alert_outbox set status = 'sent', sent_at = now(), attempts = attempts + 1, last_error = null, updated_at = now() where id = $1", [row.id]);
      out.sent += 1;
    } catch (err) {
      const attempts = row.attempts + 1;
      await db.query('update alert_outbox set status = $2, attempts = $3, last_error = $4, updated_at = now() where id = $1',
        [row.id, attempts >= MAX_ATTEMPTS ? 'failed' : 'queued', attempts, headerText(err?.message || 'Sending failed', 500)]);
      out.failed += 1;
    }
  }
  return { ...out, waiting: await waiting() };
}
