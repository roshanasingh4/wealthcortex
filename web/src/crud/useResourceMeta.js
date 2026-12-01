import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api.js';

function normalize(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.resources)) return data.resources;
  if (data && Array.isArray(data.rows)) return data.rows;
  return [];
}

/**
 * CRUD resource definitions from `GET /api/meta/resources`, fetched once per session.
 *
 *   const { resources, isLoading, error } = useResourceMeta();
 *   const { resource } = useResourceMeta('brokers');   // null if there is no such resource
 */
export function useResourceMeta(name) {
  const query = useQuery({
    queryKey: ['meta', 'resources'],
    queryFn: () => api.get('/meta/resources'),
    staleTime: Infinity,
    retry: 1,
  });
  const resources = useMemo(() => normalize(query.data), [query.data]);
  const resource = useMemo(() => (name ? resources.find((item) => item.name === name) || null : null), [resources, name]);
  return { resources, resource, isLoading: query.isPending, error: query.error, refetch: query.refetch };
}
