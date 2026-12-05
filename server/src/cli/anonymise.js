#!/usr/bin/env node
// Offline anonymiser for portfolio exports (CSV / XLSX). See docs/anonymising-exports.md.
//
//   npm run anonymise -w server -- <input file or folder> <output folder> [options]
//
// Client names, PAN / tax ids, Aadhaar-like numbers, account / folio / demat / bank numbers, IFSC, addresses,
// phone numbers and e-mail addresses are replaced by stable pseudonyms: a keyed HMAC-SHA256 of the normalised
// value, so the same value gets the same pseudonym in every file and on every run with the same key.
// Securities, prices, rates and dates are left alone. With --scale-amounts every quantity and every money amount
// is multiplied by one secret factor derived from the key; prices are not, so quantity x price still equals value.
//
// Nothing here talks to a network: only node:crypto, node:fs, node:os, node:path and the spreadsheet libraries.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import Decimal from 'decimal.js';
import ExcelJS from 'exceljs';
import { safeCell } from '../lib/safeCell.js';

// ---------------------------------------------------------------------------------------------------------------
// Pseudonyms
// ---------------------------------------------------------------------------------------------------------------

/** Kinds of identifying value that are replaced whole. */
export const IDENTIFYING_KINDS = Object.freeze(['name', 'pan', 'aadhaar', 'account', 'folio', 'dpid', 'clientid', 'ifsc', 'address', 'phone', 'email', 'id']);
const IDENT = new Set(IDENTIFYING_KINDS);
// Kinds whose values are also looked for inside free text once they have been seen in a column of their own.
const KNOWN_KINDS = new Set(['name', 'account', 'folio', 'dpid', 'clientid', 'ifsc', 'id']);
// Kinds where two different originals sharing a pseudonym would merge two clients or accounts.
const COLLISION_KINDS = new Set(['name', 'pan', 'account', 'folio', 'dpid', 'clientid', 'id']);

const PREFIX = { account: 'ACC', folio: 'FOL', dpid: 'DP', clientid: 'CID', id: 'ID' };
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 characters, none easily confused
const HONORIFICS = /^(?:(?:mr|mrs|ms|miss|mx|dr|shri|shree|sri|smt|kum|kumari|m\/s|messrs|prof)\b\s*)+/;
const PAN_SHAPE = /^[a-z]{5}[0-9]{4}[a-z]$/i;

/** Trim, collapse whitespace, fold case. */
export const normalise = (value) => String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

/** The form of a value that is hashed: the same person or number written slightly differently gives one result. */
export function normaliseFor(kind, value) {
  const base = normalise(value);
  if (kind === 'name') {
    const plain = base.replace(/[.,]/g, ' ').replace(/\s+/g, ' ').trim();
    return plain.replace(HONORIFICS, '').trim() || plain;
  }
  if (kind === 'pan') return base.replace(/[\s-]/g, '');
  if (kind === 'email') return base.replace(/\s/g, '');
  if (kind === 'aadhaar') {
    const digits = base.replace(/\D/g, '');
    return digits.length === 12 ? digits : base;
  }
  if (kind === 'phone') {
    const digits = base.replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : base;
  }
  return base;
}

const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();
const code = (buf, n, at) => Array.from({ length: n }, (_, i) => ALPHABET[buf[at + i] & 31]).join('');
const letters = (buf, n, at) => Array.from({ length: n }, (_, i) => String.fromCharCode(65 + (buf[at + i] % 26))).join('');
const digits = (buf, n, at) => Array.from({ length: n }, (_, i) => String(buf[at + i] % 10)).join('');

/**
 * The stable pseudonym of one value. `kind` is one of IDENTIFYING_KINDS, `key` the secret key (Buffer or string).
 *
 *   name     Client-7F3K2Q
 *   pan      ZZ?T?9999? - PAN-shaped, always starting ZZ; the 4th letter (holder type) is carried over
 *   aadhaar  0000 followed by 8 digits (a real one never starts with 0)
 *   account  ACC-XXXXXXXX   folio FOL-...   dpid DP-...   clientid CID-...   id ID-...
 *   ifsc     ZZZZ0XXXXXX
 *   address  Address-XXXXXX
 *   phone    91-00000-99999 (no leading +, which spreadsheets read as a formula)
 *   email    person-xxxxxxxx@example.invalid
 */
export function pseudonym(kind, value, key) {
  if (!IDENT.has(kind)) throw new Error(`Unknown kind of value: ${kind}`);
  const normal = normaliseFor(kind, value);
  const buf = hmac(key, `${kind}\u0000${normal}`);
  switch (kind) {
    case 'name': return `Client-${code(buf, 6, 0)}`;
    case 'pan': return `ZZ${letters(buf, 1, 0)}${PAN_SHAPE.test(normal) ? normal[3].toUpperCase() : 'P'}${letters(buf, 1, 1)}${digits(buf, 4, 2)}${letters(buf, 1, 6)}`;
    case 'aadhaar': {
      const d = digits(buf, 8, 0);
      return /\d{4}\s\d{4}\s\d{4}/.test(String(value)) ? `0000 ${d.slice(0, 4)} ${d.slice(4)}` : `0000${d}`;
    }
    case 'ifsc': return `ZZZZ0${code(buf, 6, 0)}`;
    case 'address': return `Address-${code(buf, 6, 0)}`;
    case 'phone': return `91-00000-${digits(buf, 5, 0)}`;
    case 'email': return `person-${code(buf, 8, 0).toLowerCase()}@example.invalid`;
    default: return `${PREFIX[kind]}-${code(buf, 8, 0)}`;
  }
}

/**
 * The secret factor for --scale-amounts, as text with 4 decimals. Always between 0.5 and 1.5 and never within
 * 0.1 of 1 (a factor of 1.01 would hide nothing).
 */
export function scaleFactor(key) {
  const u = hmac(key, 'scale-factor').readUIntBE(0, 6) / 2 ** 48;
  const factor = u < 0.5 ? 0.5 + 0.8 * u : 1.1 + 0.8 * (u - 0.5);
  return factor.toFixed(4);
}

// ---------------------------------------------------------------------------------------------------------------
// Column headings
// ---------------------------------------------------------------------------------------------------------------

const headerKey = (h) => String(h ?? '').normalize('NFKC').toLowerCase().replace(/%/g, ' percent ').replace(/[^a-z0-9]+/g, ' ').trim();

const AMOUNT_WORDS = /\b(amount|amt|value|val|cost|balance|bal|debit|credit|dr|cr|gain|gains|loss|losses|pnl|p l|profit|proceeds|consideration|brokerage|stt|ctt|tax|taxes|tds|gst|cgst|sgst|igst|charges|charge|fee|fees|commission|stamp|duty|dividend|dividends|interest|income|expense|expenses|total|net|gross|inflow|outflow|investment|invested|aum|corpus|mtm|premium|turnover|capital|commitment|drawdown|distribution|receivable|payable|levy|cess|payment|receipt|withdrawal|deposit|contribution|principal|accrued|ltcg|stcg|redemption|purchase|sale|sales|payout|exposure|networth|net worth|outstanding|paid|received|due)\b/;

/**
 * What a column heading says the column holds. Case, spacing and punctuation do not matter.
 * Returns one of IDENTIFYING_KINDS, 'amount', 'quantity', 'keep' (securities, prices, rates, dates, types:
 * left as they are) or 'text' (anything else: searched for identifiers, otherwise left as it is).
 */
