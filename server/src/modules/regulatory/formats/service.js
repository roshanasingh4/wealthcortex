// Output in the regulator's layouts: the catalogue, validation, generation and the filing register.

import { createHash } from 'node:crypto';
import { insert, many, one, update, withTx } from '../../../db.js';
import { badRequest, conflict, forbidden, notFound, rule } from '../../../http.js';
import { assertUnrestricted } from '../../../lib/access.js';
import { audit } from '../../../lib/audit.js';
import { addDays, addMonths, daysBetween, isDate } from '../../../lib/dates.js';
import { getParam, mayDecideOn } from '../../../lib/params.js';
import { financialYear, lastOfMonth, monthLabel } from './calc.js';
import { aifQuarterly } from './data/aif.js';
import { findings } from './data/common.js';
import { complaints } from './data/complaints.js';
import { iaPeriodic } from './data/ia.js';
import { pmsClientQuarterly, pmsDisclosure, pmsMonthly } from './data/pms.js';
import { displayDate, fillTemplate, toCsv, toXlsx } from './engine.js';
import { NOT_COVERED, REVIEW_LINE, VERIFICATION_LEVELS, codes, templateFor } from './templates/index.js';

const BUILDERS = { pmsMonthly, pmsDisclosure, pmsClientQuarterly, complaints, aifQuarterly, iaPeriodic };
const FIRM_WIDE = 'Regulatory formats cover every client, and your access is limited to some of them';
const field = (path, message) => [{ path, message }];
const inTx = (db, fn) => (typeof db.release === 'function' ? fn(db) : withTx(fn));
const hasAny = (user, roles) => !!user?.roles?.some((r) => r === 'admin' || roles.includes(r));
const TEXT_MAX = 5000;
const text = (value, name, max = TEXT_MAX) => {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw badRequest(`${name} must be text`, field(name, 'Must be text'));
  if (value.length > max) throw badRequest(`${name} can be at most ${max} characters`, field(name, 'Too long'));
  return value.trim() || null;
};

const describe = (t) => ({
  code: t.code, name: t.name, regulator: t.regulator, audience: t.audience, version: t.version, effective_from: t.effective_from, source: t.source,
  verification: t.verification, verification_label: VERIFICATION_LEVELS[t.verification], verification_note: t.verification_note, known_gaps: t.known_gaps,
  frequency: t.frequency, period: t.period, subject: t.subject, unit: t.unit,
});

/** The formats that can be produced, with the version in force on a date, its source and how far it was verified. */
export function catalogue(asOf = null) {
  return { formats: codes().map((code) => describe(templateFor(code, asOf))), not_covered: NOT_COVERED, review_line: REVIEW_LINE, verification_levels: VERIFICATION_LEVELS };
}

function checkPeriod(template, from, to, f) {
  const monthStart = `${to.slice(0, 8)}01`;
  const wholeMonths = to === lastOfMonth(to) && from.slice(8) === '01';
  const span = (months) => wholeMonths && from === addMonths(monthStart, -(months - 1));
  if (template.period === 'month' && !span(1)) f.error('period_not_month', 'This format covers one calendar month. Choose the first and the last day of a month.');
  if (template.period === 'quarter' && !(span(3) && ['03', '06', '09', '12'].includes(to.slice(5, 7)))) f.warning('period_not_quarter', 'This format is for a calendar quarter; the dates chosen are not one.');
  if (template.period === 'half_year' && !(span(6) && ['03', '09'].includes(to.slice(5, 7)))) f.warning('period_not_half_year', 'This format is for a half year ending 30 September or 31 March; the dates chosen are not one.');
}

/**
 * Run a format for a period without storing anything: the filled layout, the validation findings and the cross-checks.
 * @param input { period_from, period_to, subject_id? } (`subject_id` is the account for a per-client format)
 * @returns { format, period_from, period_to, subject_label, document, validation: [{ level, code, message, ref }],
 *            cross_checks: [{ check, expected, reported, difference, ok, rounding? }], errors, warnings, can_generate, figures }
 */
