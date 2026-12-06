// Feeds end to end through the routes: preview, unmatched rows and their resolution, commit into the import
// pipeline, idempotency and the audit trail. Fixtures are invented rows in the published layouts.
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, makeAccount, makeCustodian, makeSecurity, resetDb, seedBasics } from '../../../test/helpers.js';
import { removeBatch } from '../imports/testkit.js';
import { fixture, fixtureWith, itemsOf, uploadFeed, zipOf } from './testkit.js';

const db = { query };
let base; let ops; let checker; let admin;
let alpha; let reliance;

const rows = async (sql, params) => (await query(sql, params)).rows;
const pricesOf = (securityId) => rows('select date, source, close, settle from price where security_id = $1 order by date, source', [securityId]);

/** Take a batch that needs approval through approve (by the checker) and post. */
async function approveAndPost(batchId) {
  const approved = await checker.post(`/api/imports/batches/${batchId}/approve`);
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  const posted = await ops.post(`/api/imports/batches/${batchId}/post`);
  expect(posted.status, JSON.stringify(posted.body)).toBe(200);
  return posted.body;
}

beforeAll(async () => {
  await resetDb();
  await query('delete from feed_alias');
  await query("delete from feed_txn_type_map where description like 'Added while loading%'");
  base = await seedBasics();
  ops = await loginAs('operations');
  checker = await loginAs('checker');
  admin = await api();
  alpha = await makeSecurity({ code: 'ALPHAIND', name: 'Alpha Industries', isin: 'INE000X01015' });
  // Held under the firm's own code: only the ISIN ties it to the exchange files.
  reliance = await makeSecurity({ code: 'RIL', name: 'Reliance Industries', isin: 'INE002A01018' });
});

describe('connectors', () => {
  it('lists every feed with its layouts and how each was verified', async () => {
    const res = await ops.get('/api/feeds/connectors');
    expect(res.status).toBe(200);
    expect(res.body.connectors.map((c) => c.code)).toEqual([
      'nse_cm_bhavcopy', 'bse_cm_bhavcopy', 'amfi_nav', 'nse_fo_bhavcopy', 'nse_listed_securities', 'bse_listed_securities', 'amfi_scheme_master', 'nse_corporate_actions',
      'cams_transactions', 'kfintech_transactions',
    ]);
    for (const c of res.body.connectors) for (const l of c.layouts) expect(l.verified, `${c.code} ${l.id}`).toMatch(/^(Checked against|Not checked|Built from)/);
    expect(res.body.templates.find((t) => t.code === 'custodian_holdings').columns.map((c) => c.key)).toContain('quantity');
  });
});

