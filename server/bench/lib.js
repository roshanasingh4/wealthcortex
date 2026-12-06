// Load-test plumbing: starts the API as its own process against a scratch database, times requests with fetch,
// and summarises latencies. No dependencies beyond Node and the `pg` driver the server already uses.

import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Nearest-rank percentile of a list of numbers. */
export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

const round = (n, dp = 1) => (n === null || n === undefined ? null : Math.round(n * 10 ** dp) / 10 ** dp);

/** Summary of a list of samples ({ ms, dbMs, queries, bytes, status }). */
export function summarise(samples) {
  const ok = samples.filter((s) => s.status >= 200 && s.status < 400);
  const ms = ok.map((s) => s.ms);
  const db = ok.filter((s) => s.dbMs !== null).map((s) => s.dbMs);
  return {
    n: samples.length,
    errors: samples.length - ok.length,
    statuses: [...new Set(samples.filter((s) => !(s.status >= 200 && s.status < 400)).map((s) => s.status))],
    p50: round(percentile(ms, 50)), p95: round(percentile(ms, 95)), p99: round(percentile(ms, 99)), max: round(ms.length ? Math.max(...ms) : null),
    db_p50: round(percentile(db, 50)),
    app_p50: db.length ? round(Math.max(0, percentile(ms, 50) - percentile(db, 50))) : null,
    queries: round(percentile(ok.filter((s) => s.queries !== null).map((s) => s.queries), 50), 0),
    kb: round(percentile(ok.map((s) => s.bytes), 50) / 1024),
  };
}

/** Start the API on `port` against `database`. Returns { base, pid, rss(), peakRss(), resetPeak(), stop() }. */
export async function startApi({ database, port, env = {}, cwd = serverDir }) {
  if (!/^wealthcortex_load_[a-z0-9_]+$/.test(database)) throw new Error(`The benchmark only runs against a scratch database named wealthcortex_load_<name>, not "${database}"`);
  if ([4000, 5173].includes(Number(port))) throw new Error('Ports 4000 and 5173 belong to the development servers');
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd,
    env: {
      ...process.env, NODE_ENV: 'development', PORT: String(port), HOST: '127.0.0.1', PGDATABASE: database, WC_SERVER_TIMING: '1', WC_DISABLE_SCHEDULER: '1',
      LOG_REQUESTS: 'false', LOG_LEVEL: 'warn', LOGIN_RATE_PER_IP: '100000', LOGIN_RATE_PER_LOGIN: '100000', ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output = (output + d).slice(-4000); });
  child.stderr.on('data', (d) => { output = (output + d).slice(-4000); });
  let exited = false;
  child.on('exit', () => { exited = true; });
  const base = `http://127.0.0.1:${port}/api`;
  for (let i = 0; ; i += 1) {
    if (exited) throw new Error(`The API did not start:\n${output}`);
    try { if ((await fetch(`${base}/health`)).ok) break; } catch { /* not yet */ }
    if (i > 600) { child.kill('SIGKILL'); throw new Error(`The API did not answer on port ${port}:\n${output}`); }
    await sleep(100);
  }
  const rss = () => {
    try { return Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)]).toString().trim()) / 1024); } catch { return null; }
  };
  let peak = rss();
  const timer = setInterval(() => { const r = rss(); if (r > peak) peak = r; }, 250);
  timer.unref();
  return {
    base, pid: child.pid, rss, peakRss: () => peak, resetPeak: () => { peak = rss(); }, output: () => output, exited: () => exited,
    stop: async () => {
      clearInterval(timer);
      if (exited) return;
      child.kill('SIGTERM');
      for (let i = 0; i < 100 && !exited; i += 1) await sleep(100);
      if (!exited) child.kill('SIGKILL');
    },
  };
}

/**
 * One timed request. Never throws: a network failure is a sample with status 0. Uses node:http rather than fetch,
 * whose client gives up on any response that takes more than five minutes to start (a whole-firm batch step can).
 */
export async function timed(base, token, method, url, body, { form = null, timeoutMs = 3600000 } = {}) {
  const started = performance.now();
  try {
    let payload = null;
    const headers = { Authorization: `Bearer ${token}` };
    if (form) {
      const encoded = new Request('http://localhost/', { method: 'POST', body: form });
      payload = Buffer.from(await encoded.arrayBuffer());
      headers['Content-Type'] = encoded.headers.get('content-type');
    } else if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body));
      headers['Content-Type'] = 'application/json';
    }
    if (payload) headers['Content-Length'] = String(payload.length);
    const res = await new Promise((resolve, reject) => {
      const req = http.request(`${base}${url}`, { method, headers }, (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, buf: Buffer.concat(chunks) }));
        r.on('error', reject);
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)));
      req.on('error', reject);
      req.end(payload ?? undefined);
    });
    const ms = performance.now() - started;
    const st = String(res.headers['server-timing'] || '');
    const db = /db;dur=([\d.]+);desc="(\d+)"/.exec(st);
    let json = null;
    if (String(res.headers['content-type'] || '').includes('json')) { try { json = JSON.parse(res.buf.toString('utf8')); } catch { /* not JSON */ } }
    return { status: res.status, ms, dbMs: db ? Number(db[1]) : null, queries: db ? Number(db[2]) : null, bytes: res.buf.length, json, headers: res.headers };
  } catch (err) {
    return { status: 0, ms: performance.now() - started, dbMs: null, queries: null, bytes: 0, json: null, error: String(err.message || err) };
  }
}

export async function login(base, loginName, password) {
  const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login: loginName, password }) });
  const body = await res.json();
  if (!res.ok || !body.token) throw new Error(`Sign-in as ${loginName} failed (${res.status}): ${JSON.stringify(body).slice(0, 200)}`);
  return body.token;
}

/** Hardware and PostgreSQL facts for the report. */
export async function environment(db) {
  const sh = (cmd, args) => { try { return execFileSync(cmd, args).toString().trim(); } catch { return null; } };
  const settings = {};
  for (const name of ['shared_buffers', 'work_mem', 'maintenance_work_mem', 'effective_cache_size', 'max_connections', 'max_wal_size', 'synchronous_commit', 'random_page_cost', 'max_parallel_workers_per_gather', 'jit', 'fsync']) {
    settings[name] = (await db.query(`show ${name}`)).rows[0][name];
  }
  return {
    cpu: sh('sysctl', ['-n', 'machdep.cpu.brand_string']) ?? sh('sh', ['-c', "grep -m1 'model name' /proc/cpuinfo | cut -d: -f2"]),
    cores: Number(sh('sysctl', ['-n', 'hw.ncpu']) ?? sh('nproc', [])),
    memory_gb: Math.round(Number(sh('sysctl', ['-n', 'hw.memsize']) ?? 0) / 1073741824) || null,
    os: `${process.platform} ${sh('uname', ['-r'])}`,
    node: process.version,
    postgres: (await db.query('show server_version')).rows[0].server_version,
    settings,
  };
}
