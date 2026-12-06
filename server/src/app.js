import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { registerAuthRoutes, requireAuth } from './auth.js';
import * as dbApi from './db.js';
import { config } from './config.js';
import { errorMiddleware, HttpError, setDeniedHandler } from './http.js';
import { allResources, clearResources, publicResource, registerResource } from './lib/crud.js';
import { readyHandler } from './lib/health.js';
import { log, requestLog } from './lib/logger.js';
import { getParam } from './lib/params.js';
import { cors, securityEvent, securityHeaders } from './lib/security.js';
import { serveWebApp } from './lib/webapp.js';

// Routes whose JSON bodies are legitimately large (many rows in one call). Everything else gets the small default.
// A module can add its own with `largeBodyRoutes: ['/things/bulk']` (paths under /api, exact match).
const LARGE_JSON_ROUTES = ['/transactions/batch', '/prices/bulk', '/corporate-actions/bulk', '/recon/breaks/bulk'];

const modulesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'modules');

export async function loadModules() {
  const names = fs.readdirSync(modulesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(modulesDir, d.name, 'index.js')))
    .map((d) => d.name)
    // WC_ONLY_MODULES=org,admin,fees limits what is loaded (used when several people test in parallel).
    .filter((name) => !process.env.WC_ONLY_MODULES || process.env.WC_ONLY_MODULES.split(',').map((s) => s.trim()).includes(name))
    .sort();
  const mods = [];
  for (const name of names) {
    const mod = (await import(pathToFileURL(path.join(modulesDir, name, 'index.js')).href)).default;
    if (mod) mods.push(mod);
  }
  return mods;
}

export async function createApp() {
  clearResources();
  const mods = await loadModules();
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag'); // responses are never cached, and ETags of client data are fingerprints of it
  app.set('trust proxy', config.trustProxy);
  app.set('query parser', 'simple'); // flat keys only: no nested objects built from query strings
  app.use(requestLog()); // request id on every response; one log line per request when LOG_REQUESTS is on
  app.use(securityHeaders());
  app.use(cors());

  // Refused actions are part of the audit trail.
  setDeniedHandler((req, err) => {
    if (req.user) securityEvent('permission_denied', { req, detail: { message: String(err.message).slice(0, 200) } });
  });

  const largeRoutes = new Set([...LARGE_JSON_ROUTES, ...mods.flatMap((m) => m.largeBodyRoutes || [])].map((p) => `/api${p}`));
  const jsonSmall = express.json({ limit: config.jsonLimit });
  const jsonLarge = express.json({ limit: config.jsonLimitLarge });
  app.use((req, res, next) => (largeRoutes.has(req.path.replace(/\/+$/, '')) ? jsonLarge : jsonSmall)(req, res, next));
  // Load tests only: a Server-Timing header with the time each request spent waiting for the database (db.js).
  if (process.env.WC_SERVER_TIMING === '1') app.use(dbApi.serverTiming());

  const pub = express.Router();
  pub.get('/health', (req, res) => res.json({ ok: true }));
  // Readiness: the database answers and its migrations match this build (lib/health.js).
  pub.get('/ready', readyHandler(dbApi, { onProblem: (message) => log.warn(message) }));
  registerAuthRoutes(pub);
  app.use('/api', pub);

  const router = express.Router();
  router.use(requireAuth);
  router.use((req, res, next) => {
    req.db = dbApi.pool;
    next();
  });

  const ctx = { db: dbApi, modules: mods };
  // Resources first so that ref labels resolve regardless of module order.
  for (const mod of mods) for (const def of mod.resources || []) registerResource(router, def);
  for (const mod of mods) if (mod.register) await mod.register(router, ctx);

  router.get('/meta/context', async (req, res, next) => {
    try {
      const { rows } = await dbApi.query('select name, short_name, base_currency, processing_date from firm order by id limit 1');
      // allow_self_approval is sent so that screens offer Approve to the maker only when the firm allows it.
      const allowSelfApproval = (await getParam(dbApi, 'allow_self_approval', false)) === true;
      res.json({ ...(rows[0] ?? { name: null, short_name: null, base_currency: 'INR', processing_date: null }), allow_self_approval: allowSelfApproval });
    } catch (err) {
      next(err);
    }
  });
  router.get('/meta/resources', (req, res) => res.json(allResources().map(publicResource)));
  router.use((req, res, next) => next(new HttpError(404, 'not_found', `No such endpoint: ${req.method} ${req.originalUrl.split('?')[0].slice(0, 200)}`)));

  app.use('/api', router);
  // With WEB_DIST set, the built web app is served from this origin (lib/webapp.js). /api never reaches it.
  if (config.webDist) serveWebApp(app, config.webDist);
  // Nothing but the API lives here: any other path is a JSON 404, not Express's HTML page.
  app.use((req, res, next) => next(new HttpError(404, 'not_found', 'Not found')));
  app.use(errorMiddleware);
  return app;
}
