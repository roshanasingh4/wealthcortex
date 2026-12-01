// Module discovery. Every folder under src/modules with an index.jsx is loaded;
// there is no central list to edit. Nothing here runs at import time, because
// modules may import shell helpers (an import cycle that is safe only if lazy).

const found = import.meta.glob('../modules/*/index.jsx', { eager: true });

/** Navigation groups in display order (see docs/architecture.md). */
export const NAV_GROUPS = ['Overview', 'Clients', 'Securities', 'Transactions', 'Portfolio', 'Trading', 'Operations', 'Reports', 'Compliance', 'Reference', 'Administration'];

let cache = null;

export function getModules() {
  if (!cache) {
    cache = Object.keys(found)
      .sort()
      .map((file) => {
        const definition = found[file].default || {};
        return { name: file.split('/').slice(-2, -1)[0], nav: definition.nav || [], routes: definition.routes || [] };
      });
  }
  return cache;
}

/** Every `{ path, element, permission? }` declared by a module. A route with a `permission` shows the no-access page to users without it. */
export function getModuleRoutes() {
  return getModules().flatMap((module) => module.routes);
}

/**
 * Every `{ group, label, path, order?, permission? }` declared by a module (`order`: position within
 * the group, lower first; `permission`: an action in lib/permissions.js the page needs).
 */
export function getModuleNav() {
  return getModules().flatMap((module) => module.nav);
}