describe('NSE equity bhavcopy', () => {
  let runId;

  it('previews a file: what matched, what did not, and what the import will make of it', async () => {
    const res = await uploadFeed(ops, 'nse_cm_bhavcopy', fixture('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv'), { fileName: 'BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    runId = res.body.id;
    expect(res.body).toMatchObject({
      feed_code: 'nse_cm_bhavcopy', feed_name: 'NSE equity bhavcopy', status: 'preview', layout: 'udiff', already_loaded: false, origin: 'upload',
      total_rows: 8, matched_rows: 2, unmatched_rows: 6, error_rows: 0, date_from: '2026-12-04', date_to: '2026-12-04', template_code: 'prices', has_file: true,
    });
    expect(res.body.file_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.body.summary.validation).toMatchObject({ valid_rows: 2, error_rows: 0 });
    expect(res.body.summary.sample).toEqual([
      { 'Security code': 'RIL', Date: '2026-12-04', Close: '1508.35', Source: 'nse', Line: '2' },
      { 'Security code': 'ALPHAIND', Date: '2026-12-04', Close: '251.4', Source: 'nse', Line: '6' },
    ]);
    // Nothing reached the books, and nothing was left behind by the validation.
    expect(await pricesOf(alpha.id)).toEqual([]);
    expect(await rows('select id from import_batch')).toEqual([]);

    // Every instrument the file has and the master does not is listed; INFY is on two lines (two series).
    const unmatched = await itemsOf(ops, runId, 'unmatched');
    expect(unmatched.map((i) => [i.line_no, i.key, i.occurrences])).toEqual([
      [3, 'isin:INE467B01029', 1], [4, 'isin:INE009A01021', 2], [7, 'isin:INE000Y01013', 1], [8, 'isin:IN0020990017', 1], [9, 'isin:IN0020990025', 1],
    ]);
    expect(unmatched[0]).toMatchObject({ kind: 'instrument', label: 'TCS (EQ) TATA CONSULTANCY SERV LT', message: 'Not in the security master.', data: { close: '4021.75', draft: { code: 'TCS', security_subtype: 'EQ_LISTED' } } });
    expect(unmatched[4].data.cannot_add).toMatch(/debt instrument/);
  });

  it('says "already loaded" for the same file again, and stores nothing new', async () => {
    const again = await uploadFeed(ops, 'nse_cm_bhavcopy', fixture('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv'), { fileName: 'copy-of-the-same.csv' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: runId, already_loaded: true });
    // The same file inside a zip is a different file to a hash, but its prices are the same rows: see the commit below.
    expect((await rows('select count(*)::int as n from feed_run'))[0].n).toBe(1);
  });

  it('links an unmatched instrument to a security, for this file and every later one', async () => {
    const tcs = await makeSecurity({ code: 'TATACS', name: 'Tata Consultancy Services' });
    const [item] = await itemsOf(ops, runId, 'unmatched');
    const bad = await ops.post(`/api/feeds/runs/${runId}/resolve`, { resolutions: [{ item_id: item.id, action: 'map', security_id: 987654 }] });
    expect(bad.status).toBe(400);
    const res = await ops.post(`/api/feeds/runs/${runId}/resolve`, { resolutions: [{ item_id: item.id, action: 'map', security_id: tcs.id }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ matched_rows: 3, unmatched_rows: 5 });
    const aliases = (await ops.get('/api/feeds/aliases')).body.rows;
    expect(aliases).toHaveLength(1);
    expect(aliases[0]).toMatchObject({ kind: 'instrument', scheme: 'isin', value: 'INE467B01029', action: 'map', security_code: 'TATACS' });
  });

  it('adds unmatched instruments to the security master through a batch a checker approves', async () => {
    const unmatched = await itemsOf(ops, runId, 'unmatched');
    const beta = unmatched.find((i) => i.key === 'isin:INE000Y01013');
    const gsec = unmatched.find((i) => i.key === 'isin:IN0020990025');
    const refused = await ops.post(`/api/feeds/runs/${runId}/add-securities`, { item_ids: [beta.id, gsec.id] });
    expect(refused.status).toBe(422);
    expect(refused.body.error.message).toMatch(/cannot be added from this file.*debt instrument/);

    const res = await ops.post(`/api/feeds/runs/${runId}/add-securities`, { item_ids: [beta.id] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'pending_approval', rows: 1, error_rows: 0 });
    // Not a security yet: the person who asked for it cannot approve it.
    expect(await rows("select id from security where code = 'BETACHEM'")).toEqual([]);
    expect((await ops.post(`/api/imports/batches/${res.body.batch_id}/approve`)).status).toBe(403);
    await approveAndPost(res.body.batch_id);
    const [created] = await rows("select code, name, isin, approval_status from security where code = 'BETACHEM'");
    expect(created).toEqual({ code: 'BETACHEM', name: 'BETA CHEMICALS LIMITED', isin: 'INE000Y01013', approval_status: 'approved' });

    const refreshed = await ops.post(`/api/feeds/runs/${runId}/refresh`);
    expect(refreshed.body).toMatchObject({ matched_rows: 4, unmatched_rows: 4 });
  });

  it('sets an instrument aside, which is recorded and not counted as unmatched again', async () => {
    const sgb = (await itemsOf(ops, runId, 'unmatched')).find((i) => i.key === 'isin:IN0020990017');
    const res = await ops.post(`/api/feeds/runs/${runId}/resolve`, { resolutions: [{ item_id: sgb.id, action: 'ignore' }] });
    expect(res.body).toMatchObject({ matched_rows: 4, unmatched_rows: 3, ignored_rows: 1 });
    expect((await itemsOf(ops, runId, 'ignored')).map((i) => i.key)).toEqual(['isin:IN0020990017']);
  });

  it('commits: prices are posted through an import batch, and what was not loaded stays on record', async () => {
    const res = await ops.post(`/api/feeds/runs/${runId}/commit`, {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'committed', batch_status: 'posted', batch_posted_rows: 4, matched_rows: 4, unmatched_rows: 3, ignored_rows: 1, has_file: false, committed_by: ops.user.id });
    expect(await pricesOf(alpha.id)).toEqual([{ date: '2026-12-04', source: 'nse', close: '251.400000', settle: null }]);
    expect(await pricesOf(reliance.id)).toEqual([{ date: '2026-12-04', source: 'nse', close: '1508.350000', settle: null }]);
    const [batch] = await rows('select template_code, status, uploaded_by, file_name from import_batch where id = $1', [res.body.batch_id]);
    expect(batch).toEqual({ template_code: 'prices', status: 'posted', uploaded_by: ops.user.id, file_name: `feed-${runId}-BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv` });
    // The unmatched instruments are still listed after the commit, and can be downloaded.
    expect((await itemsOf(ops, runId, 'unmatched')).map((i) => i.key)).toEqual(['isin:INE009A01021', 'isin:IN0020990025']);
    const csv = await ops.get(`/api/feeds/runs/${runId}/items.csv`);
    expect(csv.headers['content-disposition']).toMatch(/attachment/);
    expect(csv.text).toMatch(/4,instrument,Not matched,isin:INE009A01021,INFY \(EQ\) INFOSYS LIMITED,,Not in the security master\.,2/);

    // It cannot be committed, changed or discarded again.
    expect((await ops.post(`/api/feeds/runs/${runId}/commit`, {})).status).toBe(422);
    expect((await ops.post(`/api/feeds/runs/${runId}/refresh`)).status).toBe(422);
    const discard = await ops.post(`/api/feeds/runs/${runId}/discard`);
    expect(discard.status).toBe(422);
    expect(discard.body.error.message).toMatch(/delete that batch in Import history/);
  });

  it('keeps an audit trail of the run: who, when, the file and its hash, the counts', async () => {
    const trail = await rows("select action, user_id, after from audit_log where entity = 'feed_run' and entity_id = $1 order by id", [runId]);
    expect(trail.map((t) => t.action)).toEqual(['upload', 'resolve', 'add_securities', 'resolve', 'commit']);
    expect(trail.every((t) => Number(t.user_id) === ops.user.id)).toBe(true);
    expect(trail[0].after).toMatchObject({ feed_code: 'nse_cm_bhavcopy', file_name: 'BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv', total_rows: 8, matched_rows: 2, unmatched_rows: 6 });
    expect(trail[0].after.file_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(trail[4].after).toMatchObject({ rows: 4, unmatched_rows: 3, ignored_rows: 1 });
    const history = await ops.get('/api/feeds/runs', { feed_code: 'nse_cm_bhavcopy' });
    expect(history.body.total).toBe(1);
    expect(history.body.rows[0]).toMatchObject({ id: runId, status: 'committed', batch_status: 'posted', uploaded_by_name: 'Test User', stands: true });
    expect(history.body.rows[0].content).toBeUndefined();
  });

  it('still says "already loaded" after the commit; the saved link matches the next day\'s file by itself', async () => {
    const again = await uploadFeed(ops, 'nse_cm_bhavcopy', fixture('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv'));
    expect(again.status).toBe(200);
    expect(again.body.already_loaded).toBe(true);

    const next = fixtureWith('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv', ['2026-12-04', '2026-12-07'], [',4021.75,', ',4050.00,']);
    const res = await uploadFeed(ops, 'nse_cm_bhavcopy', zipOf('BhavCopy_NSE_CM_0_0_0_20261207_F_0000.csv', next), { fileName: 'BhavCopy_NSE_CM_0_0_0_20261207_F_0000.csv.zip' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    // TCS by its saved link, BETACHEM because it is in the master now, the gold bond set aside.
    expect(res.body).toMatchObject({ matched_rows: 4, unmatched_rows: 3, ignored_rows: 1, date_from: '2026-12-07' });
    const committed = await ops.post(`/api/feeds/runs/${res.body.id}/commit`, {});
    expect(committed.body.batch_posted_rows).toBe(4);
    const [tcs] = await rows("select id from security where code = 'TATACS'");
    expect(await pricesOf(tcs.id)).toEqual([{ date: '2026-12-04', source: 'nse', close: '4021.750000', settle: null }, { date: '2026-12-07', source: 'nse', close: '4050.000000', settle: null }]);
  });

  it('lets the same file be loaded again once its batch has been deleted', async () => {
    const file = fixtureWith('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv', ['2026-12-04', '2026-12-08']);
    const first = await uploadFeed(ops, 'nse_cm_bhavcopy', file);
    const committed = await ops.post(`/api/feeds/runs/${first.body.id}/commit`, {});
    expect(committed.body.batch_status).toBe('posted');
    // The imports module's own delete (it may ask for a second approval; here the batch is marked as that leaves it).
    await query("update import_batch set status = 'deleted' where id = $1", [committed.body.batch_id]);
    expect((await ops.get(`/api/feeds/runs/${first.body.id}`)).body.stands).toBe(false);
    const second = await uploadFeed(ops, 'nse_cm_bhavcopy', file);
    expect(second.status).toBe(201);
    expect(second.body.already_loaded).toBe(false);
    await ops.post(`/api/feeds/runs/${second.body.id}/discard`);
    const third = await uploadFeed(ops, 'nse_cm_bhavcopy', file);
    expect(third.status).toBe(201); // a discarded preview does not stand either
    expect((await ops.post(`/api/feeds/runs/${third.body.id}/discard`)).body).toMatchObject({ status: 'discarded', has_file: false });
  });

  it('keeps one price when two series of a security are in the file', async () => {
    const infy = await makeSecurity({ code: 'INFY', name: 'Infosys', isin: 'INE009A01021' });
    const file = fixtureWith('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv', ['2026-12-04', '2026-12-09']);
    const res = await uploadFeed(ops, 'nse_cm_bhavcopy', file);
    expect(res.body).toMatchObject({ matched_rows: 5, skipped_rows: 1 });
    const [skipped] = await itemsOf(ops, res.body.id, 'skipped');
    expect(skipped).toMatchObject({ line_no: 5, kind: 'row', message: 'Line 4 gives the price of INFY for 2026-12-09; this line is another series of the same security.' });
    await ops.post(`/api/feeds/runs/${res.body.id}/commit`, {});
    expect(await pricesOf(infy.id)).toEqual([{ date: '2026-12-09', source: 'nse', close: '1890.600000', settle: null }]);
  });

  it('lists lines it cannot read and loads the rest only when told to', async () => {
    const file = fixtureWith('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv', ['2026-12-04', '2026-12-10'], [',251.40,', ',two fifty,'], ['INE002A01018', 'INE002A0101']);
    const res = await uploadFeed(ops, 'nse_cm_bhavcopy', file);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ error_rows: 2, matched_rows: 3 });
    expect((await itemsOf(ops, res.body.id, 'error')).map((i) => [i.line_no, i.field, i.message])).toEqual([
      [2, 'ISIN', 'expected an ISIN (12 characters, such as INE000A01010), found "INE002A0101"'],
      [6, 'ClsPric', 'expected a closing price, found "two fifty"'],
    ]);
    const stopped = await ops.post(`/api/feeds/runs/${res.body.id}/commit`, {});
    expect(stopped.status).toBe(422);
    expect(stopped.body.error.message).toMatch(/2 lines of this file could not be read/);
    const loaded = await ops.post(`/api/feeds/runs/${res.body.id}/commit`, { accept_errors: true });
    expect(loaded.body).toMatchObject({ status: 'committed', batch_posted_rows: 3, error_rows: 2 });
    expect((await pricesOf(alpha.id)).map((p) => p.date)).not.toContain('2026-12-10');
  });

  it('refuses a file in another layout, storing nothing', async () => {
    const before = (await rows('select count(*)::int as n from feed_run'))[0].n;
    const wrong = await uploadFeed(ops, 'nse_cm_bhavcopy', fixture('BhavCopy_BSE_CM_0_0_0_20261204_F_0000.CSV'));
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.message).toBe('This is a BSE cash market file, not the NSE equity bhavcopy. Choose the feed that matches the file.');
    const other = await uploadFeed(ops, 'nse_cm_bhavcopy', 'Security,Date,Close\nALPHAIND,2026-12-04,251.40\n');
    expect(other.status).toBe(400);
    expect(other.body.error.details).toEqual([{ path: 'file', message: 'Headings not recognised' }]);
    expect((await uploadFeed(ops, 'no_such_feed', 'a,b\n')).status).toBe(400);
    expect((await uploadFeed(ops, 'nse_cm_bhavcopy', zipOf('a.csv', Buffer.from('a'), 'b.csv', Buffer.from('b')), { fileName: 'two.zip' })).status).toBe(400);
    expect((await rows('select count(*)::int as n from feed_run'))[0].n).toBe(before);
  });

  it('matches the layout without ISINs on the code, never on a code that belongs to another ISIN', async () => {
    const res = await uploadFeed(ops, 'nse_cm_bhavcopy', fixture('sec_bhavdata_full_04122026.csv'));
    expect(res.body).toMatchObject({ layout: 'nse_sec_bhavdata_full', matched_rows: 2, unmatched_rows: 1 });
    // RELIANCE is held as RIL here: with no ISIN in this layout it cannot be matched until someone links the symbol.
    expect((await itemsOf(ops, res.body.id, 'unmatched')).map((i) => i.key)).toEqual(['nse_symbol:RELIANCE']);
    await ops.post(`/api/feeds/runs/${res.body.id}/discard`);

    await makeSecurity({ code: 'GAMMATEX', name: 'Another Gamma', isin: 'INE000Q01012' });
    const bse = await uploadFeed(ops, 'bse_cm_bhavcopy', fixture('BhavCopy_BSE_CM_0_0_0_20261204_F_0000.CSV'));
    expect(bse.body).toMatchObject({ layout: 'udiff', matched_rows: 3, unmatched_rows: 1 });
    await ops.post(`/api/feeds/runs/${bse.body.id}/commit`, {});
    // The same day's price from the other exchange is kept beside the first, under its own source.
    expect((await pricesOf(alpha.id)).filter((p) => p.date === '2026-12-04')).toEqual([{ date: '2026-12-04', source: 'bse', close: '251.300000', settle: null }, { date: '2026-12-04', source: 'nse', close: '251.400000', settle: null }]);
  });
});

describe('AMFI NAV', () => {
  it('matches schemes by ISIN or by the code they were added under, each NAV on its own date', async () => {
    const growth = await makeSecurity({ subtype: 'MF_EQ_OPEN', code: 'SLCDG', name: 'Sample Large Cap Direct Growth', isin: 'INF000S01011', fund_option: 'growth' });
    const reinvest = await makeSecurity({ subtype: 'MF_EQ_OPEN', code: 'SLCDR', name: 'Sample Large Cap Direct IDCW Reinvest', isin: 'INF000S01037', fund_option: 'reinvest' });
    const money = await makeSecurity({ subtype: 'MF_LIQUID', code: 'AMFI900302', name: 'Specimen Money Market Growth', fund_option: 'growth' });
    const res = await uploadFeed(ops, 'amfi_nav', fixture('NAVAll.txt'), { fileName: 'NAVAll.txt' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ layout: 'amfi_nav_8', total_rows: 8, matched_rows: 3, unmatched_rows: 4, skipped_rows: 1, date_from: '2018-07-02', date_to: '2026-12-06' });
    const committed = await ops.post(`/api/feeds/runs/${res.body.id}/commit`, {});
    expect(committed.body.batch_posted_rows).toBe(3);
    expect(await pricesOf(growth.id)).toEqual([{ date: '2026-12-04', source: 'amfi', close: '152.431000', settle: null }]);
    expect(await pricesOf(reinvest.id)).toEqual([{ date: '2026-12-04', source: 'amfi', close: '41.220500', settle: null }]);
    expect(await pricesOf(money.id)).toEqual([{ date: '2018-07-02', source: 'amfi', close: '2210.118000', settle: null }]);
    expect((await itemsOf(ops, res.body.id, 'skipped'))[0]).toMatchObject({ line_no: 20, message: 'AMFI published no NAV for this scheme.' });
  });
});

describe('NSE futures and options bhavcopy', () => {
  it('prices the contracts that are in the master, with their settlement price, and reports the rest by underlying', async () => {
    const fut = await makeSecurity({ subtype: 'FUT_STOCK', code: 'ALPHAFUTDEC', name: 'Alpha future Dec 2026', underlying_id: alpha.id, derivative_kind: 'future', expiry_date: '2026-12-29', multiplier: '500' });
    const put = await makeSecurity({ subtype: 'OPT_STOCK', code: 'ALPHAIND26DEC240PE', name: 'Alpha 240 put Dec 2026', underlying_id: alpha.id, derivative_kind: 'put', expiry_date: '2026-12-29', strike: '240', multiplier: '500' });
    const call = await makeSecurity({ subtype: 'OPT_STOCK', code: 'ALPHACALL260', name: 'Alpha 260 call Dec 2026', underlying_id: alpha.id, derivative_kind: 'call', expiry_date: '2026-12-29', strike: '260.00', multiplier: '500' });
    const res = await uploadFeed(ops, 'nse_fo_bhavcopy', fixture('BhavCopy_NSE_FO_0_0_0_20261204_F_0000.csv'));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ layout: 'udiff', template_code: 'prices', total_rows: 5, matched_rows: 3, unmatched_rows: 2 });
    expect((await itemsOf(ops, res.body.id, 'unmatched')).map((i) => [i.label, i.occurrences])).toEqual([['ALPHAIND stock options', 1], ['SAMPLEIDX index futures', 1]]);
    const committed = await ops.post(`/api/feeds/runs/${res.body.id}/commit`, {});
    // Close and settlement price go through an import batch of the prices template, like any other price file.
    expect(committed.body).toMatchObject({ status: 'committed', batch_status: 'posted', batch_posted_rows: 3, has_file: false });
    expect(committed.body.batch_id).toBeGreaterThan(0);
    expect(await pricesOf(fut.id)).toEqual([{ date: '2026-12-04', source: 'nse', close: '252.100000', settle: '252.300000' }]);
    expect(await pricesOf(call.id)).toEqual([{ date: '2026-12-04', source: 'nse', close: '3.250000', settle: '3.280000' }]);
    // No trade in the put: the settlement price is its price of the day.
    expect(await pricesOf(put.id)).toEqual([{ date: '2026-12-04', source: 'nse', close: '1.950000', settle: '1.950000' }]);

    // The same file again is recognised; a corrected file for the day replaces the prices rather than adding to them.
    expect((await uploadFeed(ops, 'nse_fo_bhavcopy', fixture('BhavCopy_NSE_FO_0_0_0_20261204_F_0000.csv'))).body.already_loaded).toBe(true);
    const corrected = await uploadFeed(ops, 'nse_fo_bhavcopy', fixtureWith('BhavCopy_NSE_FO_0_0_0_20261204_F_0000.csv', [',252.10,252.15,', ',252.40,252.15,']));
    const again = await ops.post(`/api/feeds/runs/${corrected.body.id}/commit`, {});
    expect(again.body).toMatchObject({ batch_status: 'posted', batch_posted_rows: 3 });
    expect(await pricesOf(fut.id)).toEqual([{ date: '2026-12-04', source: 'nse', close: '252.400000', settle: '252.300000' }]);
    const discard = await ops.post(`/api/feeds/runs/${corrected.body.id}/discard`);
    expect(discard.body.error.message).toMatch(/delete that batch in Import history/);

    // The run has an undo. Deleting the corrected batch puts back the close and settlement price it replaced...
    await query("update price set settle = '252.350000' where security_id = $1", [fut.id]); // as if a later file had changed it
    expect((await removeBatch(ops, checker, again.body.batch_id)).body).toMatchObject({ status: 'deleted', undone: 3 });
    expect(await pricesOf(fut.id)).toEqual([{ date: '2026-12-04', source: 'nse', close: '252.100000', settle: '252.300000' }]);
    // ...and deleting the first batch removes the prices it created.
    expect((await removeBatch(ops, checker, committed.body.batch_id)).body).toMatchObject({ status: 'deleted', undone: 3 });
    expect(await pricesOf(fut.id)).toEqual([]);
    expect(await pricesOf(put.id)).toEqual([]);
  });
});

describe('housekeeping', () => {
  it('sets a whole group of unknown contracts aside, for later files too', async () => {
    const file = fixtureWith('BhavCopy_NSE_FO_0_0_0_20261204_F_0000.csv', ['2026-12-04,2026-12-04', '2026-12-07,2026-12-07']);
    const run = (await uploadFeed(ops, 'nse_fo_bhavcopy', file)).body;
    const index = (await itemsOf(ops, run.id, 'unmatched')).find((i) => i.label === 'SAMPLEIDX index futures');
    // A group of contracts cannot be linked to one security.
    expect((await ops.post(`/api/feeds/runs/${run.id}/resolve`, { resolutions: [{ item_id: index.id, action: 'map', security_id: alpha.id }] })).status).toBe(400);
    const res = await ops.post(`/api/feeds/runs/${run.id}/resolve`, { resolutions: [{ item_id: index.id, action: 'ignore' }] });
    expect(res.body).toMatchObject({ matched_rows: 3, unmatched_rows: 1, ignored_rows: 1 });
    await ops.post(`/api/feeds/runs/${run.id}/discard`);
  });

  it('drops the list of unknown instruments of old committed price files, keeping the counts', async () => {
    const { purgeOldUnmatched } = await import('./runs.js');
    const [old] = await rows("select id, unmatched_rows from feed_run where feed_code = 'nse_cm_bhavcopy' and status = 'committed' order by id limit 1");
    const before = (await itemsOf(ops, old.id, 'unmatched')).length;
    expect(before).toBeGreaterThan(0);
    expect(await purgeOldUnmatched({ query })).toBe(0); // nothing is old enough yet
    await query("update feed_run set committed_at = now() - interval '45 days' where id = $1", [old.id]);
    expect(await purgeOldUnmatched({ query })).toBe(before);
    expect(await itemsOf(ops, old.id, 'unmatched')).toEqual([]);
    expect((await ops.get(`/api/feeds/runs/${old.id}`)).body.unmatched_rows).toBe(old.unmatched_rows);
    // What was set aside or left out, and the runs of other feeds, are untouched.
    expect((await itemsOf(ops, old.id, 'ignored')).length).toBe(1);
  });
});

describe('security master feeds', () => {
  it('adds the chosen securities from the NSE list through maker-checker', async () => {
    const res = await uploadFeed(ops, 'nse_listed_securities', fixture('EQUITY_L.csv'), { fileName: 'EQUITY_L.csv' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    // RELIANCE (as RIL), ALPHAIND and BETACHEM are in the master by ISIN; TCS is there only under a saved link.
    expect(res.body).toMatchObject({ total_rows: 4, matched_rows: 4, new_rows: 0 });
    expect(res.body.summary.notes.join(' ')).toMatch(/There is no exchange with the code NSE/);
    await ops.post(`/api/feeds/runs/${res.body.id}/discard`);

    await insert(db, 'exchange', { code: 'NSE', name: 'National Stock Exchange' });
    const file = Buffer.concat([fixture('EQUITY_L.csv'), Buffer.from('OMEGAPWR,Omega Power Limited,EQ,11-JAN-2019,10,1,INE000V01019,10\nZETAMED,Zeta Medical Limited,EQ,02-FEB-2022,5,1,INE000U01011,5\n')]);
    const run = (await uploadFeed(ops, 'nse_listed_securities', file, { fileName: 'EQUITY_L.csv' })).body;
    expect(run).toMatchObject({ total_rows: 6, matched_rows: 4, new_rows: 2 });
    const fresh = await itemsOf(ops, run.id, 'new');
    expect(fresh.map((i) => i.label)).toEqual(['OMEGAPWR Omega Power Limited', 'ZETAMED Zeta Medical Limited']);

    const nothing = await ops.post(`/api/feeds/runs/${run.id}/commit`, {});
    expect(nothing.status).toBe(422);
    expect(nothing.body.error.message).toMatch(/Nothing was chosen to add/);

    const committed = await ops.post(`/api/feeds/runs/${run.id}/commit`, { include_new: 'selected', item_ids: [fresh[0].id] });
    expect(committed.status, JSON.stringify(committed.body)).toBe(200);
    expect(committed.body).toMatchObject({ status: 'committed', template_code: 'securities', batch_status: 'pending_approval', batch_valid_rows: 1 });
    expect(await rows("select id from security where code in ('OMEGAPWR', 'ZETAMED')")).toEqual([]);
    await approveAndPost(committed.body.batch_id);
    const [omega] = await rows("select s.code, s.name, s.isin, s.face_value, s.approval_status, e.code as exchange from security s left join exchange e on e.id = s.exchange_id where s.code = 'OMEGAPWR'");
    expect(omega).toEqual({ code: 'OMEGAPWR', name: 'Omega Power Limited', isin: 'INE000V01019', face_value: '10.000000', approval_status: 'approved', exchange: 'NSE' });
    // The one not chosen is still on the run's record as not loaded.
    expect((await itemsOf(ops, run.id, 'new')).map((i) => i.label)).toEqual(['ZETAMED Zeta Medical Limited']);
    expect((await itemsOf(ops, run.id, 'loaded')).map((i) => i.label)).toEqual(['OMEGAPWR Omega Power Limited']);
  });

  it('never overwrites a security that only shares the code', async () => {
    await makeSecurity({ code: 'DUPLEX', name: 'Something else', isin: 'INE000P01014' });
    const file = 'SYMBOL,NAME OF COMPANY, SERIES, DATE OF LISTING, PAID UP VALUE, MARKET LOT, ISIN NUMBER, FACE VALUE\nDUPLEX,Duplex Papers Limited,EQ,01-JAN-2020,10,1,INE000N01019,10\n';
    const run = (await uploadFeed(ops, 'nse_listed_securities', file)).body;
    expect(run).toMatchObject({ matched_rows: 0, new_rows: 0, error_rows: 1 });
    expect((await itemsOf(ops, run.id, 'error'))[0].message).toBe('A security with the code DUPLEX exists, but its ISIN is INE000P01014, not INE000N01019.');
    await ops.post(`/api/feeds/runs/${run.id}/discard`);
  });

  it('updates names that changed only when asked, and leaves the rest alone', async () => {
    const file = fixtureWith('EQUITY_L.csv', ['Alpha Industries Limited', 'Alpha Industries (India) Limited']);
    const run = (await uploadFeed(ops, 'nse_listed_securities', file)).body;
    expect(run.summary.changed).toBeGreaterThanOrEqual(1);
    const committed = await ops.post(`/api/feeds/runs/${run.id}/commit`, { update_existing: true });
    expect(committed.status, JSON.stringify(committed.body)).toBe(200);
    await approveAndPost(committed.body.batch_id);
    expect((await rows('select name, isin from security where id = $1', [alpha.id]))[0]).toEqual({ name: 'Alpha Industries (India) Limited', isin: 'INE000X01015' });
    // Still held under the firm's own code.
    expect((await rows('select code from security where id = $1', [reliance.id]))[0].code).toBe('RIL');
  });

  it('reads the AMFI scheme master; schemes without a clear type wait for a person in the batch', async () => {
    const run = (await uploadFeed(ops, 'amfi_scheme_master', fixture('amfi_scheme_master.csv'))).body;
    // 900101 and 900102 are in the master by ISIN (added in the NAV test).
    expect(run).toMatchObject({ total_rows: 5, matched_rows: 2, new_rows: 3 });
    const committed = await ops.post(`/api/feeds/runs/${run.id}/commit`, { include_new: 'all' });
    expect(committed.status, JSON.stringify(committed.body)).toBe(200);
    // The liquid fund is complete; the index fund has no type and the fixed term plan no option: those two are
    // error rows of the batch, to be completed on the import screen, so the batch is not submitted yet.
    expect(committed.body).toMatchObject({ batch_status: 'validated', batch_valid_rows: 1, batch_error_rows: 2 });
  });
});

describe('NSE corporate actions', () => {
  it('creates drafts for review and never applies anything', async () => {
    const res = await uploadFeed(ops, 'nse_corporate_actions', fixture('CF-CA-equities.csv'), { fileName: 'CF-CA-equities.csv' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    // GAMMATEX exists here under another ISIN: with no ISIN in this file the code is all there is, so it matches.
    expect(res.body).toMatchObject({ total_rows: 8, matched_rows: 6, unmatched_rows: 0, skipped_rows: 2, template_code: 'corporate_actions' });
    const committed = await ops.post(`/api/feeds/runs/${res.body.id}/commit`, {});
    expect(committed.status, JSON.stringify(committed.body)).toBe(200);
    expect(committed.body).toMatchObject({ batch_status: 'pending_approval', batch_valid_rows: 6 });
    expect(await rows('select id from corporate_action')).toEqual([]);
    await approveAndPost(committed.body.batch_id);
    const drafts = await rows('select s.code, c.kind, c.ex_date, c.rate, c.ratio_new, c.ratio_old, c.status, c.approval_status from corporate_action c join security s on s.id = c.security_id order by c.ex_date, c.id');
    expect(drafts.map((d) => [d.code, d.kind, d.ex_date, d.rate && Number(d.rate), d.ratio_new && Number(d.ratio_new), d.ratio_old && Number(d.ratio_old)])).toEqual([
      ['ALPHAIND', 'dividend', '2026-12-10', 2.5, null, null],
      ['BETACHEM', 'split', '2026-12-11', null, 5, 1],
      ['GAMMATEX', 'rights', '2026-12-14', null, 3, 10],
      ['OMEGAPWR', 'dividend', '2026-12-16', 4, null, null],
      ['ALPHAIND', 'bonus', '2026-12-18', null, 1, 2],
      ['BETACHEM', 'dividend', '2026-12-21', 4, null, null],
    ]);
    expect(new Set(drafts.map((d) => `${d.status}/${d.approval_status}`))).toEqual(new Set(['draft/pending']));
    expect(await rows('select id from corporate_action_application')).toEqual([]);
    expect((await itemsOf(ops, res.body.id, 'skipped')).map((i) => i.line_no)).toEqual([7, 8]);
  });

  it('does not create an announcement twice when a later file overlaps', async () => {
    const later = Buffer.concat([fixture('CF-CA-equities.csv'), Buffer.from('"ALPHAIND","Alpha Industries Limited","EQ","Dividend - Rs 1.25 Per Share","2","28-Dec-2026","28-Dec-2026","-","-"\n')]);
    const res = await uploadFeed(ops, 'nse_corporate_actions', later);
    expect(res.body).toMatchObject({ already_loaded: false, total_rows: 9, matched_rows: 1, skipped_rows: 8 });
    const skipped = await itemsOf(ops, res.body.id, 'skipped');
    expect(skipped.filter((i) => /^Already in Corporate actions/.test(i.message))).toHaveLength(6);
    expect(res.body.summary.sample).toEqual([{ 'Security code': 'ALPHAIND', Kind: 'dividend', 'Ex date': '2026-12-28', 'Record date': '2026-12-28', 'Ratio: new': '', 'Ratio: held': '', 'Amount per unit': '1.25', Narration: 'Dividend - Rs 1.25 Per Share', Line: '10' }]);
    await ops.post(`/api/feeds/runs/${res.body.id}/discard`);
  });
});

describe('registrar transaction feeds', () => {
  let runId; let account1; let account2; let largeCap; let liquid;

  beforeAll(async () => {
    account1 = base.account;
    account2 = await makeAccount({ code: 'ACFOLIO2', name: 'Second Sample Account' });
    const custodian = await makeCustodian();
    // The first folio is known as a custody client id of the account; the second has to be linked by a person.
    await insert(db, 'account_custody', { account_id: account1.id, custodian_id: custodian.id, client_id: '1001234/56' });
    [largeCap] = await rows("select * from security where code = 'SLCDG'");
    liquid = await makeSecurity({ subtype: 'MF_LIQUID', code: 'SLIQDG', name: 'Sample Liquid Direct Growth', fund_option: 'growth', ext_refs: JSON.stringify({ cams_code: 'SMLQDG' }) });
    await makeSecurity({ subtype: 'MF_EQ_OPEN', code: 'SLCDI', name: 'Sample Large Cap Direct IDCW', fund_option: 'payout', ext_refs: JSON.stringify({ cams_code: 'SMLCDI' }) });
    // Money and units to redeem and switch from.
    const { postTxn } = await import('../../../test/helpers.js');
    for (const a of [account1, account2]) await postTxn({ account_id: a.id, type: 'DEPOSIT', trade_date: '2026-11-02', gross_amount: '500000' });
    await postTxn({ account_id: account1.id, type: 'BUY', security_id: liquid.id, trade_date: '2026-11-03', quantity: '10', price: '3000' });
  });

  it('previews: unknown folios, schemes and transaction types are listed, and stop the commit', async () => {
    const res = await uploadFeed(ops, 'cams_transactions', fixture('cams_wbr2.csv'), { fileName: 'WBR2.csv' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    runId = res.body.id;
    // Only the switch out of the liquid fund (known folio, known scheme, known type) goes straight through.
    expect(res.body).toMatchObject({ layout: 'cams_wbr2', strict: true, total_rows: 7, matched_rows: 1, unmatched_rows: 6, error_rows: 0, template_code: 'transactions' });
    const unmatched = await itemsOf(ops, runId, 'unmatched');
    expect(unmatched.map((i) => [i.kind, i.key, i.occurrences])).toEqual([
      ['instrument', 'cams_product:SMLCDG', 5],
      ['account', 'cams_folio:2009876/11', 3],
      ['row', 'CAMS/2009876/11/70010006', 1],
      ['txn_type', 'cams_type:XQ', 1],
      ['account', 'cams_folio:3005555/01', 1],
    ]);
    expect(unmatched[1].label).toBe('Folio 2009876/11, Sample Investor Two');
    expect(unmatched[2].message).toMatch(/reverses or rejects an earlier transaction/);
    // No tax identifier is kept anywhere.
    expect(JSON.stringify(unmatched)).not.toMatch(/pan/i);
    const stopped = await ops.post(`/api/feeds/runs/${runId}/commit`, {});
    expect(stopped.status).toBe(422);
    expect(stopped.body.error.message).toMatch(/6 rows are not matched yet/);
  });

  it('resolves each of them: links, a new entry in the editable type map, and rows set aside', async () => {
    const find = async (key) => (await itemsOf(ops, runId, 'unmatched')).find((i) => i.key === key);
    let res = await ops.post(`/api/feeds/runs/${runId}/resolve`, { resolutions: [
      { item_id: (await find('cams_product:SMLCDG')).id, action: 'map', security_id: largeCap.id },
      { item_id: (await find('cams_folio:2009876/11')).id, action: 'map', account_id: account2.id },
    ] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ matched_rows: 5, unmatched_rows: 2 });

    // The rejected purchase can only be set aside, and only for this file.
    const reversal = await find('CAMS/2009876/11/70010006');
    expect((await ops.post(`/api/feeds/runs/${runId}/resolve`, { resolutions: [{ item_id: reversal.id, action: 'map', security_id: largeCap.id }] })).status).toBe(400);
    res = await ops.post(`/api/feeds/runs/${runId}/resolve`, { resolutions: [{ item_id: reversal.id, action: 'ignore' }] });
    expect(res.body).toMatchObject({ matched_rows: 5, unmatched_rows: 1, ignored_rows: 1 });

    // An unknown registrar code: mapped once, kept as data.
    const type = await find('cams_type:XQ');
    expect((await ops.post(`/api/feeds/runs/${runId}/resolve`, { resolutions: [{ item_id: type.id, action: 'map', txn_type_code: 'NOPE' }] })).status).toBe(400);
    res = await ops.post(`/api/feeds/runs/${runId}/resolve`, { resolutions: [{ item_id: type.id, action: 'ignore' }] });
    expect(res.body).toMatchObject({ matched_rows: 5, unmatched_rows: 0, ignored_rows: 2 });
    expect(await rows("select action, txn_type_code, match from feed_txn_type_map where registrar = 'cams' and code = 'XQ'")).toEqual([{ action: 'ignore', txn_type_code: null, match: 'exact' }]);

    // What the import itself makes of the rows, including the dry run against the books.
    expect(res.body.summary.validation).toMatchObject({ valid_rows: 5, error_rows: 0 });
    expect(res.body.summary.sample[0]).toEqual({
      'Account code': account1.code, 'Transaction type': 'BUY', 'Security code': 'SLCDG', 'Trade date': '2026-12-02', Quantity: '66.663', Price: '150', 'Gross amount': '10000',
      Taxes: '', 'Other charges': '0.5', 'External reference': 'CAMS/1001234/56/70010001', Narration: 'Sample Large Cap Fund - Direct Plan - Growth, Systematic Investment', Line: '2',
    });
  });

  it('commits into a batch that waits for a checker, then posts transactions with hand-checked amounts', async () => {
    const committed = await ops.post(`/api/feeds/runs/${runId}/commit`, {});
    expect(committed.status, JSON.stringify(committed.body)).toBe(200);
    expect(committed.body).toMatchObject({ status: 'committed', batch_status: 'pending_approval', batch_valid_rows: 5 });
    expect(await rows("select id from txn where source = 'import' and external_ref like 'CAMS/%'")).toEqual([]);
    // The uploader cannot approve their own file.
    expect((await ops.post(`/api/imports/batches/${committed.body.batch_id}/approve`)).status).toBe(403);
    const posted = await approveAndPost(committed.body.batch_id);
    expect(posted).toMatchObject({ status: 'posted', posted_rows: 5, error_rows: 0 });

    const txns = await rows(
      `select t.external_ref, tt.code as type, a.code as account, s.code as security, t.trade_date, t.quantity, t.price, t.gross_amount, t.taxes, t.other_charges, t.net_amount
       from txn t join txn_type tt on tt.id = t.txn_type_id join account a on a.id = t.account_id left join security s on s.id = t.security_id
       where t.external_ref like 'CAMS/%' order by t.external_ref`,
    );
    const n = (v) => Number(v);
    expect(txns.map((t) => [t.external_ref.slice(-8), t.type, t.account, t.security, t.trade_date, n(t.quantity), n(t.price), n(t.gross_amount), n(t.taxes), n(t.other_charges), n(t.net_amount)])).toEqual([
      // Purchase of 10,000 plus 0.50 stamp duty leaves the bank: -10,000.50.
      ['70010001', 'BUY', account1.code, 'SLCDG', '2026-12-02', 66.663, 150, 10000, 0, 0.5, -10000.5],
      // Redemption of 3,040 less 0.03 securities transaction tax arrives: 3,039.97.
      ['70010002', 'SELL', account1.code, 'SLCDG', '2026-12-03', 20, 152, 3040, 0.03, 0, 3039.97],
      ['70010003', 'SWITCH_OUT', account1.code, 'SLIQDG', '2026-12-03', 1, 3100, 3100, 0, 0, 3100],
      ['70010004', 'BUY', 'ACFOLIO2', 'SLCDG', '2026-12-03', 32.893, 152, 5000, 0, 0.25, -5000.25],
      // Dividend of 412 less 41.20 tax deducted: 370.80.
      ['70010005', 'DIVIDEND', 'ACFOLIO2', 'SLCDI', '2026-12-04', 0, 0, 412, 41.2, 0, 370.8],
    ]);
  });

  it('skips transactions already in the books when a later report overlaps', async () => {
    const later = Buffer.concat([fixture('cams_wbr2.csv'), Buffer.from('SM,1001234/56,SMLCDG,Sample Large Cap Fund - Direct Plan - Growth,Sample Investor One,P,70010099,N,OK,WEB,U9099,07-Dec-2026,07-Dec-2026,151.0000,10.000,1510.00,ARN-000000,Purchase,0.00,0.00,0.08\n')]);
    const res = await uploadFeed(ops, 'cams_transactions', later, { fileName: 'WBR2-later.csv' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    // The rejected purchase has to be set aside again in this new file; the XQ line is left out by the type map now.
    expect(res.body).toMatchObject({ already_loaded: false, matched_rows: 6, unmatched_rows: 1, ignored_rows: 1 });
    const unmatched = await itemsOf(ops, res.body.id, 'unmatched');
    expect(unmatched.map((i) => i.key)).toEqual(['CAMS/2009876/11/70010006']);
    const done = await ops.post(`/api/feeds/runs/${res.body.id}/resolve`, { resolutions: unmatched.map((i) => ({ item_id: i.id, action: 'ignore' })) });
    expect(done.body).toMatchObject({ unmatched_rows: 0, matched_rows: 6 });
    const committed = await ops.post(`/api/feeds/runs/${res.body.id}/commit`, {});
    const posted = await approveAndPost(committed.body.batch_id);
    expect(posted).toMatchObject({ posted_rows: 1, skipped_rows: 5, error_rows: 0 });
    expect((await rows("select count(*)::int as n from txn where external_ref like 'CAMS/%' and status = 'posted'"))[0].n).toBe(6);
  });

  it('reads the KFintech report the same way, with its own folio and scheme links', async () => {
    const index = await makeSecurity({ subtype: 'MF_EQ_OPEN', code: 'SPIXDG', name: 'Specimen Index Direct Growth', fund_option: 'growth', ext_refs: JSON.stringify({ kfintech_code: 'SPIXDG' }) });
    const res = await uploadFeed(ops, 'kfintech_transactions', fixture('kfintech_mfsd201.csv'));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ layout: 'kfintech_mfsd201', total_rows: 3, matched_rows: 0, unmatched_rows: 3 });
    const [folio] = await itemsOf(ops, res.body.id, 'unmatched');
    expect(folio).toMatchObject({ kind: 'account', key: 'kfintech_folio:5550001234', occurrences: 3 });
    const resolved = await ops.post(`/api/feeds/runs/${res.body.id}/resolve`, { resolutions: [{ item_id: folio.id, action: 'map', account_id: account1.id }] });
    expect(resolved.body).toMatchObject({ matched_rows: 3, unmatched_rows: 0 });
    expect(resolved.body.summary.sample.map((s) => [s['Transaction type'], s.Quantity, s['Gross amount'], s.Taxes, s['Other charges']])).toEqual([
      ['BUY', '542.299', '10000', '', '0.5'], ['SELL', '100', '1850', '0.02', ''], ['SWITCH_IN', '50', '925', '', '0.05'],
    ]);
    const committed = await ops.post(`/api/feeds/runs/${res.body.id}/commit`, {});
    const posted = await approveAndPost(committed.body.batch_id);
    expect(posted.posted_rows).toBe(3);
    const [holding] = await rows("select sum(case when tt.qty_effect > 0 then t.quantity else -t.quantity end) as units from txn t join txn_type tt on tt.id = t.txn_type_id where t.security_id = $1 and t.status = 'posted'", [index.id]);
    expect(Number(holding.units)).toBeCloseTo(492.299, 6); // 542.299 - 100 + 50
  });
});

describe('roles', () => {
  it('lets operations work with feeds, others only read, and nobody limited to some clients in at all', async () => {
    const viewer = await loginAs('viewer');
    expect((await uploadFeed(viewer, 'nse_cm_bhavcopy', fixture('cm05JUL2024bhav.csv'))).status).toBe(403);
    expect((await viewer.get('/api/feeds/runs')).status).toBe(200);
    for (const url of ['/api/feeds/runs/1/commit', '/api/feeds/runs/1/resolve', '/api/feeds/runs/1/discard', '/api/feeds/runs/1/refresh', '/api/feeds/runs/1/add-securities', '/api/feeds/download/run']) {
      expect((await viewer.post(url, {})).status, url).toBe(403);
    }
    expect((await viewer.delete('/api/feeds/aliases/1')).status).toBe(403);
    expect((await checker.post('/api/feeds/runs/1/commit', {})).status).toBe(403);

    const scoped = await loginAs('operations');
    await insert(db, 'user_scope', { user_id: scoped.user.id, scope_kind: 'account', scope_id: base.account.id });
    for (const url of ['/api/feeds/runs', '/api/feeds/runs/1', '/api/feeds/runs/1/items', '/api/feeds/runs/1/items.csv', '/api/feeds/aliases', '/api/feeds/download']) {
      expect((await scoped.get(url)).status, url).toBe(403);
    }
    expect((await uploadFeed(scoped, 'nse_cm_bhavcopy', fixture('cm05JUL2024bhav.csv'))).status).toBe(403);
    expect((await scoped.get('/api/feeds/connectors')).status).toBe(200);
    expect((await ops.get('/api/feeds/runs/987654')).status).toBe(404);
    expect((await admin.delete('/api/feeds/aliases/987654')).status).toBe(404);
  });

  it('keeps the registrar type map editable as data, with its rules', async () => {
    const list = await ops.get('/api/feed-txn-type-maps', { registrar: 'cams', pageSize: 100 });
    expect(list.body.rows.find((r) => r.code === 'SI')).toMatchObject({ match: 'prefix', action: 'post', txn_type_code: 'SWITCH_IN' });
    const bad = await ops.post('/api/feed-txn-type-maps', { registrar: 'cams', code: 'zz', action: 'post', txn_type_code: 'NOPE' });
    expect(bad.status).toBe(400);
    const made = await ops.post('/api/feed-txn-type-maps', { registrar: 'cams', code: 'zz', action: 'post', txn_type_code: 'buy' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body).toMatchObject({ code: 'ZZ', txn_type_code: 'BUY' });
    expect((await ops.delete(`/api/feed-txn-type-maps/${made.body.id}`)).status).toBe(204);
    await query("delete from feed_txn_type_map where registrar = 'cams' and code = 'XQ'");
  });
});