export function classifyHeader(heading) {
  const h = headerKey(heading);
  if (!h) return 'text';
  const has = (re) => re.test(h);

  if (has(/\bpan\b|\bpan ?(no|number|card)\b|permanent account/)) return 'pan';
  if (has(/\b(tax id|tax identification|tin|tan|gstin|gst (no|number)|passport|voter|driving licen[cs]e|ckyc|kyc (no|number|id)|lei|cin|din)\b/)) return 'id';
  if (has(/\b(aadhaar|aadhar|adhaar|adhar|uid|uidai)\b/)) return 'aadhaar';
  if (has(/\be ?mail\b|\bemail ?id\b/)) return 'email';
  if (has(/\b(mobile|phone|telephone|tel|cell|whatsapp|fax|contact (no|number|num))\b/)) return 'phone';
  if (has(/\b(ifsc|micr|swift|bic)\b/)) return 'ifsc';
  if (has(/\b(dob|birth|anniversary)\b/)) return 'keep';
  if (has(/\bdp ?id\b|\bdp (no|number|code)\b|depository participant id/)) return 'dpid';
  if (has(/\bfolio\b/)) return 'folio';
  if (has(/\b(client|customer|investor|holder|family|group|household|member|beneficiary|bo|applicant|nominee|unitholder|rm|advisor|adviser|employee|portfolio|pms|mandate)\b.*\b(id|ids|code|no|num|number|ref|reference)\b|\b(ucc|cif|boid|crn)\b/)) return 'clientid';
  if (has(/\b(account|acct|a c|ac|demat|bank|iban)\b.*\b(no|num|number|id|code)\b|^(account|acct|a c|ac|demat|demat account|demat a c|bank account|bank a c|bank ac|iban|account details)$/)) return 'account';
  if (has(/\b(address|addr|add ?[1-4]|city|town|village|district|taluka|pin|pincode|pin code|postal|post code|zip|locality|street|landmark|branch)\b/)) return 'address';
  if (has(/\b(type|status|category|mode|flag|class|indicator|currency|ccy|frequency|nature|basis|segment|side|action|buy sell)\b/)) return 'keep';
  if (has(/\b(per unit|per share|face value|price|rate|nav|percent|percentage|pct|yield|coupon|xirr|irr|cagr|twrr|ytm|avg cost|average cost|avg buy|average buy|unit cost|cost per)\b/)) return 'keep';
  if (has(/\b(returns?|weight|weightage|allocation|ratio|duration|days|tenure|multiplier|rating)\b/) && !has(/\b(amount|amt|value)\b/)) return 'keep';
  if (has(/\b(date|dt|time)\b/) && !has(/\b(amount|amt|cost|market value|balance)\b/)) return 'keep';
  if (has(/\b(month|year|period|fy|quarter)\b/) && !has(AMOUNT_WORDS)) return 'keep';
  if (has(/\b(qty|quantity|quantities|units?|shares|holding|holdings|lots?|nos)\b/) && !has(/\b(value|amount|amt|cost|price|name|type|holder)\b/)) return 'quantity';
  if (has(AMOUNT_WORDS)) return 'amount';
  if (has(/\b(client|customer|investor|holder|unitholder|shareholder|nominee|guardian|applicant|beneficiary)\b|\b(account|a c|acct) (holder )?name\b/)) return 'name';
  if (has(/\b(isin|symbol|ticker|scrip|script|security|securities|scheme|stock|instrument|fund|amc|issuer|company|asset|product|bank|broker|exchange|depository|dp|custodian|registrar|rta|benchmark|index|strategy|model|sector|industry|plan|option|series|country|state|nationality|occupation|designation|gender|age|sr|sl|serial|s no|sno|row|page|sheet)\b/)) return 'keep';
  if (has(/\b(name|owner|father|mother|spouse|husband|wife|karta|proprietor|partner|director|trustee|signatory|poa|rm|relationship manager|wealth manager|advisor|adviser|banker|family|group|household|joint|contact person|introducer|referrer|employer|portfolio|payee|remitter)\b/)) return 'name';
  return 'text';
}

/** A note for the summary when a column is kept but could still help identify a person. */
function reviewHint(heading) {
  const h = headerKey(heading);
  if (/\b(dob|birth)\b/.test(h)) return 'looks like a date of birth and was left unchanged';
  if (/\b(occupation|designation|gender|age|nationality|anniversary)\b/.test(h)) return 'describes a person and was left unchanged';
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------------------------------------------

const NUMBER = /^(\s*\(?\s*[-+]?\s*(?:(?:₹|rs\.?|inr|usd|\$|€|£)\s*)?[-+]?\s*)(\d[\d,]*(?:\.\d*)?|\.\d+)(\s*-?\s*(?:cr|dr)?\.?\s*\)?\s*)$/i;
const WESTERN = /^\d{1,3}(,\d{3})+$/;
const INDIAN = /^\d{1,2}(,\d{2})*,\d{3}$/;

/**
 * Read a number as exports write them: 1234.5, 1,234.50, 12,34,567.50, (1,234.50), -1234, Rs. 500, 250.00 Dr.
 * Returns null for anything else, else { pre, body, post, whole, fraction, grouped, style } where style is
 * 'indian', 'western', 'either' (grouped, could be both) or null (no separators).
 */
export function parseNumber(text) {
  if (typeof text !== 'string') return null;
  const m = NUMBER.exec(text);
  if (!m) return null;
  const [, pre, body, post] = m;
  if (pre.includes('(') !== post.includes(')')) return null;
  const dot = body.indexOf('.');
  const whole = dot < 0 ? body : body.slice(0, dot);
  const fraction = dot < 0 ? null : body.slice(dot + 1);
  let style = null;
  if (whole.includes(',')) {
    const western = WESTERN.test(whole);
    const indian = INDIAN.test(whole);
    if (!western && !indian) return null;
    style = western && indian ? 'either' : western ? 'western' : 'indian';
  }
  return { pre, body, post, whole, fraction, grouped: style !== null, style };
}

function groupDigits(whole, indian) {
  if (!indian) return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  if (whole.length <= 3) return whole;
  return `${whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${whole.slice(-3)}`;
}

/**
 * Multiply a number written as text and write it back the way it came: same sign style (minus, brackets, Dr/Cr),
 * same currency mark, same thousands separators, at least as many decimals. Returns null when the text is not a
 * number. `indian` decides the grouping when the cell itself could be either.
 */
export function scaleNumberText(text, factor, { minDecimals = 0, indian = true } = {}) {
  const n = parseNumber(text);
  if (!n) return null;
  const places = Math.max(n.fraction === null ? 0 : n.fraction.length, minDecimals);
  const scaled = new Decimal(n.body.replace(/,/g, '')).mul(factor).toFixed(places, Decimal.ROUND_HALF_UP);
  let [whole, fraction] = scaled.split('.');
  if (n.grouped) whole = groupDigits(whole, n.style === 'either' ? indian : n.style === 'indian');
  const tail = fraction !== undefined ? `.${fraction}` : n.fraction === '' ? '.' : '';
  return `${n.pre}${whole}${tail}${n.post}`;
}

function scaleNumber(value, factor, minDecimals, maxDecimals) {
  const d = new Decimal(value);
  const places = Math.min(Math.max(d.decimalPlaces(), minDecimals), maxDecimals);
  return d.mul(factor).toDecimalPlaces(places, Decimal.ROUND_HALF_UP).toNumber();
}

// ---------------------------------------------------------------------------------------------------------------
// Cells and free text
// ---------------------------------------------------------------------------------------------------------------

const BLANKISH = new Set(['', '-', '--', '---', '.', 'na', 'n/a', 'n.a.', 'n.a', 'nil', 'none', 'null', 'not available', 'not applicable', 'not provided']);
const NOT_A_NAME = new Set([...BLANKISH, 'total', 'totals', 'grand total', 'sub total', 'subtotal', 'self', 'minor', 'others', 'other', 'various', 'unknown', 'cash', 'yes', 'no']);
// "Total", "Sub total:", "Total for Asha Verma" - but not a client called "Total Solutions Ltd".
const TOTAL_LABEL = /^\s*(sub[\s-]?total|grand\s+total|net\s+total|totals?)\s*(:|-|(for|of)\b.*|\(.*\))?\s*$/i;
const DATE_LIKE = /^\s*(\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}|\d{1,2}[\s\-/][A-Za-z]{3,9}[\s\-/,]+\d{2,4}|\d{4}[/\-.]\d{1,2}[/\-.]\d{1,2})([ T]\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\s*(am|pm|z)?)?\s*$/i;
const WORD = /[\p{L}\p{N}]+/gu;

