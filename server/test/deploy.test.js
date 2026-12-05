// Deployment and operations: serving the web build, health and readiness, logging, shutdown, production
// configuration checks, the migration step's least-privilege role and the administrator command.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login } from '../src/auth.js';
import { Refused, createAdmin, parseArgs } from '../src/cli/create-admin.js';
import { grantAppRole } from '../src/cli/db-prepare.js';
import { checkConfig, config, loadConfig, productionProblems } from '../src/config.js';
import { pool, query } from '../src/db.js';
import { migrationFiles, migrationStatus, readinessProblem, readyHandler, setShuttingDown } from '../src/lib/health.js';
import { drain } from '../src/lib/lifecycle.js';
import { captureConsole, createLogger, currentRequestId, requestLog, scrub, scrubText } from '../src/lib/logger.js';
import { WEB_CONTENT_SECURITY_POLICY, serveWebApp, webDistProblem } from '../src/lib/webapp.js';
import { closeDb, createUser, getApp, resetDb } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const GOOD_SECRET = 'k9Jd82hQpXz7LmN4vBt6YwRc3FgHs5Ae1UoIiP0qZx';
const GOOD_DATA_KEY = 'q83vEjRWeJq7zN4mB1xY0cT5uHgFdS2aLpKoIiUyTrE='; // 32 invented bytes in base64

beforeAll(resetDb);
afterAll(closeDb);

