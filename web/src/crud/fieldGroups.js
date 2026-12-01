import { humanize } from '../lib/format.js';

// How a generic form is split into titled sections.
//
// When the server names a `section` on its fields, that is the grouping: sections appear
// in the order their first field does, and fields without one lead in "Details".
// Otherwise the fields are sorted into the groups below by what they are, so that a long
// master reads as two to four sections instead of one tall card:
//
//   identity   what the record is: code, name, kind, the records it belongs to
//   contact    people, e-mail, phone and the address
//   dates      every date
//   figures    amounts, rates and limits
//   settings   on/off switches
//   notes      long text and structured (JSON) values, always last

const CONTACT = /(^|_)(contact|email|e_mail|phone|mobile|fax|website|url|address|city|state|district|country|postal|pincode|pin_code|zip)(_|$)/;
const LONG = new Set(['textarea', 'json']);

const GROUPS = {
  identity: { title: 'Identity', description: (lower) => `What identifies this ${lower} and how it is classified.` },
  contact: { title: 'Contact', description: () => 'Who to reach and where.' },
  dates: { title: 'Dates', description: () => 'When it starts, ends and falls due.' },
  figures: { title: 'Amounts and rates', description: () => 'Figures used in calculations and checks.' },
  settings: { title: 'Settings', description: () => 'Switches that change how it behaves.' },
  notes: { title: 'Notes and extra data', description: () => 'Free text and structured values kept with the record.' },
};
const ORDER = ['identity', 'contact', 'dates', 'figures', 'settings', 'notes'];

/** Which automatic group a field belongs to. */
export function groupOf(field) {
  const name = String(field.name || '').toLowerCase();
  if (CONTACT.test(name)) return 'contact';
  if (LONG.has(field.type)) return 'notes';
  if (field.type === 'boolean') return 'settings';
  if (field.type === 'date') return 'dates';
  if (field.type === 'decimal' || (field.type === 'integer' && !/(^|_)(seq|sort_order|rank|order)$/.test(name))) return 'figures';
  return 'identity';
}

/**
 * Splits `fields` into sections: `[{ key, title, description, fields }]`.
 *
 * `label` is the resource's singular label ("Strategy"); `description` its own one-line
 * description, used for the first section when there is one.
 */
export function groupFields(fields, { label = 'record', description } = {}) {
  const lower = String(label).toLowerCase();
  const list = (fields || []).filter(Boolean);
  if (!list.length) return [];

  // The server's own sections win.
  if (list.some((field) => field.section)) {
    const sections = [];
    const byKey = new Map();
    const add = (key, title, field) => {
      if (!byKey.has(key)) {
        const section = { key, title, description: undefined, fields: [] };
        byKey.set(key, section);
        // Fields without a section lead the form.
        if (key === '') sections.unshift(section);
        else sections.push(section);
      }
      byKey.get(key).fields.push(field);
    };
    for (const field of list) {
      const key = field.section ? String(field.section) : '';
      add(key, key ? (/[A-Z ]/.test(key) ? key : humanize(key)) : 'Details', field);
    }
    if (sections[0] && description) sections[0].description = description;
    return sections;
  }

  const buckets = Object.fromEntries(ORDER.map((key) => [key, []]));
  for (const field of list) buckets[groupOf(field)].push(field);

  // A short form is one section (plus its long text): splitting six fields helps nobody.
  const short = list.filter((field) => !LONG.has(field.type) || groupOf(field) === 'contact');
  if (short.length <= 5) {
    const out = [{ key: 'identity', title: 'Details', description: description || GROUPS.identity.description(lower), fields: short }];
    if (buckets.notes.length) out.push({ key: 'notes', ...describe('notes', lower), fields: buckets.notes });
    return out.filter((section) => section.fields.length);
  }

  // A group of one is not a group: a lone date, figure or switch stays with the identity.
  for (const key of ['contact', 'dates', 'figures', 'settings']) {
    if (buckets[key].length === 1) {
      buckets.identity.push(buckets[key][0]);
      buckets[key] = [];
    }
  }
  // Keep the fields that stayed in the first section in the order the server gave them,
  // with switches after everything else.
  const position = new Map(list.map((field, index) => [field, index]));
  buckets.identity.sort((a, b) => Number(a.type === 'boolean') - Number(b.type === 'boolean') || position.get(a) - position.get(b));

  // At most four sections: fold the smaller of dates and figures into one "Terms" section,
  // then settings into the identity.
  const filled = () => ORDER.filter((key) => buckets[key].length);
  let terms = null;
  if (filled().length > 4 && buckets.dates.length && buckets.figures.length) {
    terms = [...buckets.dates, ...buckets.figures].sort((a, b) => position.get(a) - position.get(b));
    buckets.dates = [];
    buckets.figures = [];
  }
  if (filled().length + (terms ? 1 : 0) > 4 && buckets.settings.length) {
    buckets.identity.push(...buckets.settings);
    buckets.settings = [];
  }

  const out = [];
  for (const key of ORDER) {
    if (key === 'figures' && terms) out.push({ key: 'terms', title: 'Dates and amounts', description: 'When it applies and the figures that go with it.', fields: terms });
    if (!buckets[key].length) continue;
    const section = { key, ...describe(key, lower), fields: buckets[key] };
    if (key === 'identity' && description) section.description = description;
    if (key === 'contact' && buckets.contact.some((field) => /address|city|state|postal|pin/.test(field.name))) section.title = 'Contact and address';
    out.push(section);
  }
  // Without an identity section the first one carries the resource's description.
  return out;
}

function describe(key, lower) {
  return { title: GROUPS[key].title, description: GROUPS[key].description(lower) };
}