// Identifiers recognised by their shape anywhere in a text cell. An ISIN (IN + 10 characters) matches none of them.
const PATTERNS = [
  ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g],
  ['pan', /(?<![A-Za-z0-9])[A-Za-z]{5}[0-9]{4}[A-Za-z](?![A-Za-z0-9])/g],
  ['aadhaar', /(?<![A-Za-z0-9+])(?<!\d[.,])\d{4}[ -]?\d{4}[ -]?\d{4}(?![A-Za-z0-9])(?![.,]\d)/g],
  ['phone', /(?<![A-Za-z0-9])(?<!\d[.,])(?:(?:\+|00)?91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5}(?![A-Za-z0-9])(?![.,]\d)/g],
];

function cellText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
  return String(value);
}

const isNumeric = (value) => typeof value === 'number' || (typeof value === 'string' && parseNumber(value) !== null);

/**
 * The formula-injection guard for one output cell: `safeCell`, except that numbers written with separators,
 * brackets or a currency mark ("-1,234.50") and lone dashes stay as they are.
 */
export function guardCell(value) {
  if (typeof value !== 'string' || value === '') return value;
  if (/^-+$/.test(value.trim()) || parseNumber(value)) return value;
  return safeCell(value);
}

/**
 * Shared state for one run: the key, the scale factor, the mapping built so far and the names and numbers seen in
 * identifying columns (searched for in free text afterwards).
 * options: { key, scale, overrides: { id, name, keep, amount, quantity: [headings] }, headerRow, names: [extra names] }
 */
export function createContext({ key, scale = false, overrides = {}, headerRow = null, names = [] } = {}) {
  if (!key || !key.length) throw new Error('A key is required');
  const byHeader = new Map();
  const kinds = { id: 'id', name: 'name', keep: 'keepStrict', amount: 'amount', quantity: 'quantity' };
  for (const [option, kind] of Object.entries(kinds)) {
    for (const heading of overrides[option] || []) if (headerKey(heading)) byHeader.set(headerKey(heading), { kind, heading: String(heading).trim() });
  }
  const ctx = {
    key,
    factor: scale ? new Decimal(scaleFactor(key)) : null,
    overrides: byHeader,
    overridesUsed: new Set(),
    headerRow,
    mapping: new Map(), // kind + normalised value -> { kind, original, pseudonym }
    reverse: new Map(), // pseudonym -> kind + normalised value
    collisions: new Set(),
    known: new Map(), // first word -> [{ words, kind, value }], longest first
    knownKeys: new Set(),
  };
  for (const name of names) learn(ctx, 'name', name);
  return ctx;
}

function learn(ctx, kind, value) {
  if (!KNOWN_KINDS.has(kind)) return;
  const normal = normaliseFor(kind, value);
  const words = normal.match(WORD);
  if (!words) return;
  const joined = words.join('');
  if (kind === 'name') {
    if (NOT_A_NAME.has(normal) || joined.length < 3 || (joined.match(/\p{L}/gu) || []).length < 2) return;
  } else if (joined.length < 5 || (/^\d+$/.test(joined) && joined.length < 6)) return;
  const id = `${kind}\u0000${normal}`;
  if (ctx.knownKeys.has(id)) return;
  ctx.knownKeys.add(id);
  const list = ctx.known.get(words[0]) || [];
  list.push({ words, kind, value: String(value).trim() });
  list.sort((a, b) => b.words.length - a.words.length);
  ctx.known.set(words[0], list);
}

function token(ctx, kind, value) {
  const original = String(value).trim();
  const id = `${kind}\u0000${normaliseFor(kind, original)}`;
  let entry = ctx.mapping.get(id);
  if (!entry) {
    entry = { kind, original, pseudonym: pseudonym(kind, original, ctx.key) };
    ctx.mapping.set(id, entry);
    const other = ctx.reverse.get(entry.pseudonym);
    if (other === undefined) ctx.reverse.set(entry.pseudonym, id);
    else if (other !== id && COLLISION_KINDS.has(kind)) ctx.collisions.add(kind);
    learn(ctx, kind, original);
  }
  return entry.pseudonym;
}

function findKnown(text, ctx) {
  if (!ctx.known.size) return [];
  const words = [...text.matchAll(WORD)];
  const spans = [];
  for (let i = 0; i < words.length; i++) {
    const candidates = ctx.known.get(words[i][0].normalize('NFKC').toLowerCase());
    if (!candidates) continue;
    for (const candidate of candidates) {
      const n = candidate.words.length;
      if (i + n > words.length) continue;
      let same = true;
      for (let k = 1; k < n && same; k++) {
        const gap = words[i + k].index - (words[i + k - 1].index + words[i + k - 1][0].length);
        same = gap <= 3 && words[i + k][0].normalize('NFKC').toLowerCase() === candidate.words[k];
      }
      if (!same) continue;
      const last = words[i + n - 1];
      spans.push({ start: words[i].index, end: last.index + last[0].length, kind: candidate.kind, value: candidate.value });
      i += n - 1;
      break;
    }
  }
  return spans;
}

const bump = (hits, what) => { hits[what] = (hits[what] || 0) + 1; };

/**
 * Replace identifiers inside a text cell: "Label: value" pairs with an identifying label, names and numbers already
 * seen in identifying columns (mode 'free' only), and anything shaped like an e-mail address, PAN, Aadhaar number
 * or mobile number. All matches are found on the original text, so a pseudonym is never replaced again.
 */
