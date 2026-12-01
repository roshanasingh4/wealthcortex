import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { FIRM_WIDE_MESSAGE, noteForbidden, resetAccess } from '../lib/access.js';
import { Providers, mockFetch } from '../test/helpers.jsx';
import AuthedApp from './AuthedApp.jsx';

const at = (route, user) => render(<Providers route={route} user={user}><AuthedApp /></Providers>);
const base = { 'GET /api/meta/resources': [], 'GET /api/meta/context': { name: 'Test firm', base_currency: 'INR', processing_date: '2026-03-12' } };

describe('pages that need a permission', () => {
  it('show the no-access page to a role the server refuses, without mounting the page or calling its API', async () => {
    const fetchMock = mockFetch(base);
    at('/admin/security-events', { id: 9, login: 'view', name: 'Viewer', roles: ['viewer'] });
    expect(await screen.findByRole('heading', { name: 'Security events' })).toBeInTheDocument();
    expect(screen.getByText('You do not have access to this page')).toBeInTheDocument();
    expect(screen.getByText(/Only compliance and administrators can open this page\./)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/admin/security-events'))).toBe(false);
  });

  it('explain a firm-wide page to a user limited to some clients once that is known', async () => {
    mockFetch(base);
    noteForbidden(FIRM_WIDE_MESSAGE);
    try {
      at('/reconciliation', { id: 5, login: 'rm', name: 'Relationship manager', roles: ['relationship_manager'] });
      expect(await screen.findByRole('heading', { name: 'Reconciliation' })).toBeInTheDocument();
      expect(screen.getByText(/This covers every client, and your access is limited to some of them\./)).toBeInTheDocument();
    } finally {
      resetAccess();
    }
  });

  it('open for a user who may', async () => {
    mockFetch({ ...base, 'GET /api/admin/users/lookup': [], 'GET /api/admin/security-events': { rows: [], total: 0, page: 1, pageSize: 50 } });
    at('/admin/security-events', { id: 1, login: 'admin', name: 'Admin', roles: ['admin'] });
    expect(await screen.findByText('Nothing has been refused')).toBeInTheDocument();
  });
});
