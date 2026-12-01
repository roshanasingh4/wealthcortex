import { useMemo } from 'react';
import { useResourceMeta } from '../crud/useResourceMeta.js';
import { useAuth } from '../lib/auth.jsx';
import { can } from '../lib/permissions.js';
import { NAV_GROUPS, getModuleNav } from './modules.js';

/** Position of a link that does not give an `order`: after the ordered module links, before the generated ones. */
const DEFAULT_ORDER = 100;
const RESOURCE_ORDER = 1000;

/**
 * Merges module links and generated CRUD links into ordered groups:
 * `[{ group, links: [{ label, path }] }]`. Within a group, links are sorted by their optional
 * `order` (lower first); module links without one keep the order they were declared in and
 * come next; generated resource links follow alphabetically. A resource marked `hidden` by
 * the server gets no link (a module provides a purpose-built screen for it), but its generic
 * pages under `/r/<name>` still work. Groups not named in NAV_GROUPS are appended at the end
 * rather than dropped.
 * A module link may name a `permission` (an action in lib/permissions.js): with `user` given,
 * links to pages the user's roles cannot open are left out. (A page refused for coverage, not
 * role, keeps its link: the page itself explains.)
 */
export function buildNav(moduleNav, resources, user) {
  const groups = new Map(NAV_GROUPS.map((group) => [group, []]));
  let seq = 0;
  const add = (group, link, order) => {
    const name = group || 'Reference';
    if (!groups.has(name)) groups.set(name, []);
    if (!groups.get(name).some((existing) => existing.path === link.path)) groups.get(name).push({ ...link, order, seq: (seq += 1) });
  };
  for (const item of moduleNav) {
    if (user && item.permission && !can(user, item.permission).allowed) continue;
    add(item.group, { label: item.label, path: item.path }, Number.isFinite(item.order) ? item.order : DEFAULT_ORDER);
  }
  const generated = resources.filter((r) => !r.hidden).sort((a, b) => String(a.labelPlural || a.name).localeCompare(String(b.labelPlural || b.name)));
  for (const resource of generated) add(resource.group, { label: resource.labelPlural || resource.label || resource.name, path: `/r/${resource.name}` }, RESOURCE_ORDER);
  return [...groups.entries()]
    .filter(([, links]) => links.length)
    .map(([group, links]) => ({ group, links: links.sort((a, b) => a.order - b.order || a.seq - b.seq).map(({ label, path }) => ({ label, path })) }));
}

/**
 * The one link to highlight for a location: the longest link path that is the location itself
 * or a parent of it, so `/transactions/new` lights "New transaction" and not "Transactions" too.
 * Returns the path, or null when no link matches.
 */
export function activePath(groups, pathname) {
  let best = null;
  for (const group of groups) {
    for (const link of group.links) {
      const match = link.path === '/' ? pathname === '/' : pathname === link.path || pathname.startsWith(`${link.path}/`);
      if (match && (best === null || link.path.length > best.length)) best = link.path;
    }
  }
  return best;
}

/** `{ groups, isLoading, error }` for the rail and the home page. */
export function useNav() {
  const { resources, isLoading, error } = useResourceMeta();
  const { user } = useAuth();
  const groups = useMemo(() => buildNav(getModuleNav(), resources, user), [resources, user]);
  return { groups, isLoading, error };
}
