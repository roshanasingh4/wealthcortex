// Layout profiles: a firm's own description of a file that follows no public standard (a custodian's holding
// statement, a bank's balance file, a broker's contract note export). Defined once, reused for every file.
//
// A profile names an import template and says how the file feeds it: lines to skip before the heading row,
// the delimiter or sheet, which heading goes to which field, values that are the same for every row, and
// codes to translate. Applying it produces the same kind of import file the native feeds produce.
import { badRequest } from '../../http.js';
import { readCsv, readFile } from '../imports/files.js';
import { getTemplate } from '../imports/templates/registry.js';
import { FeedFormatError, norm, readText } from './text.js';

const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
const DELIMITERS = [',', ';', '\t', '|'];
const DATE_ORDERS = ['DMY', 'MDY', 'YMD'];

function plainObject(value, name, { nested = false, maxKeys = 300 } = {}) {
  let v = value;
  if (typeof v === 'string') {
    try {
      v = v.trim() === '' ? {} : JSON.parse(v);
    } catch {
      throw badRequest(`${name} is not valid JSON`, [{ path: name, message: 'Not valid JSON' }]);
    }
  }
  if (v === null || v === undefined) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw badRequest(`${name} must be an object`, [{ path: name, message: 'Must be an object such as { "Heading": "field" }' }]);
  const entries = Object.entries(v);
  if (entries.length > maxKeys) throw badRequest(`${name} has too many entries`, [{ path: name, message: `At most ${maxKeys}` }]);
  const out = {};
  for (const [k, val] of entries) {
    if (UNSAFE.has(k) || k.length > 200) throw badRequest(`${name} has a key that is not allowed`, [{ path: name, message: 'Key not allowed' }]);
    if (nested) out[k] = plainObject(val, `${name}.${k}`);
    else if (val !== null && typeof val === 'object') throw badRequest(`${name} values must be text`, [{ path: name, message: 'Values must be text' }]);
    else out[k] = val === null ? '' : String(val).slice(0, 500);
  }
  return out;
}

/**
 * Check a profile before it is saved (the CRUD resource's beforeSave). Normalises the JSON fields in place.
 */
export function validateProfile(data, { existing } = {}) {
  const templateCode = data.template_code ?? existing?.template_code;
  const template = getTemplate(templateCode);
  if (!template) throw badRequest(`There is no import template called "${templateCode}"`, [{ path: 'template_code', message: 'Unknown template' }]);
  const keys = new Set(template.columns.map((c) => c.key));
  const unknown = (path, key) => badRequest(`The template "${template.name}" has no field called "${key}"`, [{ path, message: `Unknown field ${key}. Fields: ${[...keys].join(', ')}` }]);

  if (data.mapping !== undefined) {
    const mapping = plainObject(data.mapping, 'mapping');
    for (const key of Object.values(mapping)) if (key !== '' && !keys.has(key)) throw unknown('mapping', key);
    data.mapping = JSON.stringify(mapping);
  }
  if (data.constants !== undefined) {
    const constants = plainObject(data.constants, 'constants');
    for (const key of Object.keys(constants)) if (!keys.has(key)) throw unknown('constants', key);
    data.constants = JSON.stringify(constants);
  }
  if (data.translations !== undefined) {
    const translations = plainObject(data.translations, 'translations', { nested: true, maxKeys: 50 });
    for (const key of Object.keys(translations)) if (!keys.has(key)) throw unknown('translations', key);
    data.translations = JSON.stringify(translations);
  }
  if (data.settings !== undefined) {
    const s = plainObject(data.settings, 'settings');
    const out = {};
    if (s.skip_lines !== undefined && s.skip_lines !== '') {
      const n = Number(s.skip_lines);
      if (!Number.isInteger(n) || n < 0 || n > 200) throw badRequest('settings.skip_lines must be a whole number from 0 to 200', [{ path: 'settings', message: 'skip_lines: 0 to 200' }]);
      out.skip_lines = n;
    }
    if (s.delimiter) {
      const d = s.delimiter === 'tab' || s.delimiter === '\\t' ? '\t' : s.delimiter;
      if (!DELIMITERS.includes(d)) throw badRequest('settings.delimiter must be a comma, a semicolon, tab or |', [{ path: 'settings', message: 'delimiter: , ; tab or |' }]);
      out.delimiter = d;
    }
    if (s.sheet) out.sheet = String(s.sheet).slice(0, 100);
    if (s.date_order) {
      const o = String(s.date_order).toUpperCase();
      if (!DATE_ORDERS.includes(o)) throw badRequest('settings.date_order must be DMY, MDY or YMD', [{ path: 'settings', message: 'date_order: DMY, MDY or YMD' }]);
      out.date_order = o;
    }
    data.settings = JSON.stringify(out);
  }
  const mapping = data.mapping !== undefined ? JSON.parse(data.mapping) : existing?.mapping || {};
  const constants = data.constants !== undefined ? JSON.parse(data.constants) : existing?.constants || {};
  const covered = new Set([...Object.values(mapping), ...Object.keys(constants)]);
  const missing = template.columns.filter((c) => c.required && !covered.has(c.key));
  if (missing.length) {
    throw badRequest(
      `The profile does not say where ${missing.map((c) => `"${c.label}"`).join(', ')} come${missing.length === 1 ? 's' : ''} from. Map a heading to ${missing.length === 1 ? 'it' : 'each'}, or give a fixed value.`,
      missing.map((c) => ({ path: 'mapping', message: `${c.key} (${c.label}) is required by the template` })),
    );
  }
}

