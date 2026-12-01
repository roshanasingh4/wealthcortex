import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArrowRight, BookOpen, Briefcase, Building2, ChartLine, ChartPie, FileText, History, Landmark, Layers, Receipt, SearchX, ShieldCheck, TrendingUp, Workflow } from 'lucide-react';
import { api } from '../../lib/api.js';
import { EmptyState, ErrorState, FilterBar, PageHeader, SearchInput, Skeleton, cx } from '../../ui';
import { allReports, useCatalogue } from './reportApi.js';
import './reports.css';

const CATEGORY_ICONS = {
  Appraisal: Briefcase,
  Accounting: BookOpen,
  'Income and gains': TrendingUp,
  Performance: ChartLine,
  'Fixed income': Landmark,
  Allocation: ChartPie,
  Management: Building2,
  Fees: Receipt,
  Fund: Layers,
  Compliance: ShieldCheck,
  Operations: Workflow,
};

/** The icon that stands for a report category. */
export const categoryIcon = (category) => CATEGORY_ICONS[category] || FileText;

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

const slug = (text) => text.replace(/\W+/g, '-');

function ReportCard({ report, category }) {
  const Icon = categoryIcon(category);
  return (
    <li className="reports-card">
      <span className="reports-card__icon" aria-hidden="true">
        <Icon size={16} strokeWidth={1.75} />
      </span>
      <span className="reports-card__text">
        <Link className="reports-card__name" to={`/reports/${report.code}`}>{report.name}</Link>
        <span className="reports-card__desc">{report.description}</span>
      </span>
      <span className="reports-card__run" aria-hidden="true">
        Run
        <ArrowRight size={14} strokeWidth={1.75} />
      </span>
    </li>
  );
}

function CatalogueSkeleton() {
  return (
    <div className="reports-gallery" role="status">
      <span className="visually-hidden">Loading reports</span>
      {[6, 3].map((n, s) => (
        <div key={s} className="reports-group" aria-hidden="true">
          <div className="reports-group__head"><Skeleton width={140} height={16} /></div>
          <div className="reports-cards">
            {Array.from({ length: n }, (_, i) => (
              <div key={i} className="reports-card">
                <Skeleton width={32} height={32} radius="var(--radius-md)" />
                <span className="reports-card__text">
                  <Skeleton width="55%" height={12} />
                  <Skeleton width="90%" height={10} />
                </span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

export function Catalogue() {
  const [q, setQ] = useState('');
  const [only, setOnly] = useState('');
  const catalogue = useCatalogue();
  // The newest files in the library say which reports this firm actually runs.
  const recentRuns = useQuery({ queryKey: ['reports', 'runs', 'recent'], queryFn: () => api.get('/reports/runs', { pageSize: 30 }), retry: false, staleTime: 60000 });

  const all = catalogue.data?.categories;
  const searched = useMemo(() => filterCatalogue(all, q), [all, q]);
  const categories = only ? searched.filter((c) => c.category === only) : searched;
  const count = categories.reduce((n, c) => n + c.reports.length, 0);

  const recent = useMemo(() => {
    const byCode = new Map(allReports(catalogue.data).map((r) => [r.code, r]));
    const seen = new Set();
    const out = [];
    for (const run of recentRuns.data?.rows || []) {
      const report = byCode.get(run.code);
      if (!report || seen.has(run.code)) continue;
      seen.add(run.code);
      out.push(report);
      if (out.length === 4) break;
    }
    return out;
  }, [catalogue.data, recentRuns.data]);

  return (
    <>
      <PageHeader title="Report catalogue" description="Pick a report, set its parameters, then run it on screen or export it as PDF, Excel or CSV." />
      <FilterBar aria-label="Find a report" actions={catalogue.data ? <span className="reports-count" role="status">{count === 1 ? '1 report' : `${count} reports`}</span> : null}>
        <SearchInput className="reports-search" aria-label="Search reports" placeholder="Search reports" value={q} onChange={setQ} />
      </FilterBar>
      {all?.length ? (
        <div className="reports-cats" role="group" aria-label="Category">
          <button type="button" className={cx('reports-cat', !only && 'is-on')} aria-pressed={!only} onClick={() => setOnly('')}>
            All
          </button>
          {all.map((c) => {
            const Icon = categoryIcon(c.category);
            const on = only === c.category;
            return (
              <button key={c.category} type="button" className={cx('reports-cat', on && 'is-on')} aria-pressed={on} onClick={() => setOnly(on ? '' : c.category)}>
                <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
                {c.category}
                <span className="reports-cat__n">{c.reports.length}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {catalogue.isPending ? <CatalogueSkeleton /> : null}
      {catalogue.error ? <ErrorState error={catalogue.error} onRetry={catalogue.refetch} /> : null}
      {catalogue.data && !categories.length ? (
        q
          ? <EmptyState icon={SearchX} title={`No report matches "${q}"`} description="Try fewer words, or clear the search to see every report." />
          : <EmptyState icon={FileText} title="No reports are available to you" description="Ask an administrator which roles you need." />
      ) : null}

      <div className="reports-gallery">
        {recent.length && !q && !only ? (
          <section className="reports-group" aria-labelledby="reports-recent">
            <div className="reports-group__head">
              <History size={16} strokeWidth={1.75} aria-hidden="true" />
              <h2 className="reports-group__title" id="reports-recent">Recently run</h2>
            </div>
            <ul className="reports-cards">
              {recent.map((r) => <ReportCard key={r.code} report={r} category={r.category} />)}
            </ul>
          </section>
        ) : null}
        {categories.map((c) => {
          const Icon = categoryIcon(c.category);
          return (
            <section key={c.category} className="reports-group" aria-labelledby={`reports-cat-${slug(c.category)}`}>
              <div className="reports-group__head">
                <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                <h2 className="reports-group__title" id={`reports-cat-${slug(c.category)}`}>{c.category}</h2>
                <span className="reports-group__n" aria-hidden="true">{c.reports.length}</span>
              </div>
              <ul className="reports-cards">
                {c.reports.map((r) => <ReportCard key={r.code} report={r} category={c.category} />)}
              </ul>
            </section>
          );
        })}
      </div>
    </>
  );
}