function treatText(text, ctx, hits, mode = 'free') {
  if (typeof text !== 'string' || text.trim() === '') return text;
  if (mode === 'free') {
    const pair = /^(\s*[^:]{2,40}?\s*:\s*)(\S.*?)(\s*)$/s.exec(text);
    if (pair) {
      const kind = classifyHeader(pair[1]);
      if (IDENT.has(kind) && !BLANKISH.has(normalise(pair[2])) && !DATE_LIKE.test(pair[2])) {
        bump(hits, `${kind} after a label`);
        return `${pair[1]}${token(ctx, kind, pair[2])}${pair[3]}`;
      }
    }
  }
  // Earlier entries win where two matches overlap: a whole e-mail address before a known name inside it.
  const spans = [];
  PATTERNS.forEach(([kind, re], order) => {
    if (order === 1 && mode === 'free') spans.push(...findKnown(text, ctx).map((s) => ({ ...s, known: true })));
    for (const m of text.matchAll(re)) spans.push({ start: m.index, end: m.index + m[0].length, kind, value: m[0] });
  });
  if (!spans.length) return text;
  const taken = [];
  for (const span of spans) if (!taken.some((t) => span.start < t.end && t.start < span.end)) taken.push(span);
  taken.sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  for (const span of taken) {
    out += text.slice(at, span.start) + token(ctx, span.kind, span.value);
    at = span.end;
    bump(hits, span.known ? (span.kind === 'name' ? 'known name' : 'known number') : span.kind);
  }
  return out + text.slice(at);
}

// ---------------------------------------------------------------------------------------------------------------
// Tables: finding the header row, then treating every row by its role
// ---------------------------------------------------------------------------------------------------------------

function headerScore(texts) {
  const filled = texts.filter((t) => t !== '');
  if (filled.length < 2) return { filled: filled.length, score: 0, plain: false };
  const plain = !filled.some((t) => t.length > 60 || parseNumber(t) || DATE_LIKE.test(t) || /[:@]/.test(t));
  return { filled: filled.length, plain, score: plain ? filled.filter((t) => classifyHeader(t) !== 'text').length : 0 };
}

const looksLikeHeader = (texts) => {
  const { filled, score } = headerScore(texts);
  return score >= 2 && score * 2 >= filled;
};

/**
 * Work out what every row is: 'blank', 'title' (above the first header row), 'header', 'repeat' (the same header
 * again), 'subtotal' or 'data'. A sheet may hold several tables one under the other; each header row starts a new
 * section with its own columns. Returns { roles, rowSection, sections: [{ headerIndex, columns }] }.
 */
export function planRows(rows, ctx) {
  const texts = rows.map((row) => (row || []).map((c) => cellText(c).trim()));
  const forced = Number.isInteger(ctx.headerRow) && ctx.headerRow >= 1 && ctx.headerRow <= rows.length ? ctx.headerRow - 1 : null;
  let fallback = null;
  if (forced === null && !texts.some(looksLikeHeader)) {
    // No row reads like headings we know. Take the first row of two or more plain labels that has rows below it.
    const at = texts.findIndex((t, i) => i < texts.length - 1 && headerScore(t).plain);
    fallback = at >= 0 ? at : null;
  }
  const roles = [];
  const rowSection = [];
  const sections = [];
  let current = -1;
  const sameAsCurrent = (t) => {
    const mine = sections[current].columns.map((c) => headerKey(c.header));
    const theirs = t.map(headerKey);
    const n = Math.max(mine.length, theirs.length);
    for (let i = 0; i < n; i++) if ((mine[i] || '') !== (theirs[i] || '')) return false;
    return true;
  };
  texts.forEach((t, i) => {
    rowSection.push(current);
    if (!t.some((c) => c !== '')) return roles.push('blank');
    const isHeader = forced !== null ? i === forced : fallback !== null ? i === fallback : looksLikeHeader(t);
    if (current >= 0 && (isHeader || headerScore(t).plain) && sameAsCurrent(t)) return roles.push('repeat');
    if (isHeader) {
      const columns = t.map((header, index) => {
        const override = ctx.overrides.get(headerKey(header));
        if (override) ctx.overridesUsed.add(headerKey(header));
        return { index, header, kind: override ? override.kind : classifyHeader(header), source: override ? 'option' : 'heading' };
      });
      sections.push({ headerIndex: i, columns });
      current = sections.length - 1;
      rowSection[i] = current;
      return roles.push('header');
    }
    if (current < 0) return roles.push('title');
    return roles.push(t.some((c) => TOTAL_LABEL.test(c)) ? 'subtotal' : 'data');
  });
  return { roles, rowSection, sections };
}

function newColumnStats(column, sectionIndex) {
  return {
    section: sectionIndex, index: column.index, header: column.header, kind: column.kind, source: column.source,
    replaced: 0, distinct: new Set(), scaled: 0, unread: 0, filled: 0, numeric: 0, hits: {}, review: reviewHint(column.header),
  };
}

function transform(rows, plan, ctx) {
  const stats = plan.sections.map((s, si) => s.columns.map((c) => newColumnStats(c, si)));
  const outside = {}; // hits in title rows, header rows and cells beyond the last heading
  const counts = { title: 0, header: 0, repeat: 0, subtotal: 0, data: 0, blank: 0 };

  // Thousands separators: a column that shows the Indian 12,34,567 grouping anywhere keeps it everywhere.
  const grouping = plan.sections.map((s) => s.columns.map(() => null));
  if (ctx.factor) {
    rows.forEach((row, i) => {
      const si = plan.rowSection[i];
      if (si < 0 || (plan.roles[i] !== 'data' && plan.roles[i] !== 'subtotal')) return;
      plan.sections[si].columns.forEach((c, j) => {
        if ((c.kind !== 'amount' && c.kind !== 'quantity') || grouping[si][j] === 'indian') return;
        const n = parseNumber(row[j]);
        if (n && (n.style === 'indian' || n.style === 'western')) grouping[si][j] = n.style;
      });
    });
  }

  const whole = (kind, value, text, col) => {
    if (BLANKISH.has(normalise(text))) return value;
    if (TOTAL_LABEL.test(text)) return typeof value === 'string' ? treatText(value, ctx, col ? col.hits : outside) : value;
    const replaced = token(ctx, kind, text);
    if (col) {
      col.replaced += 1;
      col.distinct.add(replaced);
    } else bump(outside, `${kind} after a label`);
    return replaced;
  };

  // "Client name | Asha Verma" side by side: the cell after an identifying label is replaced whole.
  const labelled = (texts, allowed) => {
    const targets = new Map();
    texts.forEach((t, j) => {
      if (!t || t.length > 40 || targets.has(j) || !allowed(j) || parseNumber(t) || DATE_LIKE.test(t)) return;
      const kind = classifyHeader(t.replace(/[\s:\-–]+$/, ''));
      if (!IDENT.has(kind)) return;
      const k = texts.findIndex((v, at) => at > j && v !== '');
      if (k < 0 || !allowed(k) || DATE_LIKE.test(texts[k]) || IDENT.has(classifyHeader(texts[k].replace(/[\s:\-–]+$/, '')))) return;
      targets.set(k, kind);
    });
    return targets;
  };

  const out = rows.map((row, i) => {
    const role = plan.roles[i];
    counts[role] += 1;
    if (role === 'blank') return (row || []).slice();
    const texts = row.map((c) => cellText(c).trim());
    if (role === 'header' || role === 'repeat') return row.map((v) => (typeof v === 'string' ? treatText(v, ctx, outside, 'patterns') : v));
    if (role === 'title') {
      const targets = labelled(texts, () => true);
      return row.map((v, j) => {
        if (texts[j] === '' || v instanceof Date || typeof v === 'boolean') return v;
        if (targets.has(j)) return whole(targets.get(j), v, texts[j], null);
        if (typeof v === 'number') return v;
        return treatText(v, ctx, outside);
      });
    }
    const si = plan.rowSection[i];
    const columns = plan.sections[si].columns;
    const kindOf = (j) => (columns[j] ? columns[j].kind : 'text');
    const loose = (j) => ['text', 'keep'].includes(kindOf(j));
    const targets = labelled(texts, loose);
    return row.map((v, j) => {
      const text = texts[j];
      const kind = kindOf(j);
      const col = columns[j] ? stats[si][j] : null;
      if (text === '' || kind === 'keepStrict' || v instanceof Date || typeof v === 'boolean') return v;
      if (col) {
        col.filled += 1;
        if (isNumeric(v)) col.numeric += 1;
      }
      if (targets.has(j)) return whole(targets.get(j), v, text, col);
      if (IDENT.has(kind)) return whole(kind, v, text, col);
      if (kind === 'amount' || kind === 'quantity') {
        if (typeof v === 'number') {
          if (!ctx.factor) return v;
          col.scaled += 1;
          return kind === 'quantity' ? scaleNumber(v, ctx.factor, 4, 8) : scaleNumber(v, ctx.factor, 2, 6);
        }
        if (!parseNumber(v)) {
          if (!BLANKISH.has(normalise(text)) && !TOTAL_LABEL.test(text)) col.unread += 1;
          return treatText(v, ctx, col.hits);
        }
        if (!ctx.factor) return v;
        col.scaled += 1;
        return scaleNumberText(v, ctx.factor, { minDecimals: kind === 'quantity' ? 4 : 0, indian: grouping[si][j] !== 'western' });
      }
      const hits = col ? col.hits : outside;
      if (typeof v === 'number') {
        // A mobile or Aadhaar number typed into a spreadsheet as a number.
        if (!Number.isInteger(v) || Math.abs(v) < 1e9) return v;
        const replaced = treatText(String(v), ctx, hits, 'patterns');
        return replaced === String(v) ? v : replaced;
      }
      if (kind === 'keep') return parseNumber(v) ? v : treatText(v, ctx, hits, 'patterns');
      return treatText(v, ctx, hits);
    });
  });

  const report = {
    headerRows: plan.sections.map((s) => s.headerIndex + 1),
    counts,
    columns: stats.flat().map((c) => ({ ...c, distinct: c.distinct.size })),
    outside,
  };
  return { rows: out, report };
}