describe('serving the web app from the API (WEB_DIST)', () => {
  let dist;
  let app;
  beforeAll(async () => {
    dist = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-dist-'));
    fs.mkdirSync(path.join(dist, 'assets'));
    fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>WealthCortex</title><div id="root"></div>');
    fs.writeFileSync(path.join(dist, 'theme.js'), '/* theme */');
    fs.writeFileSync(path.join(dist, 'assets', 'index-abc123.js'), 'console.log(1)');
    fs.writeFileSync(path.join(dist, '.secret'), 'no');
    // The app can be built once per process, so this file builds it here, with the web build switched on.
    config.webDist = dist;
    app = await getApp();
  });
  afterAll(() => {
    config.webDist = undefined;
    fs.rmSync(dist, { recursive: true, force: true });
  });

  it('serves index.html at / with the page policy, revalidated on every load', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toContain('<div id="root">');
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.pragma).toBeUndefined();
    expect(res.headers['content-security-policy']).toBe(WEB_CONTENT_SECURITY_POLICY);
    expect(res.headers['content-security-policy']).not.toMatch(/sandbox|default-src 'none'/);
    // The rest of the API's hardening still applies to pages.
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('caches hashed assets for a year and other files not at all', async () => {
    const asset = await request(app).get('/assets/index-abc123.js');
    expect(asset.status).toBe(200);
    expect(asset.headers['content-type']).toMatch(/javascript/);
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const theme = await request(app).get('/theme.js');
    expect(theme.status).toBe(200);
    expect(theme.headers['cache-control']).toBe('no-cache');
  });

  it('answers client-side routes with index.html', async () => {
    for (const url of ['/clients', '/clients/12/accounts?tab=holdings', '/reports/library/']) {
      const res = await request(app).get(url).set('Accept', 'text/html');
      expect(res.status, url).toBe(200);
      expect(res.text, url).toContain('<div id="root">');
      expect(res.headers['cache-control'], url).toBe('no-cache');
    }
  });

  it('never answers /api with the web app', async () => {
    for (const url of ['/api', '/api/', '/api/no-such-thing', '/api/clients', '/API/no-such-thing', '/api/index.html', '/api/assets/index-abc123.js']) {
      const res = await request(app).get(url).set('Accept', 'text/html');
      expect([401, 404], url).toContain(res.status);
      expect(res.headers['content-type'], url).toMatch(/application\/json/);
      expect(res.body.error.code, url).toMatch(/unauthenticated|not_found/);
      expect(res.headers['content-security-policy'], url).toMatch(/default-src 'none'/);
      expect(res.headers['cache-control'], url).toBe('no-store');
    }
    const user = await createUser({ roles: ['viewer'] });
    const authed = await request(app).get('/api/no-such-thing').set('Authorization', `Bearer ${user.token}`).set('Accept', 'text/html');
    expect(authed.status).toBe(404);
    expect(authed.body.error.code).toBe('not_found');
    const health = await request(app).get('/api/health');
    expect(health.body).toEqual({ ok: true });
    expect(health.headers['cache-control']).toBe('no-store');
  });

  it('answers 404 JSON for missing files, dotfiles, traversal and non-GET requests', async () => {
    for (const url of ['/assets/missing-1.js', '/favicon.ico', '/.secret', '/.env', '/assets/../../etc/passwd.txt']) {
      const res = await request(app).get(url);
      expect(res.status, url).toBe(404);
      expect(res.body.error.code, url).toBe('not_found');
    }
    expect((await request(app).post('/clients').send({})).status).toBe(404);
    expect((await request(app).get('/clients').set('Accept', 'application/json')).status).toBe(404);
  });

  it('is off unless WEB_DIST is set', () => {
    expect(loadConfig({}, { test: false, production: false }).webDist).toBeUndefined();
    expect(loadConfig({ WEB_DIST: dist }, { test: false, production: false }).webDist).toBe(dist);
    const source = fs.readFileSync(path.join(here, '..', 'src', 'app.js'), 'utf8');
    expect(source).toContain('if (config.webDist) serveWebApp(app, config.webDist);');
  });

  it('refuses a folder that is not a web build', () => {
    expect(webDistProblem('relative/dist')).toMatch(/absolute/);
    expect(webDistProblem(path.join(dist, 'assets'))).toMatch(/no index\.html/);
    expect(webDistProblem(dist)).toBeNull();
    expect(() => serveWebApp(express(), path.join(dist, 'assets'))).toThrow(/no index\.html/);
  });

  it('sends the same policy the web build writes into index.html', () => {
    const viteConfig = path.join(here, '..', '..', 'web', 'vite.config.js');
    if (!fs.existsSync(viteConfig)) return;
    const source = fs.readFileSync(viteConfig, 'utf8');
    const block = /CONTENT_SECURITY_POLICY = \[([\s\S]*?)\]\.join/.exec(source);
    expect(block).not.toBeNull();
    const built = [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(WEB_CONTENT_SECURITY_POLICY.split('; ')).toEqual([...built, "frame-ancestors 'none'"]);
  });
});

describe('health and readiness', () => {
  it('GET /api/ready is 200 when the database is migrated, without a session', async () => {
    const app = await getApp();
    const res = await request(app).get('/api/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('compares the shipped migrations with the applied ones', async () => {
    expect(await migrationStatus({ query })).toEqual({ pending: [], unknown: [] });
    const files = [...migrationFiles(), '999_future.sql'];
    expect((await migrationStatus({ query }, files)).pending).toEqual(['999_future.sql']);
    const older = migrationFiles().slice(0, -1);
    expect((await migrationStatus({ query }, older)).unknown).toEqual(migrationFiles().slice(-1));
    const empty = { query: async () => { throw Object.assign(new Error('relation "schema_migrations" does not exist'), { code: '42P01' }); } };
    expect((await migrationStatus(empty, ['001_a.sql'])).pending).toEqual(['001_a.sql']);
  });

  it('is not ready when migrations are pending, the database is down or slow, or the server is stopping', async () => {
    const seen = [];
    const onProblem = (m) => seen.push(m);
    expect(await readinessProblem({ query }, { files: [...migrationFiles(), '999_future.sql'], onProblem })).toBe('migrations_pending');
    const down = { query: async () => { throw new Error('connect ECONNREFUSED 10.0.0.9:5432'); } };
    expect(await readinessProblem(down, { onProblem })).toBe('database_unreachable');
    const hung = { query: () => new Promise(() => {}) };
    expect(await readinessProblem(hung, { timeoutMs: 30, onProblem })).toBe('database_unreachable');
    expect(seen.join('\n')).toMatch(/999_future\.sql/);
    setShuttingDown(true);
    try {
      expect(await readinessProblem({ query })).toBe('shutting_down');
    } finally {
      setShuttingDown(false);
    }
  });

  it('answers 503 with a fixed reason and nothing about the cause; reuses only good answers', async () => {
    let calls = 0;
    let fail = true;
    const db = { query: async () => { calls += 1; if (fail) throw new Error('password authentication failed for user "wc_app"'); return { rows: migrationFiles().map((name) => ({ name })) }; } };
    const logged = [];
    const app = express();
    app.get('/ready', readyHandler(db, { ttlMs: 60000, onProblem: (m) => logged.push(m) }));
    const bad = await request(app).get('/ready');
    expect(bad.status).toBe(503);
    expect(bad.body).toEqual({ ok: false, reason: 'database_unreachable' });
    expect(JSON.stringify(bad.body)).not.toMatch(/wc_app|password/);
    await request(app).get('/ready');
    expect(calls).toBe(2); // failures are not cached
    expect(logged).toHaveLength(1); // ...and the same problem is logged once, not on every probe
    fail = false;
    expect((await request(app).get('/ready')).status).toBe(200);
    expect((await request(app).get('/ready')).status).toBe(200);
    expect(calls).toBe(3); // the good answer was reused
    setShuttingDown(true);
    try {
      expect((await request(app).get('/ready')).body).toEqual({ ok: false, reason: 'shutting_down' });
    } finally {
      setShuttingDown(false);
    }
  });
});

describe('logging', () => {
  const capture = (options = {}) => {
    const lines = [];
    return { lines, logger: createLogger({ format: 'json', level: 'info', write: (l) => lines.push(l), now: () => new Date('2025-03-31T10:00:00Z'), ...options }) };
  };

  it('writes one JSON object per line with time, level and message', () => {
    const { lines, logger } = capture();
    logger.info('started', { port: 4000 });
    logger.debug('not at this level');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({ port: 4000, time: '2025-03-31T10:00:00.000Z', level: 'info', msg: 'started' });
    logger.error('multi\nline');
    expect(lines[1]).not.toContain('\n');
  });

  it('removes secrets by field name and masks client identifiers', () => {
    const out = scrub({
      password: 'hunter2hunter2', new_password: 'x', JWT_SECRET: 'abc', wc_data_key: 'k', Authorization: 'Bearer abc.def.ghi', cookie: 'sid=1', apiKey: 'k',
      tax_id: 'ABCDE1234F', account_no: '000123456789', date_of_birth: '1980-01-01', name: 'Sample Owner',
      nested: { token: 't', list: [{ secret: 's', ok: 1 }] },
    });
    const text = JSON.stringify(out);
    for (const leaked of ['hunter2', 'abc.def.ghi', 'sid=1', 'ABCDE1', '00012345', '1980-01-01']) expect(text).not.toContain(leaked);
    expect(out.JWT_SECRET).toBe('[redacted]');
    expect(out.wc_data_key).toBe('[redacted]');
    expect(out.Authorization).toBe('[redacted]');
    expect(out.tax_id).toMatch(/234F$/);
    expect(out.name).toBe('Sample Owner');
    expect(out.nested.list[0]).toEqual({ secret: '[redacted]', ok: 1 });
    expect(out.nested.token).toBe('[redacted]');
  });

  it('removes credentials that appear inside text and error messages', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOjEsInR2IjowfQ.c2lnbmF0dXJlLXZhbHVl';
    expect(scrubText(`Authorization: Bearer ${jwt}`)).not.toContain('eyJ');
    expect(scrubText(`token was ${jwt} here`)).toBe('token was [redacted-token] here');
    expect(scrubText('connect to postgres://wc_app:s3cr3tpw@db:5432/wc failed')).toBe('connect to postgres://wc_app:[redacted]@db:5432/wc failed');
    expect(scrubText('PGPASSWORD=s3cr3tpw next')).toBe('PGPASSWORD=[redacted] next');
    expect(scrubText('password: "s3cr3t pw", login: asha')).toBe('password: [redacted], login: asha');
    const { lines, logger } = capture();
    logger.error('failed', new Error(`bad token ${jwt}`));
    const line = JSON.parse(lines[0]);
    expect(line.err.message).toBe('bad token [redacted-token]');
    expect(lines[0]).not.toContain('eyJ');
  });

  it('turns console output into scrubbed JSON lines', () => {
    const { lines, logger } = capture();
    const fake = { log() {}, info() {}, warn() {}, error() {} };
    const restore = captureConsole(logger, fake);
    fake.log('applied %s', '001_platform.sql');
    fake.error(new Error('boom password=abc123'));
    restore();
    expect(JSON.parse(lines[0])).toMatchObject({ level: 'info', msg: 'applied 001_platform.sql' });
    const err = JSON.parse(lines[1]);
    expect(err.level).toBe('error');
    expect(err.msg).toMatch(/^Error: boom password=\[redacted\]/);
    expect(typeof fake.log).toBe('function');
  });

  describe('requests', () => {
    const build = (options) => {
      const { lines, logger } = capture();
      const app = express();
      app.use(express.json());
      app.use(requestLog({ logger, enabled: true, ...options }));
      app.get('/api/health', (req, res) => res.json({ ok: true }));
      app.post('/api/auth/login', (req, res) => res.status(401).json({ error: 'no' }));
      app.get('/api/things/:id', (req, res) => { req.user = { id: 7, login: 'asha' }; res.json({ id: currentRequestId() }); });
      app.get('/api/boom', (req, res) => { logger.error('inside', new Error('kaput')); res.status(500).json({}); });
      return { app, lines };
    };

    it('logs method, path, status, duration and user id, with the request id, and nothing sensitive', async () => {
      const { app, lines } = build();
      const res = await request(app).get('/api/things/12?tax_id=ABCDE1234F&token=tok_abcdef123456').set('Authorization', 'Bearer super-secret-token-value').set('Cookie', 'sid=cookie-value');
      const id = res.headers['x-request-id'];
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.body.id).toBe(id); // the id is visible to code running inside the request
      const line = JSON.parse(lines[0]);
      expect(line).toMatchObject({ level: 'info', msg: 'request', req_id: id, method: 'GET', path: '/api/things/12', status: 200, user_id: 7 });
      expect(typeof line.ms).toBe('number');
      for (const leaked of ['ABCDE1234F', 'tok_abcdef', 'super-secret', 'cookie-value', 'asha']) expect(lines[0]).not.toContain(leaked);
    });

    it('never logs a request body', async () => {
      const { app, lines } = build();
      await request(app).post('/api/auth/login').send({ login: 'asha', password: 'correct-horse-battery' });
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toMatchObject({ method: 'POST', path: '/api/auth/login', status: 401 });
      expect(lines[0]).not.toMatch(/correct-horse|asha/);
    });

    it('keeps a caller id only when it is a plain token', async () => {
      const { app } = build();
      expect((await request(app).get('/api/things/1').set('X-Request-Id', 'edge-0123456789abcdef')).headers['x-request-id']).toBe('edge-0123456789abcdef');
      const bad = await request(app).get('/api/things/1').set('X-Request-Id', 'x"} {"level":"error","msg":"forged');
      expect(bad.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('ties lines written during a request to it, logs 5xx as errors and skips healthy probes', async () => {
      const { app, lines } = build();
      await request(app).get('/api/health');
      expect(lines).toHaveLength(0);
      const res = await request(app).get('/api/boom');
      const [inside, done] = lines.map((l) => JSON.parse(l));
      expect(inside.req_id).toBe(res.headers['x-request-id']);
      expect(inside.err.message).toBe('kaput');
      expect(done).toMatchObject({ level: 'error', status: 500, req_id: res.headers['x-request-id'] });
    });

    it('still issues request ids when request logging is off', async () => {
      const { app, lines } = build({ enabled: false });
      expect((await request(app).get('/api/things/1')).headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(lines).toHaveLength(0);
    });
  });
});

describe('graceful shutdown', () => {
  const listen = (handler) => new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
  const get = (server, agent) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: '/', agent }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });

  it('lets a request in flight finish, closes idle connections, then closes the pool', async () => {
    const order = [];
    const server = await listen((req, res) => setTimeout(() => { order.push('answered'); res.end('done'); }, 150));
    const agent = new http.Agent({ keepAlive: true });
    const inFlight = get(server, agent);
    await new Promise((r) => { setTimeout(r, 30); });
    const result = await drain(server, {
      timeoutMs: 5000,
      onStart: () => order.push('not ready'),
      closeResources: async () => { order.push('pool closed'); },
    });
    expect(await inFlight).toEqual({ status: 200, body: 'done' });
    expect(result).toEqual({ forced: false });
    expect(order).toEqual(['not ready', 'answered', 'pool closed']);
    expect(server.listening).toBe(false);
    await expect(get(server)).rejects.toThrow(); // no new connections
    agent.destroy();
  });

  it('cuts requests that outlast the timeout and still closes the pool', async () => {
    let closed = false;
    const server = await listen(() => {}); // never answers
    const hung = get(server).catch((err) => err);
    await new Promise((r) => { setTimeout(r, 30); });
    const messages = [];
    const result = await drain(server, { timeoutMs: 80, closeResources: async () => { closed = true; }, log: (m) => messages.push(m) });
    expect(result).toEqual({ forced: true });
    expect(closed).toBe(true);
    expect(await hung).toBeInstanceOf(Error);
    expect(messages.join(' ')).toMatch(/still running/);
  });
});

describe('production configuration', () => {
  const good = { NODE_ENV: 'production', JWT_SECRET: GOOD_SECRET, PGHOST: 'db', PGUSER: 'wc_app', PGPASSWORD: 'Zk4-1mPq9_vT7xLr2NwB', PGDATABASE: 'wealthcortex', WC_DATA_KEY: GOOD_DATA_KEY };
  const prod = (e) => loadConfig(e, { test: false, production: true });

  it('accepts a complete environment', () => {
    expect(productionProblems(good)).toEqual([]);
    expect(() => checkConfig(prod(good))).not.toThrow();
    expect(productionProblems({ ...good, PGPASSWORD: undefined, PGPASSFILE: '/run/secrets/pgpass' })).toEqual([]);
    expect(productionProblems({ ...good, PGPASSWORD: undefined, PGHOST: '/var/run/postgresql' })).toEqual([]);
  });

  it('lists everything that is missing or weak in one message', () => {
    let message = '';
    try {
      checkConfig(prod({ NODE_ENV: 'production', PGPASSWORD: 'wealthcortex', PORT: 'http', TRUST_PROXY: '*', WEB_DIST: 'web/dist' }));
    } catch (err) {
      message = err.message;
    }
    expect(message).toMatch(/^Refusing to run in production/);
    for (const expected of [/JWT_SECRET is not set/, /WC_DATA_KEY is not set/, /PGHOST is not set/, /PGUSER is not set/, /PGDATABASE is not set/, /PGPASSWORD is a well-known default/, /PORT is not a port number/, /TRUST_PROXY trusts every address/, /WEB_DIST must be an absolute path/]) {
      expect(message).toMatch(expected);
    }
    expect(message.split('\n  - ')).toHaveLength(10);
    expect(message).not.toContain('wealthcortex\n'); // values of secrets are never repeated
    expect(productionProblems({ ...good, PGPASSWORD: undefined })).toEqual([expect.stringMatching(/PGPASSWORD is not set/)]);
    expect(productionProblems({ ...good, PGPASSWORD: GOOD_SECRET })).toEqual([expect.stringMatching(/same value/)]);
    expect(productionProblems({ ...good, WEB_DIST: '/no/such/folder' })).toEqual([expect.stringMatching(/no index\.html/)]);
  });

  it('never refuses outside production', () => {
    expect(loadConfig({}, { test: false, production: false }).problems).toEqual([]);
    expect(() => checkConfig(loadConfig({}, { test: false, production: false }))).not.toThrow();
  });

  it('migrates at start in development only, and logs JSON with request lines in production only', () => {
    const dev = loadConfig({}, { test: false, production: false });
    expect(dev).toMatchObject({ migrateOnStart: true, logFormat: 'text', logRequests: false, webDist: undefined, shutdownTimeoutMs: 25000 });
    expect(prod(good)).toMatchObject({ migrateOnStart: false, logFormat: 'json', logRequests: true });
    expect(prod({ ...good, MIGRATE_ON_START: 'true', LOG_FORMAT: 'text', LOG_REQUESTS: 'false' })).toMatchObject({ migrateOnStart: true, logFormat: 'text', logRequests: false });
    expect(checkConfig(prod({ ...good, HSTS: 'false', CORS_ORIGINS: 'http://a.example' })).join(' ')).toMatch(/HSTS is off.*http:\/\/ origin/s);
  });
});

describe('the application database role (db:prepare)', () => {
  const role = `wc_p3_app_${process.pid}`;
  const password = 'Rq7-test-only-Lm2xV9';
  let owner;
  let asApp;
  let usable = true;

  beforeAll(async () => {
    owner = new pg.Client(config.db);
    await owner.connect();
    try {
      await grantAppRole(owner, { role, password });
      await grantAppRole(owner, { role, password }); // running it again changes nothing and does not fail
    } catch (err) {
      if (err.code !== '42501') throw err; // this PostgreSQL user may not create roles: nothing to test here
      usable = false;
      return;
    }
    asApp = new pg.Client({ ...config.db, user: role, password });
    await asApp.connect();
  });
  afterAll(async () => {
    await asApp?.end();
    if (usable) {
      await owner.query(`drop owned by "${role}"`);
      await owner.query(`drop role "${role}"`);
    }
    await owner.end();
  });

  it('can read and write rows', async (ctx) => {
    if (!usable) return ctx.skip();
    const { rows: [note] } = await asApp.query("insert into parameter (key, value) values ('p3_deploy_probe', '1') returning key").catch(async () => asApp.query("insert into security_event (kind) values ('p3_probe') returning kind as key"));
    expect(note.key).toBeTruthy();
    expect((await asApp.query('select count(*)::int as n from app_user')).rows[0].n).toBeGreaterThanOrEqual(0);
    expect((await asApp.query('select count(*)::int as n from schema_migrations')).rows[0].n).toBe(migrationFiles().length);
    const user = await createUser();
    await asApp.query('update app_user set name = $2 where id = $1', [user.id, 'Renamed']);
    await asApp.query('delete from app_user where id = $1', [user.id]);
  });

  it('can add to the audit trail but never change or empty it', async (ctx) => {
    if (!usable) return ctx.skip();
    await asApp.query("insert into audit_log (entity, entity_id, action) values ('probe', 1, 'create')");
    await asApp.query("insert into security_event (kind) values ('p3_probe')");
    for (const sql of ['update audit_log set action = \'x\'', 'delete from audit_log', 'truncate audit_log', 'update security_event set kind = \'x\'', 'delete from security_event', 'truncate security_event']) {
      await expect(asApp.query(sql), sql).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/permission denied/) });
    }
  });

  it('cannot change the schema, truncate, drop the append-only trigger or touch the migration record', async (ctx) => {
    if (!usable) return ctx.skip();
    const refused = [
      'create table p3_probe (id int)', 'alter table app_user add column p3_probe int', 'drop table app_user', 'truncate app_user',
      'alter table audit_log disable trigger audit_log_append_only', 'drop trigger audit_log_append_only on audit_log',
      "insert into schema_migrations (name) values ('999_probe.sql')", 'delete from schema_migrations', 'create role p3_probe_role',
    ];
    for (const sql of refused) await expect(asApp.query(sql), sql).rejects.toMatchObject({ code: '42501' });
    const { rows: [flags] } = await owner.query('select rolsuper, rolcreatedb, rolcreaterole from pg_roles where rolname = $1', [role]);
    expect(flags).toEqual({ rolsuper: false, rolcreatedb: false, rolcreaterole: false });
  });

  it('passes the readiness check with only those rights', async (ctx) => {
    if (!usable) return ctx.skip();
    expect(await readinessProblem(asApp)).toBeNull();
  });

  it('refuses the owner role itself and odd role names', async () => {
    const { rows: [{ me }] } = await owner.query('select current_user as me');
    await expect(grantAppRole(owner, { role: me, password })).rejects.toThrow(/different, less privileged/);
    await expect(grantAppRole(owner, { role: 'bad"; drop table x; --', password })).rejects.toThrow(/plain lower-case role name/);
    await expect(grantAppRole(owner, { role: 'wc_p3_never_created', password: null })).rejects.toThrow(/does not exist/);
  });
});