const isWorkbook = (buffer, fileName) => buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && /\.xlsx$/i.test(fileName || '');

/** Month-first dates turned day-first, so that the import reads them as they were meant. */
function reorderDate(value, order) {
  if (order !== 'MDY') return value;
  const m = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})$/.exec(String(value).trim());
  return m ? `${m[3]}/${m[1]}/${m[4]}` : value;
}

/**
 * Read a file with a profile.
 * -> { template, headings, lines, total, file_headings, notes }: `lines` are the cells of the import file under the
 * template's own headings, plus the line each came from.
 */
export async function applyProfile(profile, buffer, fileName = '') {
  const template = getTemplate(profile.template_code);
  if (!template) throw new FeedFormatError(`The profile "${profile.name}" loads into an import template (${profile.template_code}) that no longer exists.`, [{ path: 'profile', message: 'Unknown template' }]);
  const settings = profile.settings || {};
  const skip = Number(settings.skip_lines) || 0;
  let read;
  let offset = 0;
  if (isWorkbook(buffer, fileName)) {
    read = await readFile(buffer, fileName, { sheet: settings.sheet });
  } else {
    const { text } = readText(buffer, fileName);
    const kept = text.split(/\r\n|\n|\r/).slice(skip).join('\n');
    offset = skip;
    read = readCsv(kept, { delimiter: settings.delimiter });
  }
  const { headers, rows } = read;
  const at = new Map(headers.map((h) => [norm(h), h]));
  const sourceOf = new Map(); // template key -> heading of the file
  const absent = [];
  for (const [heading, key] of Object.entries(profile.mapping || {})) {
    if (!key) continue;
    const found = at.get(norm(heading));
    if (found === undefined) absent.push({ heading, key });
    else if (!sourceOf.has(key)) sourceOf.set(key, found);
  }
  const constants = profile.constants || {};
  const order = new Map(template.columns.map((c, i) => [c.key, i]));
  absent.sort((a, b) => order.get(a.key) - order.get(b.key));
  const required = absent.filter((a) => template.columns.find((c) => c.key === a.key)?.required && constants[a.key] === undefined);
  if (required.length) {
    throw new FeedFormatError(
      `This file does not have ${required.length === 1 ? 'the heading' : 'the headings'} ${required.map((a) => `"${a.heading}"`).join(', ')} that the profile "${profile.name}" expects${skip ? ` on line ${skip + 1}` : ''}. `
      + `The headings found are: ${headers.slice(0, 12).join(', ') || 'none'}. Check that this is a file from ${profile.source_name || 'the same source'}, or change the profile.`,
      required.map((a) => ({ path: 'file', message: `No heading "${a.heading}"` })),
    );
  }
  const translations = Object.fromEntries(Object.entries(profile.translations || {}).map(([key, map]) => [key, new Map(Object.entries(map || {}).map(([from, to]) => [String(from).trim().toUpperCase(), to]))]));
  const columns = template.columns.filter((c) => sourceOf.has(c.key) || constants[c.key] !== undefined);
  const lines = rows.map((row) => [
    ...columns.map((c) => {
      let value = sourceOf.has(c.key) ? row.raw[sourceOf.get(c.key)] ?? '' : '';
      if (value === '' && constants[c.key] !== undefined) value = constants[c.key];
      const t = translations[c.key]?.get(String(value).trim().toUpperCase());
      if (t !== undefined) value = t;
      if (c.type === 'date') value = reorderDate(value, settings.date_order);
      return value;
    }),
    row.row_no + offset,
  ]);
  const notes = [];
  if (absent.length > required.length) notes.push(`The file has no heading ${absent.filter((a) => !required.includes(a)).map((a) => `"${a.heading}"`).join(', ')}; ${absent.length - required.length === 1 ? 'that optional field is' : 'those optional fields are'} left empty.`);
  return { template, headings: [...columns.map((c) => c.label), 'Line'], lines, total: rows.length, file_headings: headers, notes };
}
