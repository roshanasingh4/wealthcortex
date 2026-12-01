import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { Catalogue, filterCatalogue } from './Catalogue.jsx';
import { catalogue } from './fixtures.js';
import reportsModule from './index.jsx';

afterEach(() => vi.unstubAllGlobals());

const show = () => render(<Providers route="/reports"><Catalogue /></Providers>);

describe('filterCatalogue', () => {
  it('matches every word against name, description and category, dropping empty categories', () => {
    const names = (q) => filterCatalogue(catalogue.categories, q).map((c) => [c.category, c.reports.map((r) => r.code)]);
    expect(names('')).toHaveLength(3);
    expect(names('gains')).toEqual([['Income and gains', ['capital-gains']]]);
    expect(names('APPRAISAL sector')).toEqual([['Appraisal', ['portfolio-appraisal']]]);
    expect(names('appraisal')).toEqual([['Appraisal', ['portfolio-appraisal', 'holdings']]]);
    expect(names('price recent')).toEqual([['Operations', ['missing-prices']]]);
    expect(names('nothing like this')).toEqual([]);
  });
});

describe('Catalogue', () => {
  it('lists reports under their category, each linking to its run page', async () => {
    mockFetch({ 'GET /api/reports': catalogue });
    show();
    const appraisal = (await screen.findByRole('heading', { name: 'Appraisal' })).closest('section');
    expect(within(appraisal).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Portfolio appraisal', '/reports/portfolio-appraisal'], ['Holdings statement', '/reports/holdings'],
    ]);
    expect(within(appraisal).getByText('Every holding with quantity, cost and market value.')).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Appraisal', 'Income and gains', 'Operations']);
    expect(screen.getByRole('status')).toHaveTextContent('4 reports');
  });

  it('searches as the user types and says when nothing matches', async () => {
    mockFetch({ 'GET /api/reports': catalogue });
    show();
    await screen.findByRole('heading', { name: 'Appraisal' });
    const search = screen.getByRole('searchbox', { name: 'Search reports' });
    await userEvent.type(search, 'gains');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Income and gains']);
    expect(screen.getByRole('link', { name: 'Capital gains statement' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Holdings statement' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('1 report');

    await userEvent.clear(search);
    await userEvent.type(search, 'zzz');
    expect(screen.getByText('No report matches "zzz"')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 2 })).not.toBeInTheDocument();
  });

  it('shows the server error with a way to retry', async () => {
    mockFetch({ 'GET /api/reports': [500, { error: { code: 'internal', message: 'Something went wrong on the server' } }] });
    show();
    expect(await screen.findByText('Something went wrong on the server')).toBeInTheDocument();
  });
});

describe('reports module', () => {
  it('registers its screens under the Reports group', () => {
    expect(reportsModule.nav.map((n) => [n.group, n.label, n.path])).toEqual([
      ['Reports', 'Report catalogue', '/reports'], ['Reports', 'Generated reports', '/reports/library'],
      ['Reports', 'Report packs', '/reports/packs'], ['Reports', 'Report schedules', '/reports/schedules'],
    ]);
    expect(reportsModule.routes.map((r) => r.path)).toContain('/reports/:code');
  });
});