/**
 * Anonymise one table given as rows of cells (strings, numbers, Dates or null), exactly as read from a file:
 * title rows, the header row, data, subtotals and repeated headers all stay in place.
 *
 * options: { key (required unless context), scale, overrides, headerRow, names, context }
 * Pass the same `context` (from createContext) for several tables to share one mapping; names seen in one table
 * are then found in the free text of the others when `anonymiseRows` is called a second time (the command does
 * exactly that: one pass over every file to learn, a second to write).
 * Returns { rows, report, mapping: [{ kind, original, pseudonym }] }.
 */
export function anonymiseRows(rows, options = {}) {
  const ctx = options.context || createContext(options);
  const table = (rows || []).map((r) => (Array.isArray(r) ? r : []));
  const plan = planRows(table, ctx);
  if (!options.context) transform(table, plan, ctx); // first pass: learn the names and numbers
  const result = transform(table, plan, ctx);
  return { rows: result.rows.map((r) => r.map(guardCell)), report: result.report, mapping: [...ctx.mapping.values()] };
}

// ---------------------------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------------------------

function detectDelimiter(text) {
  const line = text.split(/\r?\n/).find((l) => l.trim() !== '' && /[,;\t|]/.test(l)) ?? '';
  let best = ',';
  let most = 0;
  for (const d of [',', ';', '\t', '|']) {
    let count = 0;
    let quoted = false;
    for (const ch of line) {
      if (ch === '"') quoted = !quoted;
      else if (ch === d && !quoted) count += 1;
    }
    if (count > most) {
      best = d;
      most = count;
    }
  }
  return best;
}

/** Read a CSV file as raw rows, remembering how it was written (encoding, byte-order mark, delimiter, line ends). */
export function readCsvTable(buffer) {
  let encoding = 'utf8';
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    encoding = 'latin1';
    text = buffer.toString('latin1');
  }
  const bom = text.charCodeAt(0) === 0xfeff;
  if (bom) text = text.slice(1);
  const delimiter = detectDelimiter(text);
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const rows = parse(text, { delimiter, relax_column_count: true, relax_quotes: true, skip_empty_lines: false });
  return { rows, format: { encoding, bom, delimiter, eol } };
}

export function writeCsvTable(rows, { encoding = 'utf8', bom = false, delimiter = ',', eol = '\n' } = {}) {
  const text = stringify(rows.map((r) => r.map(guardCell)), { delimiter, record_delimiter: eol });
  return Buffer.from((bom ? '\ufeff' : '') + text, encoding);
}

// One plain value per spreadsheet cell: formulas become their last result, links and rich text become their text.
function plainValue(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date || typeof value !== 'object') return value;
  if ('result' in value) return plainValue(value.result);
  if ('formula' in value || 'sharedFormula' in value) return null;
  if (Array.isArray(value.richText)) return value.richText.map((t) => t.text).join('');
  if ('text' in value) return plainValue(value.text);
  if ('error' in value) return String(value.error);
  return String(value);
}

/** Read every sheet of a workbook as raw rows, plus the little layout that is safe to carry over. */
export async function readXlsxSheets(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  return wb.worksheets.map((ws) => {
    const rows = [];
    const formats = [];
    const width = ws.actualColumnCount ? ws.columnCount : 0;
    for (let r = 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const cells = [];
      const fmts = [];
      for (let c = 1; c <= width; c++) {
        const cell = row.getCell(c);
        const merged = cell.isMerged && cell.master !== cell;
        cells.push(merged ? null : plainValue(cell.value));
        fmts.push(merged ? null : cell.numFmt || null);
      }
      rows.push(cells);
      formats.push(fmts);
    }
    const widths = [];
    for (let c = 1; c <= width; c++) widths.push(ws.getColumn(c).width || null);
    return { name: ws.name, state: ws.state, rows, formats, widths, merges: [...(ws.model.merges || [])] };
  });
}

/**
 * Build a new workbook from plain values only. Nothing else is carried over from the original: no author or
 * company properties, comments, formulas, links, defined names, headers/footers or images.
 */
