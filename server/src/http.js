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

// eslint-disable-next-line no-unused-vars
export function errorMiddleware(err, req, res, next) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  }
  const mapped = err && PG_ERRORS[err.code];
  if (mapped) {
    const [status, code, message] = mapped;
    return res.status(status).json({ error: { code, message, details: err.detail ? [{ path: err.column || err.constraint || '', message: err.detail }] : undefined } });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'validation', message: 'Request body is not valid JSON' } });
  }
  if (!process.env.VITEST) console.error(err);
  else console.error(err?.stack || err);
  res.status(500).json({ error: { code: 'internal', message: 'Something went wrong on the server' } });
}
