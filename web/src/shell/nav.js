import { useMemo } from 'react';
import { useResourceMeta } from '../crud/useResourceMeta.js';
import { NAV_GROUPS, getModuleNav } from './modules.js';

/**
 * Merges module links and generated CRUD links into ordered groups:
 * `[{ group, links: [{ label, path }] }]`. Module links come first in the order
 * declared; resource links follow alphabetically. Groups not named in
 * NAV_GROUPS are appended at the end rather than dropped.
 */
export function buildNav(moduleNav, resources) {
  const groups = new Map(NAV_GROUPS.map((group) => [group, []]));
  const add = (group, link) => {
    const name = group || 'Reference';
    if (!groups.has(name)) groups.set(name, []);
    if (!groups.get(name).some((existing) => existing.path === link.path)) groups.get(name).push(link);
  };
  for (const item of moduleNav) add(item.group, { label: item.label, path: item.path });
  const generated = resources.filter((r) => !r.hidden).sort((a, b) => String(a.labelPlural || a.name).localeCompare(String(b.labelPlural || b.name)));
  for (const resource of generated) add(resource.group, { label: resource.labelPlural || resource.label || resource.name, path: `/r/${resource.name}` });
  return [...groups.entries()].filter(([, links]) => links.length).map(([group, links]) => ({ group, links }));
}

/** `{ groups, isLoading, error }` for the rail and the home page. */
export function useNav() {
  const { resources, isLoading, error } = useResourceMeta();
  const groups = useMemo(() => buildNav(getModuleNav(), resources), [resources]);
  return { groups, isLoading, error };
}
