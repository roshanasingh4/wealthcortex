// Where to send someone after signing in again, or after a form is saved: only ever a
// path inside this app. Anything that could leave the origin is refused: absolute URLs,
// protocol-relative ones ("//host"), backslashes (which browsers read as slashes), and
// the same things hidden behind one or more rounds of percent-encoding.

const MAX_DECODE_ROUNDS = 4;

function looksUnsafe(text) {
  if (typeof text !== 'string' || !text) return true;
  if (text[0] !== '/') return true; // must be an absolute path; this also rules out "https:", "javascript:" and the like
  if (text.startsWith('//')) return true;
  if (text.includes('\\')) return true;
  // Tabs and newlines are stripped by URL parsers, which can turn "/\t/host" into "//host".
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(text)) return true;
  // A second slash straight after dot segments also climbs to "//host" once resolved.
  if (/^\/(\.{1,2}\/)*\//.test(text)) return true;
  return false;
}

/**
 * `raw` if it is a safe in-app path (with its query and hash), otherwise `fallback`.
 *
 *   safeReturnPath('/clients/accounts/4?tab=fees')   '/clients/accounts/4?tab=fees'
 *   safeReturnPath('https://example.com')            '/'
 *   safeReturnPath('//example.com')                  '/'
 *   safeReturnPath('/%5Cexample.com')                '/'
 */
export function safeReturnPath(raw, fallback = '/') {
  if (typeof raw !== 'string' || raw.length > 2000) return fallback;
  let text = raw;
  for (let round = 0; round <= MAX_DECODE_ROUNDS; round += 1) {
    if (looksUnsafe(text)) return fallback;
    let decoded;
    try {
      decoded = decodeURIComponent(text);
    } catch {
      // Malformed escapes: judge the path part alone, which is all the router will see.
      return /%(?![0-9a-fA-F]{2})/.test(text.split(/[?#]/)[0]) ? fallback : raw;
    }
    if (decoded === text) break;
    if (round === MAX_DECODE_ROUNDS) return fallback; // still unfolding: not a link this app made
    text = decoded;
  }
  // The last word goes to the URL parser itself.
  try {
    const base = 'http://wc.invalid';
    const url = new URL(raw, base);
    if (url.origin !== base) return fallback;
    if (url.pathname.startsWith('//')) return fallback;
  } catch {
    return fallback;
  }
  if (raw === '/login' || raw.startsWith('/login?') || raw.startsWith('/login#')) return fallback;
  return raw;
}

/** `/login`, or `/login?return_to=…` when `path` is a safe in-app path other than home. */
export function loginPath(path) {
  const safe = safeReturnPath(path, '/');
  return safe === '/' ? '/login' : `/login?return_to=${encodeURIComponent(safe)}`;
}