export async function prepareFormat(db, code, input, user) {
  await assertUnrestricted(db, user, FIRM_WIDE);
  const { period_from: from, period_to: to } = input ?? {};
  if (!isDate(to)) throw badRequest('period_to must be a date (YYYY-MM-DD)', field('period_to', 'Not a date'));
  if (!isDate(from)) throw badRequest('period_from must be a date (YYYY-MM-DD)', field('period_from', 'Not a date'));
  if (from > to) throw badRequest('The period must not end before it starts', field('period_to', 'Before the start'));
  if (daysBetween(from, to) > 370) throw badRequest('Choose a period of at most one year', field('period_from', 'Too long'));
  const template = typeof code === 'string' ? templateFor(code, to) : null;
  if (!template) throw notFound('Format');
  let subjectId = null;
  if (template.subject === 'account') {
    subjectId = Number(input.subject_id);
    if (!(Number.isSafeInteger(subjectId) && subjectId > 0)) throw badRequest('Choose the account the report is for', field('subject_id', 'Required'));
  }
  const f = findings();
  if (template.effective_from > to) f.warning('before_effective', `This layout took effect on ${displayDate(template.effective_from)}, after the period chosen. An earlier layout may have applied then; none is held here.`);
  checkPeriod(template, from, to, f);
  const built = await BUILDERS[template.builder](db, { from, to, user, f, template, subject_id: subjectId });
  const firm = await one(db, 'select name from firm order by id limit 1');
  const registration = built.vars?.registration_param ? await getParam(db, built.vars.registration_param, null) : null;
  if (built.vars?.registration_param && !registration) f.warning('registration_missing', `The registration number is not set, so it is not printed. Enter it under Administration, parameters (${built.vars.registration_param}).`);
  const entity = (built.vars?.entity_param ? await getParam(db, built.vars.entity_param, null) : null) ?? firm?.name ?? null;
  const checks = built.checks ?? [];
  for (const c of checks.filter((x) => !x.ok)) {
    if (c.rounding) f.warning('rounding_difference', `${c.check}: the cells add up to ${c.reported} against a total of ${c.expected}. Each cell is rounded on its own; nothing is adjusted.`);
    else f.error('cross_check_failed', `${c.check}: expected ${c.expected}, the report shows ${c.reported} (difference ${c.difference}). If transactions were back-dated, rebuild the daily valuations and try again.`);
  }
  const fy = financialYear(to);
  const vars = {
    ...built.vars, entity, registration_no: registration, period_from_iso: from, period_to_iso: to, period_from: displayDate(from), period_to: displayDate(to),
    month: monthLabel(to).replace(',', ''), fy: fy.label,
  };
  const document = fillTemplate(template, built.data ?? {}, vars);
  const errors = f.list.filter((x) => x.level === 'error').length;
  const order = { error: 0, warning: 1, info: 2 };
  return {
    format: describe(template), period_from: from, period_to: to, subject_id: subjectId, subject_label: built.subject_label ?? null, document,
    validation: [...f.list].sort((a, b) => order[a.level] - order[b.level]), cross_checks: checks, errors, warnings: f.list.filter((x) => x.level === 'warning').length,
    can_generate: errors === 0, figures: built.figures ?? {}, review_line: REVIEW_LINE,
  };
}

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const SELECT = `
  select r.id, r.format_code, r.template_version, r.period_from, r.period_to, r.subject_kind, r.subject_id, r.subject_label, r.status, r.file_name, r.sha256_xlsx, r.sha256_csv,
    r.generated_by, g.name as generated_by_name, r.generated_at, r.reviewed_by, v.name as reviewed_by_name, r.reviewed_at, r.filed_on, r.filed_by, fb.name as filed_by_name, r.filing_reference, r.notes,
    jsonb_array_length(r.validation) as findings`;
const FROM = ' from regulatory_format_filing r left join app_user g on g.id = r.generated_by left join app_user v on v.id = r.reviewed_by left join app_user fb on fb.id = r.filed_by';
const named = (row) => ({ ...row, format_name: templateFor(row.format_code)?.name ?? row.format_code });

/**
 * Generate the files of a format for a period and enter them in the filing register. Refused (422) while
 * validation has errors: the response details list them.
 */
export async function generateFormat(db, code, input, user) {
  const notes = text(input?.notes, 'notes');
  return inTx(db, async (tx) => {
    const prepared = await prepareFormat(tx, code, input, user);
    if (!prepared.can_generate) {
      throw rule('This format cannot be generated until the problems found by validation are fixed.', prepared.validation.filter((x) => x.level === 'error').map((x) => ({ path: x.code, message: x.message })));
    }
    const meta = { generated_by: user?.name ?? user?.login ?? null, generated_at: new Date().toISOString() };
    const xlsx = await toXlsx(prepared.document, meta);
    const csv = toCsv(prepared.document, meta);
    const fileName = `${prepared.format.code}_${prepared.period_to}${prepared.subject_id ? `_account-${prepared.subject_id}` : ''}_v${prepared.format.version}`;
    const row = await insert(tx, 'regulatory_format_filing', {
      format_code: prepared.format.code, template_version: prepared.format.version, period_from: prepared.period_from, period_to: prepared.period_to,
      subject_kind: prepared.subject_id ? 'account' : 'firm', subject_id: prepared.subject_id, subject_label: prepared.subject_label, status: 'generated',
      document: JSON.stringify(prepared.document), validation: JSON.stringify(prepared.validation), cross_checks: JSON.stringify(prepared.cross_checks),
      file_name: fileName, file_xlsx: xlsx, file_csv: csv, sha256_xlsx: sha256(xlsx), sha256_csv: sha256(csv),
      generated_by: user?.id ?? null, generated_at: meta.generated_at, notes, created_by: user?.id ?? null, updated_by: user?.id ?? null,
    });
    await audit(tx, user, 'regulatory_format_filing', row.id, 'generate', null, { format_code: row.format_code, template_version: row.template_version, period_from: row.period_from, period_to: row.period_to, sha256_xlsx: row.sha256_xlsx, sha256_csv: row.sha256_csv });
    return getFormatFiling(tx, row.id);
  });
}

