// Turning an uploaded file into text and records: zip container, character set, delimited lines.
// Pure: no database access.
import zlib from 'node:zlib';
import { parse } from 'csv-parse/sync';

/** The file is not one of the layouts the chosen feed understands. `details` is [{ path, message }]. */
export class FeedFormatError extends Error {
  constructor(message, details = []) {
    super(message);
    this.details = details;
  }
}

export const LIMITS = Object.freeze({
  fileBytes: 25 * 1024 * 1024, // what may be uploaded
  inflatedBytes: 64 * 1024 * 1024, // what a zip may expand to
  zipEntries: 10,
  rows: 200000,
  lineLength: 20000,
});

const isZip = (buffer) => buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && (buffer[2] === 0x03 || buffer[2] === 0x05);

/**
 * The one data file inside a zip (exchanges publish bhavcopies as a zip holding a single CSV).
 * Reads the central directory itself: stored and deflated entries only, no encryption, no Zip64, and the
 * inflated size is bounded while inflating, whatever the headers claim.
 */
export function unzipSingle(buffer) {
  const fail = (message) => new FeedFormatError(`This zip file could not be read: ${message}. Unzip it and upload the file inside.`, [{ path: 'file', message }]);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw fail('it has no directory');
  const count = buffer.readUInt16LE(eocd + 10);
  const dirSize = buffer.readUInt32LE(eocd + 12);
  let offset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || offset === 0xffffffff) throw fail('Zip64 archives are not supported');
  if (count > LIMITS.zipEntries) throw fail(`it holds ${count} files; one is expected`);
  if (offset + dirSize > buffer.length) throw fail('its directory is damaged');

  const files = [];
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) throw fail('its directory is damaged');
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/') || name.startsWith('__MACOSX/')) continue;
    files.push({ name, flags, method, compressed, local });
  }
  if (files.length !== 1) throw fail(files.length ? `it holds ${files.length} files; one is expected` : 'it is empty');
  const [entry] = files;
  if (entry.flags & 0x1) throw fail('it is password protected');
  if (entry.method !== 0 && entry.method !== 8) throw fail('it uses a compression method that is not supported');
  if (entry.local + 30 > buffer.length || buffer.readUInt32LE(entry.local) !== 0x04034b50) throw fail('it is damaged');
  const start = entry.local + 30 + buffer.readUInt16LE(entry.local + 26) + buffer.readUInt16LE(entry.local + 28);
  const data = buffer.subarray(start, start + entry.compressed);
  if (data.length !== entry.compressed) throw fail('it is cut short');
  if (entry.method === 0) {
    if (data.length > LIMITS.inflatedBytes) throw fail('the file inside is too large');
    return { name: entry.name.split('/').pop(), buffer: Buffer.from(data) };
  }
  try {
    return { name: entry.name.split('/').pop(), buffer: zlib.inflateRawSync(data, { maxOutputLength: LIMITS.inflatedBytes }) };
  } catch (err) {
    throw fail(err?.code === 'ERR_BUFFER_TOO_LARGE' ? 'the file inside is too large' : 'it is damaged');
  }
}

/** Text of an uploaded file: unzipped when it is a zip, UTF-8 (BOM removed) or, failing that, Latin-1. */
export function readText(buffer, fileName = '') {
  let name = fileName;
  let data = buffer;
  if (isZip(buffer)) {
    const inner = unzipSingle(buffer);
    data = inner.buffer;
    name = inner.name || fileName;
  }
  // A text file has no NUL bytes; a workbook, a PDF or a DBF table does.
  if (data.subarray(0, 4096).includes(0)) {
    throw new FeedFormatError('This file is not text. Feeds read the CSV or text file as it is published; save a spreadsheet as CSV first.', [{ path: 'file', message: 'Not a text file' }]);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    text = data.toString('latin1');
  }
  return { text: text.replace(/^﻿/, ''), name };
}

/** Lines of a text with their 1-based numbers; line ends of any kind. */
export function lines(text) {
  const out = text.split(/\r\n|\n|\r/);
  if (out.length - 1 > LIMITS.rows) throw new FeedFormatError(`The file has more than ${LIMITS.rows.toLocaleString('en-US')} lines.`, [{ path: 'file', message: 'Too large' }]);
  return out.map((content, i) => ({ line: i + 1, content }));
}

/**
 * Records of a delimited text as [{ line, cells }], `line` being where the record starts.
 * Quotes are honoured; cells are trimmed. Blank lines are left out.
 */
export function records(text, { delimiter = ',' } = {}) {
  let parsed;
  try {
    parsed = parse(text, { delimiter, info: true, relax_column_count: true, relax_quotes: true, skip_empty_lines: true, trim: true, bom: true, max_record_size: LIMITS.lineLength * 10 });
  } catch (err) {
    throw new FeedFormatError(`The file could not be read as delimited text${err?.lines ? ` (line ${err.lines})` : ''}.`, [{ path: 'file', message: String(err?.message || 'Not delimited text').slice(0, 200) }]);
  }
  if (parsed.length - 1 > LIMITS.rows) throw new FeedFormatError(`The file has more than ${LIMITS.rows.toLocaleString('en-US')} rows.`, [{ path: 'file', message: 'Too large' }]);
  let previousEnd = 0;
  return parsed.map(({ record, info }) => {
    // info.lines counts the lines read up to the end of this record; a record starts on the line after the previous one ended,
    // skipping any blank lines in between (which is why the end of this record, minus embedded newlines, is used).
    const embedded = record.reduce((n, cell) => n + (String(cell).match(/\n/g) || []).length, 0);
    const line = Math.max(previousEnd + 1, info.lines - embedded);
    previousEnd = info.lines;
    return { line, cells: record.map((c) => String(c ?? '')) };
  });
}

/** Heading text reduced to letters and digits, lower case: 'ISIN NUMBER', ' isin_number' and 'IsinNumber' are one heading. */
export const norm = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * Check a heading row against a layout and return a reader for its rows.
 * `required` and `optional` are heading names as published. Throws nothing: returns null when a required heading is missing.
 */
export function headerIndex(cells, required, optional = []) {
  const at = new Map();
  cells.forEach((cell, i) => {
    const key = norm(cell);
    if (key && !at.has(key)) at.set(key, i);
  });
  const missing = required.filter((name) => !at.has(norm(name)));
  if (missing.length) return { ok: false, missing };
  const known = new Set([...required, ...optional].map(norm));
  return {
    ok: true,
    missing: [],
    unknown: cells.filter((cell) => norm(cell) && !known.has(norm(cell))),
    has: (name) => at.has(norm(name)),
    get: (row, name) => {
      const i = at.get(norm(name));
      return i === undefined ? '' : String(row[i] ?? '').trim();
    },
  };
}
