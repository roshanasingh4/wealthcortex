import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { registerAuthRoutes, requireAuth } from './auth.js';
import * as dbApi from './db.js';
import { errorMiddleware, HttpError } from './http.js';
import { allResources, clearResources, publicResource, registerResource } from './lib/crud.js';
import { getParam } from './lib/params.js';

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
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '5mb' }));

  const pub = express.Router();
  pub.get('/health', (req, res) => res.json({ ok: true }));
  registerAuthRoutes(pub);
  app.use('/api', pub);

  const router = express.Router();
  router.use(requireAuth);
  router.use((req, res, next) => {
    req.db = dbApi.pool;
    next();
  });

  const mods = await loadModules();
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
  router.use((req, res, next) => next(new HttpError(404, 'not_found', `No such endpoint: ${req.method} ${req.originalUrl.split('?')[0]}`)));

  app.use('/api', router);
  app.use(errorMiddleware);
  return app;
}