export async function listFormatFilings(db, { format_code: code = null, status = null } = {}) {
  const clean = (v) => (typeof v === 'string' && v ? v.slice(0, 100) : null);
  return (await many(db, `${SELECT} ${FROM} where ($1::text is null or r.format_code = $1) and ($2::text is null or r.status = $2) order by r.generated_at desc, r.id desc limit 500`, [clean(code), clean(status)])).map(named);
}

/** One register entry with the layout as generated, its validation findings and cross-checks (no file bytes). */
export async function getFormatFiling(db, id) {
  const row = await one(db, `${SELECT}, r.document, r.validation, r.cross_checks ${FROM} where r.id = $1`, [Number(id) || 0]);
  if (!row) throw notFound('Filing');
  return { ...named(row), review_line: REVIEW_LINE };
}

/** The stored file exactly as generated: { buffer, file_name, content_type, sha256 }. */
export async function downloadFormatFiling(db, id, format) {
  if (!['xlsx', 'csv'].includes(format)) throw badRequest('format must be xlsx or csv', field('format', 'Unknown format'));
  const row = await one(db, `select file_name, file_${format} as buffer, sha256_${format} as sha256 from regulatory_format_filing where id = $1`, [Number(id) || 0]);
  if (!row) throw notFound('Filing');
  return { buffer: row.buffer, sha256: row.sha256, file_name: `${row.file_name}.${format}`, content_type: format === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
}

const locked = async (tx, id) => {
  const row = await one(tx, 'select id, status, generated_by, period_to from regulatory_format_filing where id = $1 for update', [Number(id) || 0]);
  if (!row) throw notFound('Filing');
  return row;
};
const immutable = () => conflict('This entry has been filed. It is a record of what was filed and can no longer change.');

/** Review by a second person: compliance (or admin), and never the user who generated the files. */
export async function reviewFormatFiling(db, id, user) {
  return inTx(db, async (tx) => {
    await assertUnrestricted(tx, user, FIRM_WIDE);
    const r = await locked(tx, id);
    if (r.status === 'filed') throw immutable();
    if (r.status !== 'generated') throw rule('This entry is already reviewed');
    if (!hasAny(user, ['compliance'])) throw forbidden('Only compliance can review a filing');
    if (!(await mayDecideOn(tx, user, [r.generated_by]))) throw forbidden('You generated these files, so someone else has to review them');
    await update(tx, 'regulatory_format_filing', r.id, { status: 'reviewed', reviewed_by: user.id, reviewed_at: new Date(), updated_by: user.id });
    await audit(tx, user, 'regulatory_format_filing', r.id, 'review', { status: r.status }, { status: 'reviewed' });
    return getFormatFiling(tx, r.id);
  });
}

/** Record that the reviewed files were filed with the regulator (or published, for website formats). */
export async function fileFormatFiling(db, id, { filed_on: filedOn, filing_reference: reference } = {}, user) {
  if (!isDate(filedOn)) throw badRequest('Give the date it was filed (YYYY-MM-DD)', field('filed_on', 'Not a date'));
  const ref = text(reference, 'filing_reference', 200);
  return inTx(db, async (tx) => {
    await assertUnrestricted(tx, user, FIRM_WIDE);
    const r = await locked(tx, id);
    if (r.status === 'filed') throw immutable();
    if (r.status !== 'reviewed') throw rule('The files have to be reviewed by a second person before they are marked as filed');
    if (!hasAny(user, ['compliance'])) throw forbidden('Only compliance can mark a filing as filed');
    if (filedOn < r.period_to) throw badRequest('The filing date cannot be before the end of the period', field('filed_on', 'Before the period end'));
    if (filedOn > addDays(new Date().toISOString().slice(0, 10), 1)) throw badRequest('The filing date cannot be in the future', field('filed_on', 'In the future'));
    await update(tx, 'regulatory_format_filing', r.id, { status: 'filed', filed_on: filedOn, filed_by: user.id, filing_reference: ref, updated_by: user.id });
    await audit(tx, user, 'regulatory_format_filing', r.id, 'file', { status: r.status }, { status: 'filed', filed_on: filedOn, filing_reference: ref });
    return getFormatFiling(tx, r.id);
  });
}

/** Remove an entry that was generated and never reviewed (for example after fixing data and generating again). */
export async function deleteFormatFiling(db, id, user) {
  return inTx(db, async (tx) => {
    await assertUnrestricted(tx, user, FIRM_WIDE);
    const r = await locked(tx, id);
    if (r.status !== 'generated') throw r.status === 'filed' ? immutable() : rule('Only an entry that has not been reviewed can be deleted');
    await tx.query('delete from regulatory_format_filing where id = $1', [r.id]);
    await audit(tx, user, 'regulatory_format_filing', r.id, 'delete', { status: r.status }, null);
  });
}
