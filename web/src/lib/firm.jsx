import { useQuery } from '@tanstack/react-query';
import { api } from './api.js';
import { useAuth } from './auth.jsx';

const EMPTY = { name: null, short_name: null, base_currency: null, processing_date: null };

/**
 * The firm this installation belongs to, from `GET /api/meta/context`. It is
 * fetched once after sign-in and shared by every caller.
 *
 *   const firm = useFirmContext();
 *   firm.name              'Example Wealth Advisors Private Limited', or null
 *   firm.short_name        'Example Wealth', or null
 *   firm.display_name      short name, else name, else null
 *   firm.base_currency     'INR'
 *   firm.processing_date   'YYYY-MM-DD': what "latest processed" means today, or null
 *   firm.allow_self_approval  true when the firm lets a checker approve their own change (parameter, default false)
 *   firm.isLoading
 */
export function useFirmContext() {
  const { status } = useAuth();
  const query = useQuery({
    queryKey: ['meta', 'context'],
    queryFn: () => api.get('/meta/context'),
    enabled: status === 'authed',
    staleTime: Infinity,
    retry: 1,
  });
  const data = query.data || EMPTY;
  return {
    name: data.name || null,
    short_name: data.short_name || null,
    display_name: data.short_name || data.name || null,
    base_currency: data.base_currency || null,
    processing_date: data.processing_date || null,
    allow_self_approval: data.allow_self_approval === true,
    isLoading: query.isPending && status === 'authed',
  };
}
