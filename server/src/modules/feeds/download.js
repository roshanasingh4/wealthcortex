// Optional daily download of the public feeds. Off unless the firm switches the `feeds_auto_download`
// parameter on and enables a source; manual upload always works. One request per source per attempt, one
// source at a time with a pause in between, at most one attempt an hour, and never a retry loop.
import { config } from '../../config.js';
import { many, pool, withTx } from '../../db.js';
import { rule } from '../../http.js';
import { getParam } from '../../lib/params.js';
import { requiresApproval } from '../imports/service.js';
import { getTemplate } from '../imports/templates/registry.js';
import { getConnector } from './registry.js';
import { commitRun, createRun } from './runs.js';
import { LIMITS } from './text.js';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
export const PAUSE_MS = 3000;
export const RETRY_AFTER_MS = 60 * 60 * 1000;
export const TIMEOUT_MS = 30000;

/**
 * How files are fetched. Under test this refuses outright, so that no test can reach the network by accident;
 * tests that exercise the downloader put a stand-in here or pass `fetchImpl`.
 */
export const transport = {
  fetch: config.isTest
    ? async () => {
      throw new Error('The network is not available in tests');
    }
    : (url, init) => globalThis.fetch(url, init),
};

/** Fill the date placeholders of an address: {YYYY} {MM} {DD} {YYYYMMDD} {DDMMYYYY} {DDMMYY} {MON} {DD-MON-YYYY}. */
export function expandUrl(template, isoDate) {
  const [y, m, d] = isoDate.split('-');
  const mon = MONTHS[Number(m) - 1];
  const values = { YYYY: y, YY: y.slice(2), MM: m, DD: d, YYYYMMDD: `${y}${m}${d}`, DDMMYYYY: `${d}${m}${y}`, DDMMYY: `${d}${m}${y.slice(2)}`, MON: mon, 'DD-MON-YYYY': `${d}-${mon}-${y}` };
  return String(template).replace(/\{([A-Z-]+)\}/g, (whole, name) => values[name] ?? whole);
}

/**
 * Why an address may not be fetched, or null. Only https, only a named public host: the downloader runs inside
 * the firm's network and must not be pointed at it.
 */
export function urlProblem(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return 'It is not a valid address.';
  }
  if (url.protocol !== 'https:') return 'Only https addresses are fetched.';
  if (url.username || url.password) return 'An address with a user name or password in it is not fetched.';
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[')) return 'Only named public hosts are fetched, not IP addresses or local names.';
  if (/(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/.test(host)) return 'Local and internal hosts are not fetched.';
  if (/\{[A-Z-]+\}/.test(value)) return 'It has a placeholder that is not known. Use {YYYY}, {MM}, {DD}, {YYYYMMDD}, {DDMMYYYY}, {DDMMYY} or {MON}.';
  return null;
}

/** Does a file of this feed wait for a checker? Feeds that save prices directly have no template and do not. */
const needsApproval = async (db, connector) => (connector.template ? requiresApproval(db, getTemplate(connector.template)) : false);

const localDate = (now) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
const minutesOf = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : 19 * 60 + 30;
};

