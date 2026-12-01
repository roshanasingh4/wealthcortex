export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message, details) => new HttpError(400, 'validation', message, details);
export const notFound = (what = 'Record') => new HttpError(404, 'not_found', `${what} not found`);
export const forbidden = (message = 'You do not have permission to do this') => new HttpError(403, 'forbidden', message);
export const conflict = (message) => new HttpError(409, 'conflict', message);
export const rule = (message, details) => new HttpError(422, 'business_rule', message, details);

/** Wrap an async route handler so thrown errors reach the error middleware. */
export const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Parse with a zod schema, throwing a 400 with field details on failure. */
export function validate(schema, data) {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  const details = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  throw badRequest('Some fields are not valid', details);
}

const PG_ERRORS = {
  23505: [409, 'conflict', 'A record with the same unique value already exists'],
  23503: [409, 'conflict', 'This record is referenced by, or refers to, another record'],
  23502: [400, 'validation', 'A required value is missing'],
  23514: [400, 'validation', 'A value is outside the allowed set'],
  '22P02': [400, 'validation', 'A value has the wrong format'],
  22007: [400, 'validation', 'A date has the wrong format'],
  22003: [400, 'validation', 'A number is out of range'],
};

// "Key (code, firm_id)=(X, 1) already exists." -> ['code', 'firm_id']. Only the column names are read: the values
// in a PostgreSQL error detail can come from rows the caller is not allowed to see, so they never leave the server.
function columnsOf(err) {
  if (err.column) return [err.column];
  const m = /^Key \(([^)]+)\)=/.exec(err.detail || '');
  if (!m || /[("']/.test(m[1])) return []; // an expression index: nothing safe to name
  return m[1].split(',').map((c) => c.trim()).filter((c) => /^[a-z_][a-z0-9_]*$/i.test(c));
}

const FIELD_MESSAGE = { 23505: 'Already in use', 23503: 'Refers to, or is used by, another record', 23502: 'Required', 23514: 'Not an allowed value' };

/**
 * The HttpError a PostgreSQL constraint or format error maps to, or null for any other error.
 * The response names the field(s) involved but never repeats PostgreSQL's own message or detail.
 */
export function fromPgError(err) {
  const mapped = err && PG_ERRORS[err.code];
  if (!mapped) return null;
  const [status, code, message] = mapped;
  const fieldMessage = FIELD_MESSAGE[err.code];
  const details = fieldMessage ? columnsOf(err).map((path) => ({ path, message: fieldMessage })) : [];
  return new HttpError(status, code, message, details.length ? details : undefined);
}

// Errors raised by the body parsers and by multer, as [status, code, message].
const PARSER_ERRORS = {
  'entity.parse.failed': [400, 'validation', 'Request body is not valid JSON'],
  'entity.too.large': [413, 'too_large', 'The request is too large'],
  'entity.verify.failed': [400, 'validation', 'Request body could not be read'],
  'request.aborted': [400, 'validation', 'The request was cut short'],
  'request.size.invalid': [400, 'validation', 'The request size does not match its content'],
  'encoding.unsupported': [415, 'validation', 'This content encoding is not supported'],
  'charset.unsupported': [415, 'validation', 'This character set is not supported'],
  'parameters.too.many': [413, 'too_large', 'The request has too many parameters'],
};
const MULTER_ERRORS = {
  LIMIT_FILE_SIZE: [413, 'too_large', 'The file is too large'],
  LIMIT_FILE_COUNT: [400, 'validation', 'Send one file at a time'],
  LIMIT_UNEXPECTED_FILE: [400, 'validation', 'Unexpected file field'],
  LIMIT_PART_COUNT: [400, 'validation', 'The upload has too many parts'],
  LIMIT_FIELD_KEY: [400, 'validation', 'A field name in the upload is too long'],
  LIMIT_FIELD_VALUE: [413, 'too_large', 'A field in the upload is too long'],
  LIMIT_FIELD_COUNT: [400, 'validation', 'The upload has too many fields'],
};

let onDenied = null;
/** Called with (req, error) for every 403 sent to a signed-in user (lib/security.js records it). */
export function setDeniedHandler(fn) {
  onDenied = fn;
}

// eslint-disable-next-line no-unused-vars
export function errorMiddleware(err, req, res, next) {
  if (res.headersSent) return res.destroy();
  const known = err instanceof HttpError ? err : fromPgError(err);
  if (known) {
    if (known.status === 403 && onDenied) onDenied(req, known);
    if (known.status === 429 && known.retryAfter) res.set('Retry-After', String(known.retryAfter));
    return res.status(known.status).json({ error: { code: known.code, message: known.message, details: known.details } });
  }
  const parser = (err && PARSER_ERRORS[err.type]) || (err && err.name === 'MulterError' && MULTER_ERRORS[err.code]);
  if (parser) return res.status(parser[0]).json({ error: { code: parser[1], message: parser[2] } });
  if (err && err.code === '57014') {
    return res.status(503).json({ error: { code: 'timeout', message: 'This took too long and was stopped. Narrow the request and try again' } });
  }
  // Anything else is a bug or an outage. Log it on the server; the caller learns nothing about it.
  console.error(err?.stack || err);
  res.status(500).json({ error: { code: 'internal', message: 'Something went wrong on the server' } });
}
