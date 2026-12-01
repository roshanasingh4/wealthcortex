// Lists every API route with the roles its guards name, by walking the Express router. Used by
// test/routes.security.test.js (which fails when a state-changing route has no role guard) and to print the
// route / role table for reviews:  node src/lib/routeTable.js

/** [{ method, path, roles: string[] | null, unrestrictedOnly: boolean }] for every route under /api. */
export function listRoutes(app) {
  const out = [];
  const walk = (stack, inherited) => {
    let guards = inherited;
    for (const layer of stack) {
      if (layer.route) {
        const handlers = layer.route.stack.map((l) => l.handle);
        const roleSets = [...guards, ...handlers].filter((h) => Array.isArray(h.roles)).map((h) => h.roles);
        // Several role guards on one route must all pass: the caller needs a role from each.
        const roles = roleSets.length ? roleSets.reduce((a, b) => a.filter((r) => b.includes(r))) : null;
        const unrestrictedOnly = [...guards, ...handlers].some((h) => h.unrestrictedOnly);
        for (const method of Object.keys(layer.route.methods)) {
          out.push({ method: method.toUpperCase(), path: `/api${layer.route.path}`, roles, unrestrictedOnly });
        }
      } else if (layer.handle?.stack) {
        walk(layer.handle.stack, guards);
      } else if (Array.isArray(layer.handle?.roles) || layer.handle?.unrestrictedOnly) {
        guards = [...guards, layer.handle]; // router.use(requireRole(...)) applies to everything after it
      }
    }
  };
  walk(app.router.stack, []);
  return out;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()) && process.argv[1].endsWith('routeTable.js')) {
  process.env.WC_DISABLE_SCHEDULER = '1';
  const { createApp } = await import('../app.js');
  const { pool } = await import('../db.js');
  const routes = listRoutes(await createApp());
  console.log('| Method | Path | Roles | Unrestricted users only |');
  console.log('|---|---|---|---|');
  for (const r of routes) console.log(`| ${r.method} | ${r.path} | ${r.roles ? r.roles.join(', ') : 'any signed-in user'} | ${r.unrestrictedOnly ? 'yes' : ''} |`);
  await pool.end();
}
