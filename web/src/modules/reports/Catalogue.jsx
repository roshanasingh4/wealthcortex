import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { EmptyState, ErrorState, PageHeader, Spinner, TextInput, Toolbar } from '../../ui';
import { useCatalogue } from './reportApi.js';
import './reports.css';

/** Categories whose reports match every word of the search, in name, description or category. */
export function filterCatalogue(categories, q) {
  const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return categories || [];
  return (categories || [])
    .map((c) => ({
      ...c,
      reports: c.reports.filter((r) => {
        const text = `${r.name} ${r.description || ''} ${c.category}`.toLowerCase();
        return words.every((w) => text.includes(w));
      }),
    }))
    .filter((c) => c.reports.length);
}

export function Catalogue() {
  const [q, setQ] = useState('');
  const catalogue = useCatalogue();
  const categories = useMemo(() => filterCatalogue(catalogue.data?.categories, q), [catalogue.data, q]);
  const count = categories.reduce((n, c) => n + c.reports.length, 0);

  return (
    <>
      <PageHeader title="Report catalogue" description="Choose a report to set its parameters, run it on screen and download it as PDF, Excel or CSV." />
      <Toolbar>
        <TextInput type="search" className="reports-search" aria-label="Search reports" placeholder="Search reports" value={q} onChange={setQ} />
        {catalogue.data ? <span className="muted" role="status">{count === 1 ? '1 report' : `${count} reports`}</span> : null}
      </Toolbar>
      {catalogue.isPending ? <Spinner label="Loading reports" /> : null}
      {catalogue.error ? <ErrorState error={catalogue.error} onRetry={catalogue.refetch} /> : null}
      {catalogue.data && !categories.length ? (
        q
          ? <EmptyState title={`No report matches "${q}"`} description="Try fewer words, or clear the search to see every report." />
          : <EmptyState title="No reports are available to you" description="Ask an administrator which roles you need." />
      ) : null}
      <div className="stack-lg">
        {categories.map((c) => (
          <section key={c.category} aria-labelledby={`reports-cat-${c.category.replace(/\W+/g, '-')}`}>
            <h2 className="reports-category" id={`reports-cat-${c.category.replace(/\W+/g, '-')}`}>{c.category}</h2>
            <ul className="reports-list">
              {c.reports.map((r) => (
                <li key={r.code} className="reports-list__item">
                  <Link className="reports-list__name" to={`/reports/${r.code}`}>{r.name}</Link>
                  <span className="reports-list__desc">{r.description}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </>
  );
}
