// Layout profiles (a firm's own description of a custodian's file) and the optional download of public feeds.
// No test here touches the network: the downloader is given a stand-in for fetch.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { insert, query } from '../../db.js';
import { loginAs, makeAccount, makeCustodian, makeSecurity, resetDb, seedBasics } from '../../../test/helpers.js';
import { expandUrl, runDownloads, transport, urlProblem } from './download.js';
import { fixture, itemsOf, uploadFeed } from './testkit.js';

const db = { query };
let ops; let admin; let account; let alpha;

const rows = async (sql, params) => (await query(sql, params)).rows;
const setParam = (key, value) => query('update parameter set value = $2 where key = $1', [key, value]);

beforeAll(async () => {
  await resetDb();
  await query('delete from feed_alias');
  await query("update feed_source set enabled = false, auto_commit = false, last_attempt_at = null, last_business_date = null, last_status = null, last_message = null");
  await setParam('feeds_auto_download', 'false');
  await seedBasics();
  ops = await loginAs('operations');
  admin = await loginAs('admin');
  account = await makeAccount({ code: 'ACCUST1' });
  const custodian = await makeCustodian();
  await insert(db, 'account_custody', { account_id: account.id, custodian_id: custodian.id, client_id: '1200000000012345' });
  alpha = await makeSecurity({ code: 'ALPHAIND', name: 'Alpha Industries', isin: 'INE000X01015' });
  await makeSecurity({ code: 'BETACHEM', name: 'Beta Chemicals', isin: 'INE000Y01013' });
});

afterAll(async () => {
  await query("update feed_source set enabled = false, auto_commit = false, last_attempt_at = null, last_business_date = null, last_status = null, last_message = null");
  await setParam('feeds_auto_download', 'false');
});