export async function writeXlsxSheets(sheets) {
  const wb = new ExcelJS.Workbook();
  for (const sheet of sheets) {
    const ws = wb.addWorksheet(sheet.name, { state: sheet.state === 'veryHidden' ? 'hidden' : sheet.state || 'visible' });
    sheet.rows.forEach((row, r) => {
      row.forEach((value, c) => {
        if (value === null || value === undefined || value === '') return;
        const cell = ws.getCell(r + 1, c + 1);
        cell.value = guardCell(value);
        const fmt = sheet.formats?.[r]?.[c];
        if (fmt && typeof value !== 'string') cell.numFmt = fmt;
      });
    });
    (sheet.widths || []).forEach((w, c) => { if (w) ws.getColumn(c + 1).width = w; });
    for (const range of sheet.merges || []) {
      try { ws.mergeCells(range); } catch { /* an odd range is not worth failing for */ }
    }
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function sheetName(wanted, used) {
  let base = wanted.replace(/[[\]:*?/\\]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 31) || 'Sheet';
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    name = base.slice(0, 31 - suffix.length) + suffix;
  }
  used.add(name.toLowerCase());
  return name;
}

// ---------------------------------------------------------------------------------------------------------------
// The key
// ---------------------------------------------------------------------------------------------------------------

export const defaultKeyFile = (home = os.homedir()) => path.join(home, '.wealthcortex', 'anonymise.key');

/**
 * Read the key, creating it on first use (32 random bytes, stored as hex, readable by the owner only).
 * Returns { key, created }. With `rotate` the old key is replaced. With `ephemeral` nothing is written when the
 * file does not exist yet (dry runs).
 */
export function loadKey(keyFile, { rotate = false, ephemeral = false } = {}) {
  if (!rotate && fs.existsSync(keyFile)) {
    if (fs.statSync(keyFile).isDirectory()) throw new Failure(`${keyFile} is a folder. Give --key-file the name of a file.`);
    const hex = fs.readFileSync(keyFile, 'utf8').trim();
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Failure(`The key file ${keyFile} does not hold a valid key. Point --key-file at the right file, or use --new-key to start afresh (earlier pseudonyms can then not be reproduced).`);
    try { fs.chmodSync(keyFile, 0o600); } catch { /* a read-only location still works */ }
    return { key: Buffer.from(hex, 'hex'), created: false };
  }
  const key = crypto.randomBytes(32);
  if (ephemeral) return { key, created: false, temporary: true };
  saveKey(keyFile, key);
  return { key, created: true };
}

function saveKey(keyFile, key) {
  fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(keyFile, `${key.toString('hex')}\n`, { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
}

// ---------------------------------------------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------------------------------------------

class UsageError extends Error {}
class Failure extends Error {}

export const USAGE = `Anonymise portfolio exports before sharing them. Works offline.

Usage:
  npm run anonymise -w server -- <input file or folder> <output folder> [options]

Options:
  --scale-amounts            multiply every quantity and money amount by one secret factor (prices stay)
  --dry-run                  show what would happen, write nothing
  --report <file>            also save the summary to a file (never contains the mapping)
  --mapping-file <file>      save original -> pseudonym pairs for your own use (never share this file)
  --key-file <file>          where the secret key is kept (default ~/.wealthcortex/anonymise.key)
  --new-key                  throw the old key away and make a new one
  --keep-file-names          keep the input file names (default: file-1.csv, file-2.xlsx ...)
  --name-columns "A,B"       treat these columns as client names
  --id-columns "A,B"         treat these columns as identifiers
  --amount-columns "A,B"     treat these columns as money amounts
  --quantity-columns "A,B"   treat these columns as quantities
  --keep-columns "A,B"       never change these columns
  --header-row <n>           the row that holds the column headings, if it is not found
  --config <file.json>       the same options in a file
  --debug                    show technical detail when something fails
  --help                     show this text`;

const LIST_OPTIONS = { '--id-columns': 'id', '--name-columns': 'name', '--keep-columns': 'keep', '--amount-columns': 'amount', '--quantity-columns': 'quantity' };
const VALUE_OPTIONS = { '--key-file': 'keyFile', '--report': 'report', '--mapping-file': 'mappingFile', '--config': 'config', '--header-row': 'headerRow' };
const FLAG_OPTIONS = { '--scale-amounts': 'scale', '--dry-run': 'dryRun', '--new-key': 'newKey', '--keep-file-names': 'keepFileNames', '--debug': 'debug', '--help': 'help', '-h': 'help' };
const splitList = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((s) => String(s).trim()).filter(Boolean);

export function parseArgs(argv) {
  const opts = { positional: [], overrides: {} };
  const args = [...argv];
  while (args.length) {
    let arg = args.shift();
    let inline;
    if (arg.startsWith('--') && arg.includes('=')) {
      inline = arg.slice(arg.indexOf('=') + 1);
      arg = arg.slice(0, arg.indexOf('='));
    }
    const value = () => {
      const v = inline !== undefined ? inline : args.shift();
      if (v === undefined || (inline === undefined && v.startsWith('--'))) throw new UsageError(`${arg} needs a value after it.`);
      return v;
    };
    if (arg in FLAG_OPTIONS) opts[FLAG_OPTIONS[arg]] = true;
    else if (arg in LIST_OPTIONS) opts.overrides[LIST_OPTIONS[arg]] = [...(opts.overrides[LIST_OPTIONS[arg]] || []), ...splitList(value())];
    else if (arg in VALUE_OPTIONS) opts[VALUE_OPTIONS[arg]] = value();
    else if (arg.startsWith('--')) throw new UsageError(`Unknown option ${arg}.`);
    else opts.positional.push(arg);
  }
  return opts;
}

function readConfig(file) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new UsageError(`The config file ${file} could not be read as JSON (${err.message}).`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new UsageError(`The config file ${file} must hold one JSON object.`);
  const pick = (...names) => names.map((n) => data[n]).find((v) => v !== undefined);
  const overrides = {};
  for (const kind of ['id', 'name', 'keep', 'amount', 'quantity']) {
    const v = pick(`${kind}Columns`, `${kind}-columns`, `${kind}_columns`);
    if (v !== undefined) overrides[kind] = splitList(v);
  }
  return {
    overrides,
    scale: pick('scaleAmounts', 'scale-amounts', 'scale_amounts') === true,
    keepFileNames: pick('keepFileNames', 'keep-file-names', 'keep_file_names') === true,
    headerRow: pick('headerRow', 'header-row', 'header_row'),
  };
}

// The real location of a path that may not exist yet (symbolic links in the existing part are followed).
function canonical(p) {
  let existing = path.resolve(p);
  const rest = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  let real = existing;
  try { real = fs.realpathSync(existing); } catch { /* keep the resolved path */ }
  return path.join(real, ...rest);
}

const fold = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
const samePath = (a, b) => fold(canonical(a)) === fold(canonical(b));
function isInside(child, parent) {
  const rel = path.relative(fold(canonical(parent)), fold(canonical(child)));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const KIND_LABEL = {
  name: 'names', pan: 'PAN / tax id', aadhaar: 'Aadhaar-like number', account: 'account number', folio: 'folio number', dpid: 'DP id',
  clientid: 'client id / code', ifsc: 'IFSC / bank code', address: 'address', phone: 'phone number', email: 'e-mail address', id: 'identifier',
  amount: 'money amount', quantity: 'quantity', keep: 'kept', keepStrict: 'kept (your option)', text: 'free text',
};
const hitList = (hits) => Object.entries(hits).map(([what, n]) => `${n} ${KIND_LABEL[what] || what}`).join(', ');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The summary as lines of text. `showInputNames` is off for the report file: input file names may identify a client. */
export function renderSummary(result, { showInputNames = true } = {}) {
  const lines = [];
  const say = (s = '') => lines.push(s);
  say(result.dryRun ? 'Dry run: nothing was written. This is what would happen.' : 'Anonymised files written.');
  say();
  for (const file of result.files) {
    say(`${file.outputName}${showInputNames ? `  (from ${file.inputName})` : ''}${file.renamed ? '  [input name not kept: it contains an identifier]' : ''}`);
    for (const table of file.tables) {
      const r = table.report;
      const indent = '    ';
      if (file.type === 'xlsx') say(`  Sheet "${table.outputName}"${table.renamed ? ' (renamed: the name contained an identifier)' : ''}`);
      if (!r.headerRows.length) {
        say(`${indent}! No row of column headings was found. Only identifiers recognisable by shape were replaced.`);
        say(`${indent}  Use --header-row <n> and run again.`);
      } else {
        const c = r.counts;
        const extra = [c.title && plural(c.title, 'title row'), c.subtotal && plural(c.subtotal, 'total row'), c.repeat && plural(c.repeat, 'repeated header row')].filter(Boolean);
        say(`${indent}Headings on row ${r.headerRows.join(', ')}; ${plural(c.data, 'data row')}${extra.length ? `, ${extra.join(', ')}` : ''}`);
      }
      const cols = r.columns.filter((c) => c.header !== '' || c.filled);
      const label = (c) => (c.header === '' ? `(column ${c.index + 1}, no heading)` : c.header);
      const replaced = cols.filter((c) => IDENT.has(c.kind));
      if (replaced.length) {
        say(`${indent}Replaced:`);
        for (const c of replaced) say(`${indent}  ${label(c)}: ${KIND_LABEL[c.kind]}${c.source === 'option' ? ' (your option)' : ''}, ${plural(c.replaced, 'cell')}, ${c.distinct} distinct`);
      }
      const numbers = cols.filter((c) => c.kind === 'amount' || c.kind === 'quantity');
      if (numbers.length) {
        say(`${indent}${result.scaled ? 'Scaled by the secret factor:' : 'Quantities and amounts (unchanged; --scale-amounts was not used):'}`);
        for (const c of numbers) {
          const notes = [result.scaled && plural(c.scaled, 'cell'), c.unread && `${plural(c.unread, 'cell')} not read as a number and left as text`, Object.keys(c.hits).length && `also replaced: ${hitList(c.hits)}`].filter(Boolean);
          say(`${indent}  ${label(c)}: ${KIND_LABEL[c.kind]}${c.source === 'option' ? ' (your option)' : ''}${notes.length ? `, ${notes.join('; ')}` : ''}`);
        }
      }
      const other = cols.filter((c) => !IDENT.has(c.kind) && c.kind !== 'amount' && c.kind !== 'quantity');
      const withHits = other.filter((c) => Object.keys(c.hits).length || c.replaced);
      if (withHits.length) {
        say(`${indent}Identifiers found inside other columns and replaced:`);
        for (const c of withHits) say(`${indent}  ${label(c)}: ${[c.replaced && `${plural(c.replaced, 'cell')} after a label`, hitList(c.hits)].filter(Boolean).join(', ')}`);
      }
      if (Object.keys(r.outside).length) say(`${indent}Replaced in title rows and outside the table: ${hitList(r.outside)}`);
      const untouched = other.filter((c) => !withHits.includes(c));
      if (untouched.length) say(`${indent}Left untouched: ${untouched.map(label).join(', ')}`);
      const checks = [];
      for (const c of cols) {
        if (c.review) checks.push(`${label(c)}: ${c.review}`);
        if (result.scaled && c.kind === 'text' && c.filled >= 2 && c.numeric * 2 > c.filled) checks.push(`${label(c)}: holds numbers but was not scaled. If it is an amount or a quantity, add it to --amount-columns or --quantity-columns.`);
      }
      if (checks.length) {
        say(`${indent}Please check:`);
        for (const c of checks) say(`${indent}  ${c}`);
      }
    }
    say();
  }
  if (result.skipped.length && showInputNames) say(`Not anonymised and not copied (only .csv and .xlsx are handled): ${result.skipped.join(', ')}`);
  else if (result.skipped.length) say(`${plural(result.skipped.length, 'other file')} in the folder ${result.skipped.length === 1 ? 'was' : 'were'} not anonymised and not copied (only .csv and .xlsx are handled).`);
  if (result.unusedOverrides.length) say(`These columns from your options were not found in any file: ${result.unusedOverrides.join(', ')}`);
  if (result.collisions.length) say(`! Two different originals received the same pseudonym (${result.collisions.map((k) => KIND_LABEL[k]).join(', ')}). This is rare; run again with --new-key if the files must keep them apart.`);
  say(`${plural(result.distinct, 'distinct value')} replaced by pseudonyms in all.${result.scaled ? ' Quantities and amounts were scaled by a secret factor; prices, rates and dates were not.' : ''}`);
  say();
  say('================================================================================');
  say('  REVIEW EVERY OUTPUT FILE BEFORE YOU SHARE IT.');
  say('  This tool replaces what it can recognise. Open each file and look for anything');
  say('  that still points to a person: free-text and remarks columns, file names, sheet');
  say('  names, headers and footers, comments, dates of birth, nominee names, and rare');
  say('  or unusually large holdings that could identify a client on their own.');
  say('================================================================================');
  return lines;
}

function listInputs(input) {
  if (!fs.existsSync(input)) throw new UsageError(`The input ${input} does not exist. Give a .csv or .xlsx file, or a folder that holds them.`);
  const supported = (name) => /\.(csv|xlsx)$/i.test(name);
  if (fs.statSync(input).isDirectory()) {
    const names = fs.readdirSync(input, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith('.') && !e.name.startsWith('~$')).map((e) => e.name).sort((a, b) => a.localeCompare(b));
    const files = names.filter(supported).map((n) => path.join(input, n));
    if (!files.length) throw new UsageError(`The folder ${input} holds no .csv or .xlsx files.`);
    return { folder: input, files, skipped: names.filter((n) => !supported(n)) };
  }
  if (!supported(input)) throw new UsageError(`${path.basename(input)} is not a .csv or .xlsx file. Old .xls workbooks must be saved as .xlsx first.`);
  return { folder: null, files: [input], skipped: [] };
}

/** Everything the command does, as a function: returns the result that the summary is printed from. */
export async function anonymiseFiles(opts) {
  const [input, output] = opts.positional;
  const { folder, files, skipped } = listInputs(input);
  if (fs.existsSync(output) && !fs.statSync(output).isDirectory()) throw new UsageError(`The output ${output} is a file. Give a folder for the anonymised files.`);
  if (folder && isInside(output, folder)) throw new UsageError('The output folder is the input folder, or inside it. Choose a separate folder so the originals and the anonymised files never mix.');
  if (folder && isInside(folder, output)) throw new UsageError('The input folder is inside the output folder. Choose a separate output folder.');
  const keyFile = path.resolve(opts.keyFile || defaultKeyFile(opts.home));
  if (isInside(keyFile, output)) throw new UsageError('The key file would be inside the output folder. The key must never travel with the anonymised files: choose another --key-file or another output folder.');
  if (opts.mappingFile && isInside(opts.mappingFile, output)) throw new UsageError('The mapping file would be inside the output folder. It links pseudonyms back to real clients and must never be shared: choose another place for it.');
  for (const [what, file] of [['mapping file', opts.mappingFile], ['report', opts.report], ['key file', keyFile]]) {
    if (file && files.some((f) => samePath(f, file))) throw new UsageError(`The ${what} would overwrite an input file. Choose another name.`);
  }
  if (opts.mappingFile && (samePath(opts.mappingFile, keyFile) || (opts.report && samePath(opts.mappingFile, opts.report)))) throw new UsageError('The mapping file needs a name of its own.');
  if (opts.report && samePath(opts.report, keyFile)) throw new UsageError('The report needs a name of its own.');
  let headerRow = null;
  if (opts.headerRow !== undefined && opts.headerRow !== null) {
    headerRow = Number(opts.headerRow);
    if (!Number.isInteger(headerRow) || headerRow < 1) throw new UsageError('--header-row needs a row number such as 3.');
  }

  // A new key is only saved once everything has been read and checked, just before the first file is written.
  const { key, temporary } = loadKey(keyFile, { rotate: !!opts.newKey && !opts.dryRun, ephemeral: true });
  const created = !!temporary && !opts.dryRun;
  const ctx = createContext({ key, scale: !!opts.scale, overrides: opts.overrides, headerRow });

  // Read everything first: nothing is written unless every file could be read.
  const loaded = [];
  for (const file of files) {
    const type = /\.xlsx$/i.test(file) ? 'xlsx' : 'csv';
    try {
      const buffer = fs.readFileSync(file);
      if (type === 'xlsx') loaded.push({ file, type, sheets: await readXlsxSheets(buffer) });
      else {
        const { rows, format } = readCsvTable(buffer);
        loaded.push({ file, type, format, sheets: [{ name: '', rows }] });
      }
    } catch (err) {
      const failure = new Failure(`${path.basename(file)} could not be read${type === 'xlsx' ? ' as an Excel workbook (is it password-protected or an old .xls saved with a new name?)' : ' as CSV'}. Nothing was written.`);
      failure.cause = err;
      throw failure;
    }
  }

  // Pass 1 learns every name and number held in identifying columns; pass 2 replaces, also inside free text.
  const tables = loaded.flatMap((f) => f.sheets.map((sheet) => ({ sheet, plan: planRows(sheet.rows, ctx) })));
  for (const t of tables) transform(t.sheet.rows, t.plan, ctx);
  for (const t of tables) Object.assign(t.sheet, { result: transform(t.sheet.rows, t.plan, ctx) });

  const usedNames = new Set();
  const resultFiles = loaded.map((f, i) => {
    const inputName = path.basename(f.file);
    const ext = f.type;
    const stem = inputName.replace(/\.[^.]+$/, '');
    const identifying = treatText(stem.replace(/[_]+/g, ' '), ctx, {}) !== stem.replace(/[_]+/g, ' ');
    let outputName = opts.keepFileNames && !identifying ? inputName : `file-${i + 1}.${ext}`;
    for (let n = 2; usedNames.has(outputName.toLowerCase()); n++) outputName = `${outputName.replace(/\.[^.]+$/, '')}-${n}.${ext}`;
    usedNames.add(outputName.toLowerCase());
    const sheetNames = new Set();
    const sheets = f.sheets.map((sheet) => {
      const cleaned = f.type === 'xlsx' ? treatText(sheet.name, ctx, {}) : '';
      return { ...sheet, outputName: f.type === 'xlsx' ? sheetName(cleaned, sheetNames) : '', renamed: cleaned !== sheet.name };
    });
    return { ...f, inputName, outputName, renamed: !!opts.keepFileNames && identifying, sheets };
  });
  for (const f of resultFiles) {
    if (files.some((src) => samePath(src, path.join(output, f.outputName)))) throw new UsageError(`Writing ${f.outputName} would overwrite an input file. Choose a separate output folder.`);
  }

  if (!opts.dryRun) {
    if (created) saveKey(keyFile, key);
    fs.mkdirSync(output, { recursive: true });
    for (const f of resultFiles) {
      const bytes = f.type === 'xlsx'
        ? await writeXlsxSheets(f.sheets.map((s) => ({ name: s.outputName, state: s.state, rows: s.result.rows, formats: s.formats, widths: s.widths, merges: s.merges })))
        : writeCsvTable(f.sheets[0].result.rows, f.format);
      fs.writeFileSync(path.join(output, f.outputName), bytes);
    }
    if (opts.mappingFile) {
      const rows = [['kind', 'original', 'pseudonym'], ...[...ctx.mapping.values()].map((m) => [m.kind, m.original, m.pseudonym])];
      fs.mkdirSync(path.dirname(path.resolve(opts.mappingFile)), { recursive: true });
      fs.writeFileSync(opts.mappingFile, writeCsvTable(rows), { mode: 0o600 });
      try { fs.chmodSync(opts.mappingFile, 0o600); } catch { /* best effort */ }
    }
  }

  return {
    dryRun: !!opts.dryRun,
    scaled: !!opts.scale,
    keyFile,
    keyCreated: created,
    keyRotated: created && !!opts.newKey,
    output,
    mappingFile: !opts.dryRun && opts.mappingFile ? opts.mappingFile : null,
    files: resultFiles.map((f) => ({
      inputName: f.inputName, outputName: f.outputName, renamed: f.renamed, type: f.type,
      tables: f.sheets.map((s) => ({ outputName: s.outputName, renamed: s.renamed, report: s.result.report })),
    })),
    skipped,
    unusedOverrides: [...ctx.overrides.entries()].filter(([k]) => !ctx.overridesUsed.has(k)).map(([, v]) => v.heading),
    collisions: [...ctx.collisions],
    distinct: ctx.mapping.size,
  };
}

/** Run the command. Returns the exit code: 0 done, 1 wrong usage, 2 failure. */
export async function main(argv = process.argv.slice(2), io = {}) {
  const out = io.out || ((line) => console.log(line));
  const err = io.err || ((line) => console.error(line));
  let opts = { debug: argv.includes('--debug') };
  try {
    opts = parseArgs(argv);
    if (io.home) opts.home = io.home;
    if (opts.help) {
      out(USAGE);
      return 0;
    }
    if (opts.positional.length !== 2) throw new UsageError(opts.positional.length < 2 ? 'Give the input (a file or a folder) and then the output folder.' : 'Too many names given. Put a path that contains spaces inside double quotes.');
    if (opts.config) {
      const config = readConfig(opts.config);
      opts.overrides = Object.fromEntries(['id', 'name', 'keep', 'amount', 'quantity'].map((k) => [k, [...(config.overrides[k] || []), ...(opts.overrides[k] || [])]]));
      opts.scale = opts.scale || config.scale;
      opts.keepFileNames = opts.keepFileNames || config.keepFileNames;
      opts.headerRow = opts.headerRow ?? config.headerRow;
    }
    const result = await anonymiseFiles(opts);
    const lines = renderSummary(result);
    if (result.keyRotated) out(`A new key was made and saved in ${result.keyFile}. Pseudonyms from earlier runs can no longer be reproduced.`);
    else if (result.keyCreated) out(`A new secret key was made and saved in ${result.keyFile}. Keep it private and do not share it.`);
    for (const line of lines) out(line);
    if (!result.dryRun) out(`Output folder: ${path.resolve(result.output)}`);
    if (result.mappingFile) out(`Mapping saved in ${path.resolve(result.mappingFile)}. It links every pseudonym to the real value: NEVER share it.`);
    if (opts.report) {
      fs.mkdirSync(path.dirname(path.resolve(opts.report)), { recursive: true });
      fs.writeFileSync(opts.report, `${renderSummary(result, { showInputNames: false }).join('\n')}\n`);
      out(`Summary saved in ${path.resolve(opts.report)}.`);
    }
    return 0;
  } catch (error) {
    const usage = error instanceof UsageError;
    err(usage || error instanceof Failure ? error.message : `Something went wrong and nothing more was written: ${error.message}`);
    if (usage) err('Run with --help to see how to use this command.');
    if (opts.debug) err((error.cause || error).stack || String(error));
    else if (!usage) err('Run again with --debug for technical detail.');
    return usage ? 1 : 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().then((exitCode) => { process.exitCode = exitCode; });
}