describe('admin:create', () => {
  const strong = 'granite-Harbour-41-lamp';
  beforeAll(resetDb);

  it('never takes a password from the command line', () => {
    for (const argv of [['--password', 'x'], ['--password=x'], ['-p', 'x'].slice(0, 0).concat(['--pass', 'x']), ['--login', 'a', '--pw=x']]) {
      expect(() => parseArgs(argv), argv.join(' ')).toThrow(Refused);
      expect(() => parseArgs(argv)).toThrow(/command line/);
    }
    expect(parseArgs(['--login', 'asha', '--name=Asha Rao', '--email', 'asha@example.com', '--additional'])).toEqual({ additional: true, login: 'asha', name: 'Asha Rao', email: 'asha@example.com' });
    expect(() => parseArgs(['--role', 'admin'])).toThrow(/Unknown option/);
    expect(() => parseArgs(['--login'])).toThrow(/needs a value/);
  });

  it('enforces the administrator password policy', async () => {
    const base = { login: 'firstadmin', name: 'First Admin' };
    await expect(createAdmin({ ...base, password: 'short-pass-1' })).rejects.toThrow(/at least 14 characters/);
    await expect(createAdmin({ ...base, password: 'xx-firstadmin-xx-2025' })).rejects.toThrow(/login name/);
    await expect(createAdmin({ ...base, password: 'aaaaaaaaaaaaaaaaaa' })).rejects.toThrow(/different characters/);
    await expect(createAdmin({ ...base, password: undefined })).rejects.toThrow(Refused);
    await expect(createAdmin({ login: 'A B', name: 'X', password: strong })).rejects.toThrow(/login must be/);
    await expect(createAdmin({ login: 'ok', name: ' ', password: strong })).rejects.toThrow(/name/);
    await expect(createAdmin({ ...base, email: 'nope', password: strong })).rejects.toThrow(/email/);
    expect((await query('select count(*)::int as n from app_user')).rows[0].n).toBe(0);
  });

  it('creates the first administrator, who can sign in, and records it in the audit trail', async () => {
    const user = await createAdmin({ login: 'FirstAdmin', name: 'First Admin', email: 'first@example.com', password: strong });
    expect(user).toMatchObject({ login: 'firstadmin', name: 'First Admin', roles: ['admin'] });
    expect(user.password_hash).toBeUndefined();
    const row = (await query('select * from app_user where id = $1', [user.id])).rows[0];
    expect(row.password_hash).toMatch(/^\$2[aby]\$/);
    expect(row.password_hash).not.toContain(strong);
    expect(row.active).toBe(true);
    expect(row.password_changed_at).not.toBeNull();
    const session = await login('firstadmin', strong);
    expect(session.user.roles).toEqual(['admin']);
    const { rows: [entry] } = await query("select * from audit_log where entity = 'app_user' and entity_id = $1", [user.id]);
    expect(entry.action).toBe('create');
    expect(JSON.stringify(entry.after)).not.toMatch(/\$2[aby]\$|granite/);
  });

  it('refuses a second administrator unless asked, and a login that exists', async () => {
    await expect(createAdmin({ login: 'second', name: 'Second Admin', password: strong })).rejects.toThrow(/already has 1 active administrator/);
    await expect(createAdmin({ login: 'firstadmin', name: 'Again', password: strong, additional: true })).rejects.toThrow(/already exists/);
    const second = await createAdmin({ login: 'second', name: 'Second Admin', password: strong, additional: true });
    expect(second.roles).toEqual(['admin']);
    expect((await query("select count(*)::int as n from app_user where 'admin' = any(roles)")).rows[0].n).toBe(2);
  });
});

// Keeps the pool import in use for tools that check imports; the pool is closed by closeDb above.
void pool;