describe('layout profiles', () => {
  let profile;
  const body = {
    name: 'Sample Custody holdings', source_name: 'Sample Custody Services', template_code: 'custodian_holdings',
    settings: { skip_lines: 4, delimiter: ';', date_order: 'MDY' },
    mapping: { 'Client Id': 'account', 'ISIN Code': 'security', 'Free Qty': 'quantity', 'Stmt Dt': 'as_of' },
  };

  it('checks a profile when it is saved', async () => {
    expect((await ops.post('/api/feed-profiles', { ...body, template_code: 'no_such_template' })).status).toBe(400);
    const unknown = await ops.post('/api/feed-profiles', { ...body, mapping: { ...body.mapping, Instrument: 'colour' } });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.message).toBe('The template "Custodian holdings statement" has no field called "colour"');
    const incomplete = await ops.post('/api/feed-profiles', { ...body, mapping: { 'Client Id': 'account', 'ISIN Code': 'security' } });
    expect(incomplete.status).toBe(400);
    expect(incomplete.body.error.message).toMatch(/does not say where "Quantity", "As-of date" come from/);
    expect((await ops.post('/api/feed-profiles', { ...body, settings: { skip_lines: -1 } })).status).toBe(400);
    expect((await ops.post('/api/feed-profiles', { ...body, settings: { delimiter: '#' } })).status).toBe(400);

    const made = await ops.post('/api/feed-profiles', body);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    profile = made.body;
    expect(profile.settings).toEqual({ skip_lines: 4, delimiter: ';', date_order: 'MDY' });
    expect((await (await loginAs('viewer')).post('/api/feed-profiles', { ...body, name: 'Another' })).status).toBe(403);
  });

  it('reads a custodian file with it: preamble skipped, headings mapped, month-first dates understood', async () => {
    const res = await uploadFeed(ops, null, fixture('custodian_holdings_sample.csv'), { profileId: profile.id, fileName: 'holdings-2026-03-31.csv' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ feed_code: 'profile', profile_id: profile.id, feed_name: 'Profile: Sample Custody holdings', kind: 'profile', template_code: 'custodian_holdings', total_rows: 3, matched_rows: 3 });
    expect(res.body.summary.sample[0]).toEqual({ 'Account code or custody client ID': '1200000000012345', 'Security ISIN or code': 'INE000X01015', Quantity: '250', 'As-of date': '31/03/2026', Line: '6' });
    // The import's own validation is part of the preview: the third line names a client id nobody here has.
    expect(res.body.summary.validation).toMatchObject({ valid_rows: 2, error_rows: 1 });
    expect(res.body.summary.validation.first_errors).toEqual([{ line: 8, messages: ['Account code or custody client ID: Unknown account or custody client id "1200000000099999"'] }]);
    expect(await rows('select id from import_batch')).toEqual([]);

    const again = await uploadFeed(ops, null, fixture('custodian_holdings_sample.csv'), { profileId: profile.id });
    expect(again.status).toBe(200);
    expect(again.body.already_loaded).toBe(true);

    const committed = await ops.post(`/api/feeds/runs/${res.body.id}/commit`, {});
    expect(committed.status, JSON.stringify(committed.body)).toBe(200);
    // A statement is never posted: the batch waits, validated, for a reconciliation; the unknown row is there to correct.
    expect(committed.body).toMatchObject({ status: 'committed', batch_status: 'validated', batch_valid_rows: 2, batch_error_rows: 1 });
    const stored = await rows('select row_no, status, parsed from import_row where batch_id = $1 order by row_no', [committed.body.batch_id]);
    expect(stored.map((r) => [r.status, r.parsed.quantity, r.parsed.as_of])).toEqual([['valid', '250', '2026-03-31'], ['valid', '1000', '2026-03-31'], ['error', '75', '2026-03-31']]);
    expect(stored[0].parsed).toMatchObject({ account_id: account.id, security_id: alpha.id });

    // The reconciliation module takes it from there.
    const recon = await ops.post('/api/recon/runs', { kind: 'holdings', batch_id: committed.body.batch_id });
    expect(recon.status, JSON.stringify(recon.body)).toBe(201);
  });

  it('says what is wrong when a file does not fit the profile', async () => {
    const other = await uploadFeed(ops, null, 'Other Custody\nHoldings\n\n\nClient;ISIN;Qty\n1;INE000X01015;5\n', { profileId: profile.id });
    expect(other.status).toBe(400);
    expect(other.body.error.message).toBe('This file does not have the headings "Client Id", "ISIN Code", "Free Qty", "Stmt Dt" that the profile "Sample Custody holdings" expects on line 5. '
      + 'The headings found are: Client, ISIN, Qty. Check that this is a file from Sample Custody Services, or change the profile.');
    expect((await uploadFeed(ops, null, 'a\n', { profileId: 987654 })).status).toBe(400);
  });

  it('fills fixed values and translates codes', async () => {
    const made = await ops.post('/api/feed-profiles', {
      name: 'Sample Custody transactions', template_code: 'custodian_transactions',
      mapping: { Client: 'account', ISIN: 'security', 'Trade Dt': 'trade_date', Side: 'type', Units: 'quantity', 'Txn Ref': 'reference' },
      translations: { type: { P: 'BUY', S: 'SELL' } },
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const file = 'Client,ISIN,Trade Dt,Side,Units,Txn Ref\n1200000000012345,INE000X01015,2026-03-30,p,100,T-1\n1200000000012345,INE000Y01013,2026-03-30,S,40,T-2\n';
    const res = await uploadFeed(ops, null, file, { profileId: made.body.id });
    expect(res.body.summary.sample.map((s) => [s.Type, s.Quantity, s.Reference, s.Line])).toEqual([['BUY', '100', 'T-1', '2'], ['SELL', '40', 'T-2', '3']]);
    expect(res.body.summary.validation).toMatchObject({ valid_rows: 2, error_rows: 0 });
    await ops.post(`/api/feeds/runs/${res.body.id}/discard`);

    await ops.put(`/api/feed-profiles/${made.body.id}`, { active: false });
    const off = await uploadFeed(ops, null, file, { profileId: made.body.id });
    expect(off.status).toBe(422);
    expect(off.body.error.message).toBe('The layout profile "Sample Custody transactions" is switched off.');
  });
});

describe('downloading public feeds', () => {
  const response = (status, body = Buffer.alloc(0)) => ({ status, headers: { get: () => null }, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) });
  const evening = new Date(2026, 11, 4, 20, 0, 0);
  const noPause = async () => {};

  it('builds addresses from a date and refuses ones it must not fetch', () => {
    expect(expandUrl('https://example.org/cm/BhavCopy_NSE_CM_0_0_0_{YYYYMMDD}_F_0000.csv.zip', '2026-12-04')).toBe('https://example.org/cm/BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv.zip');
    expect(expandUrl('https://example.org/{YYYY}/{MON}/cm{DD}{MON}{YYYY}bhav.csv.zip', '2024-07-05')).toBe('https://example.org/2024/JUL/cm05JUL2024bhav.csv.zip');
    expect(expandUrl('https://example.org/EQ{DDMMYY}.zip', '2024-07-05')).toBe('https://example.org/EQ050724.zip');
    expect(urlProblem('https://example.org/file.csv')).toBeNull();
    for (const bad of ['http://example.org/a.csv', 'https://localhost/a.csv', 'https://10.0.0.5/a.csv', 'https://[::1]/a.csv', 'https://intranet/a.csv', 'https://files.internal/a.csv',
      'https://user:secret@example.org/a.csv', 'file:///etc/passwd', 'not an address', 'https://example.org/{WHEN}.csv']) {
      expect(urlProblem(bad), bad).toBeTypeOf('string');
    }
  });

  it('cannot reach the network from a test unless a stand-in is given', async () => {
    await expect(transport.fetch('https://example.org/')).rejects.toThrow('The network is not available in tests');
  });

  it('is off by default: nothing is fetched, by the timer or by a person', async () => {
    const fetchImpl = vi.fn();
    await query("update feed_source set enabled = true where feed_code = 'nse_cm_bhavcopy'");
    expect(await runDownloads({ now: evening, fetchImpl, pause: noPause })).toEqual({ enabled: false, results: [] });
    const asked = await ops.post('/api/feeds/download/run');
    expect(asked.status).toBe(422);
    expect(asked.body.error.message).toMatch(/switched off for this firm/);
    expect(fetchImpl).not.toHaveBeenCalled();
    const settings = await ops.get('/api/feeds/download');
    expect(settings.body.auto_download).toBe(false);
    expect(settings.body.sources.find((s) => s.feed_code === 'amfi_nav')).toMatchObject({ enabled: false, auto_commit: false, feed_name: 'AMFI daily NAV' });
  });

  it('when switched on, fetches each enabled source once, politely, and stores the file as a preview', async () => {
    await setParam('feeds_auto_download', 'true');
    await query("update feed_source set enabled = (feed_code in ('nse_cm_bhavcopy', 'bse_cm_bhavcopy'))");
    const fetchImpl = vi.fn(async (url) => (url.includes('NSE_CM') ? response(200, fixture('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv')) : response(404)));
    const pause = vi.fn(async () => {});

    // Before the configured time of day nothing happens.
    expect(await runDownloads({ now: new Date(2026, 11, 4, 9, 0, 0), fetchImpl, pause })).toMatchObject({ enabled: true, waiting: true, results: [] });
    expect(fetchImpl).not.toHaveBeenCalled();

    const out = await runDownloads({ now: evening, fetchImpl, pause });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv.zip');
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'WealthCortex-feeds/1.0' } });
    expect(pause).toHaveBeenCalledTimes(1); // between the two sources
    expect(out.results.map((r) => [r.feed_code, r.status])).toEqual([['nse_cm_bhavcopy', 'preview'], ['bse_cm_bhavcopy', 'not_published']]);
    const [run] = await rows("select feed_code, origin, source_url, file_name, status, matched_rows, uploaded_by from feed_run where origin = 'download'");
    expect(run).toEqual({ feed_code: 'nse_cm_bhavcopy', origin: 'download', source_url: url, file_name: 'BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv.zip', status: 'preview', matched_rows: 2, uploaded_by: null });
    expect((await rows("select status, summary from job_run where job = 'feed_download'"))[0].status).toBe('done');

    // A quarter of an hour later: the one that is in is left alone, and the other is not asked again within the hour.
    await runDownloads({ now: new Date(2026, 11, 4, 20, 15, 0), fetchImpl, pause });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await runDownloads({ now: new Date(2026, 11, 4, 21, 5, 0), fetchImpl, pause });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl.mock.calls[2][0]).toMatch(/BSE_CM/);
  });

  it('loads a price file by itself only where the source says so, and never repeats a file', async () => {
    await query("delete from feed_run where origin = 'download'");
    await query("update feed_source set enabled = (feed_code = 'nse_cm_bhavcopy'), auto_commit = (feed_code = 'nse_cm_bhavcopy'), last_attempt_at = null, last_business_date = null, last_status = null");
    const fetchImpl = vi.fn(async () => response(200, fixture('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv')));
    const out = await runDownloads({ now: evening, fetchImpl, pause: noPause });
    expect(out.results).toEqual([expect.objectContaining({ feed_code: 'nse_cm_bhavcopy', status: 'loaded' })]);
    expect(await rows('select date, source, close from price where security_id = $1', [alpha.id])).toEqual([{ date: '2026-12-04', source: 'nse', close: '251.400000' }]);
    const [run] = await rows("select id, status, unmatched_rows from feed_run where origin = 'download'");
    expect(run).toMatchObject({ status: 'committed', unmatched_rows: 6 });
    // What the file had that the master does not is on record for whoever looks at the run.
    expect((await itemsOf(ops, run.id, 'unmatched')).length).toBe(5);

    // A person asks again the same evening: the same bytes come back and are recognised.
    const original = transport.fetch;
    transport.fetch = fetchImpl;
    let asked;
    try {
      asked = await ops.post('/api/feeds/download/run');
    } finally {
      transport.fetch = original;
    }
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(asked.body.results).toEqual([expect.objectContaining({ feed_code: 'nse_cm_bhavcopy', status: 'already_loaded', run_id: run.id })]);
    expect((await rows("select count(*)::int as n from feed_run where origin = 'download'"))[0].n).toBe(1);
  });

  it('reports a source that moved, failed or changed its layout without retrying in a loop', async () => {
    await query("update feed_source set auto_commit = false, last_attempt_at = null, last_business_date = null, last_status = null where feed_code = 'nse_cm_bhavcopy'");
    for (const [reply, message] of [
      [response(302), 'The address has moved. Update it under feed sources.'],
      [response(503), 'The source answered 503.'],
      [response(200, Buffer.from('<html>Access Denied</html>')), /^This file is not an NSE equity bhavcopy/],
    ]) {
      const fetchImpl = vi.fn(async () => reply);
      const out = await runDownloads({ now: evening, fetchImpl, pause: noPause, force: true });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(out.results[0].status).toBe('failed');
      expect(out.results[0].message).toMatch(message);
    }
    const down = vi.fn(async () => { throw new Error('getaddrinfo ENOTFOUND'); });
    expect((await runDownloads({ now: evening, fetchImpl: down, pause: noPause, force: true })).results[0]).toMatchObject({ status: 'failed', message: 'The source could not be reached.' });
    expect((await rows("select last_status, last_message from feed_source where feed_code = 'nse_cm_bhavcopy'"))[0]).toEqual({ last_status: 'failed', last_message: 'The source could not be reached.' });
  });

  it('lets only an administrator change where files come from, and checks the address', async () => {
    const [source] = await rows("select id from feed_source where feed_code = 'amfi_nav'");
    expect((await ops.put(`/api/feed-sources/${source.id}`, { enabled: true })).status).toBe(403);
    const bad = await admin.put(`/api/feed-sources/${source.id}`, { url_template: 'http://10.0.0.5/NAVAll.txt' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details).toEqual([{ path: 'url_template', message: 'Only https addresses are fetched.' }]);
    const [cams] = await rows("select id from feed_source where feed_code = 'nse_fo_bhavcopy'");
    expect((await admin.put(`/api/feed-sources/${cams.id}`, { auto_commit: true })).status).toBe(200);
    await admin.put(`/api/feed-sources/${cams.id}`, { auto_commit: false });
    const made = await admin.post('/api/feed-sources', { feed_code: 'cams_transactions', url_template: 'https://example.org/wbr2.csv', auto_commit: true });
    expect(made.status).toBe(422);
    expect(made.body.error.message).toMatch(/need a checker's approval/);
  });
});