async function fetchOne(source, date, { fetchImpl, userAgent }) {
  const url = expandUrl(source.url_template, date);
  const problem = urlProblem(url);
  if (problem) return { status: 'refused', message: problem, url };
  let res;
  try {
    // Redirects are not followed: an address that has moved is reported so that a person can correct it.
    res = await fetchImpl(url, { method: 'GET', redirect: 'manual', headers: { 'User-Agent': userAgent, Accept: '*/*' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    return { status: 'failed', message: err?.name === 'TimeoutError' ? 'The source did not answer in time.' : 'The source could not be reached.', url };
  }
  if (res.status === 404) return { status: 'not_published', message: 'Nothing is published for this date yet (a holiday, or the file is not out).', url };
  if (res.status >= 300 && res.status < 400) return { status: 'failed', message: 'The address has moved. Update it under feed sources.', url };
  if (res.status !== 200) return { status: 'failed', message: `The source answered ${res.status}.`, url };
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > LIMITS.fileBytes) return { status: 'failed', message: 'The file is larger than 25 MB.', url };
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > LIMITS.fileBytes) return { status: 'failed', message: 'The file is larger than 25 MB.', url };
  if (!buffer.length) return { status: 'failed', message: 'The source sent an empty file.', url };
  return { status: 'fetched', buffer, url };
}

/**
 * Fetch every enabled source that is due and store each file as a feed run.
 * options: { now, fetchImpl, pause(ms), force } (force: ignore the time of day and the hourly limit; a person asked).
 * -> { enabled, results: [{ feed_code, status, message, run_id }] }. Never throws for one source's failure.
 */
export async function runDownloads({ now = new Date(), fetchImpl = transport.fetch, pause = (ms) => new Promise((r) => setTimeout(r, ms)), force = false, user = null } = {}) {
  if ((await getParam(pool, 'feeds_auto_download', false)) !== true) return { enabled: false, results: [] };
  const after = minutesOf(await getParam(pool, 'feeds_download_after', '19:30'));
  if (!force && now.getHours() * 60 + now.getMinutes() < after) return { enabled: true, waiting: true, results: [] };
  const userAgent = String((await getParam(pool, 'feeds_download_user_agent', 'WealthCortex-feeds/1.0')) || 'WealthCortex-feeds/1.0').slice(0, 200);
  const date = localDate(now);
  const sources = await many(pool, 'select * from feed_source where enabled order by id');
  const results = [];
  let first = true;
  for (const source of sources) {
    const connector = getConnector(source.feed_code);
    if (!connector) continue;
    const done = source.last_business_date === date && ['loaded', 'already_loaded', 'preview'].includes(source.last_status);
    const recent = source.last_attempt_at && now.getTime() - new Date(source.last_attempt_at).getTime() < RETRY_AFTER_MS;
    if (!force && (done || recent)) continue;
    if (!first) await pause(PAUSE_MS);
    first = false;
    let outcome;
    try {
      const fetched = await fetchOne(source, date, { fetchImpl, userAgent });
      if (fetched.status !== 'fetched') outcome = { status: fetched.status, message: fetched.message };
      else {
        const name = decodeURIComponent(new URL(fetched.url).pathname.split('/').pop() || `${source.feed_code}.txt`);
        const { run, already_loaded: already } = await withTx((tx) => createRun(tx, { feed_code: source.feed_code, file_name: name, buffer: fetched.buffer, origin: 'download', source_url: fetched.url }, user));
        outcome = { status: already ? 'already_loaded' : 'preview', run_id: run.id, message: already ? 'The same file was fetched before.' : `${run.matched_rows} rows matched; waiting for someone to load it.` };
        if (!already && source.auto_commit && run.matched_rows > 0 && !run.error_rows && !(await needsApproval(pool, connector))) {
          const committed = await commitRun(run.id, {}, user);
          outcome = { status: 'loaded', run_id: run.id, message: `${committed.batch_posted_rows ?? committed.matched_rows} rows loaded.` };
        }
      }
    } catch (err) {
      // What the file was refused for (a layout that changed, say) is worth showing; anything else is not repeated.
      outcome = { status: 'failed', message: err?.status ? String(err.message).slice(0, 300) : 'The file could not be processed.' };
    }
    await pool.query('update feed_source set last_attempt_at = $2, last_business_date = $3, last_status = $4, last_message = $5, updated_at = now() where id = $1', [source.id, now, date, outcome.status, outcome.message || null]);
    results.push({ feed_code: source.feed_code, ...outcome });
  }
  if (results.length) {
    await pool.query(
      "insert into job_run (job, business_date, params, status, finished_at, summary) values ('feed_download', $1, $2::jsonb, $3, now(), $4::jsonb)",
      [date, JSON.stringify({ forced: force }), results.some((r) => r.status === 'failed' || r.status === 'refused') ? 'failed' : 'done', JSON.stringify({ results })],
    );
  }
  return { enabled: true, results };
}

/** What the settings screen shows. (pool ok) */
export async function downloadSettings(db) {
  return {
    auto_download: (await getParam(db, 'feeds_auto_download', false)) === true,
    download_after: await getParam(db, 'feeds_download_after', '19:30'),
    sources: (await many(db, 'select id, feed_code, url_template, enabled, auto_commit, last_attempt_at, last_business_date, last_status, last_message from feed_source order by id'))
      .map((s) => ({ ...s, feed_name: getConnector(s.feed_code)?.name || s.feed_code })),
  };
}

/** A person asked for the downloads now. Refused while the firm has them switched off. */
export async function downloadNow(user, options = {}) {
  if ((await getParam(pool, 'feeds_auto_download', false)) !== true) {
    throw rule('Downloading from public sources is switched off for this firm. An administrator can switch it on under Parameters (Feeds); until then, upload the files.');
  }
  return runDownloads({ ...options, force: true, user });
}

let timer = null;
/** Check every quarter of an hour whether a download is due. Started by the module outside tests. */
export function startScheduler({ intervalMs = 15 * 60 * 1000, log = () => {} } = {}) {
  if (timer) return timer;
  timer = setInterval(() => {
    runDownloads().catch((err) => log(`feed download failed: ${err?.message || err}`));
  }, intervalMs);
  timer.unref?.();
  return timer;
}

export function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** The feed_source resource's beforeSave. */
export async function validateSource(db, data, { existing } = {}) {
  const code = data.feed_code ?? existing?.feed_code;
  const connector = getConnector(code);
  if (!connector) throw rule(`There is no feed called "${code}".`);
  const template = data.url_template ?? existing?.url_template;
  const problem = urlProblem(expandUrl(template, '2026-01-05'));
  if (problem) throw rule(`This address cannot be used. ${problem}`, [{ path: 'url_template', message: problem }]);
  if ((data.auto_commit ?? existing?.auto_commit) && (await needsApproval(db, connector))) {
    throw rule('Files of this feed need a checker\'s approval, so they cannot be loaded without a person.', [{ path: 'auto_commit', message: 'Not available for this feed' }]);
  }
}
