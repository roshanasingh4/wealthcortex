import { Fragment, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';
import { Bell, Calendar, ChevronDown, ChevronRight, CircleCheck, Menu, Moon, Sun, Users } from 'lucide-react';
import { api } from '../lib/api.js';
import { scopeKind, useCoverage } from '../lib/coverage.jsx';
import { useFirmContext } from '../lib/firm.jsx';
import { formatDate, today } from '../lib/format.js';
import { useTheme } from '../lib/theme.jsx';
import { Button, DateInput, IconButton, Popover, cx } from '../ui';
import { usePageTitle } from '../ui/pageTitle.js';
import { CoveragePanel } from './CoveragePicker.jsx';
import { activePath, useNav } from './nav.js';

const pad = (n) => String(n).padStart(2, '0');

function lastMonthEnd() {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), 0);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// The Indian financial year closes on 31 March.
function lastFinancialYearEnd() {
  const now = new Date();
  const passed = now.getMonth() > 2;
  return `${passed ? now.getFullYear() : now.getFullYear() - 1}-03-31`;
}

/** Where the page sits: group, then the navigation link, then the page's own title. */
function Breadcrumbs() {
  const { groups } = useNav();
  const { pathname } = useLocation();
  const title = usePageTitle();
  const crumbs = useMemo(() => {
    const path = activePath(groups, pathname);
    const out = [];
    if (path) {
      const group = groups.find((g) => g.links.some((link) => link.path === path));
      const link = group.links.find((l) => l.path === path);
      out.push({ label: group.group });
      out.push({ label: link.label, to: link.path });
    }
    const last = out[out.length - 1];
    if (title && (!last || last.label !== title)) out.push({ label: title });
    else if (last && pathname === last.to) delete last.to;
    return out;
  }, [groups, pathname, title]);

  if (!crumbs.length) return <span className="wc-topbar__crumbs" />;
  return (
    <nav className="wc-crumbs wc-topbar__crumbs" aria-label="Breadcrumb">
      {crumbs.map((crumb, index) => (
        <Fragment key={`${index}-${crumb.label}`}>
          {index ? <ChevronRight size={12} strokeWidth={2} aria-hidden="true" /> : null}
          {crumb.to && index < crumbs.length - 1 ? (
            <Link to={crumb.to}>{crumb.label}</Link>
          ) : (
            <span aria-current={index === crumbs.length - 1 ? 'page' : undefined}>{crumb.label}</span>
          )}
        </Fragment>
      ))}
    </nav>
  );
}

function CoveragePill() {
  const coverage = useCoverage();
  const [open, setOpen] = useState(false);
  const kind = scopeKind(coverage.scope_kind);
  const scoped = coverage.scope_kind !== 'firm' && kind;
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="end"
      label="Change coverage"
      className="wc-covpop"
      padded={false}
      trigger={
        <button type="button" className={cx('wc-pill', scoped && 'is-set')}>
          <Users size={14} strokeWidth={1.75} aria-hidden="true" />
          <span className="wc-pill__label">{scoped ? kind.label : 'Coverage'}</span>
          <span className="wc-pill__value">{coverage.scope_label}</span>
          <ChevronDown className="wc-pill__chevron" size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      }
    >
      <CoveragePanel onDone={() => setOpen(false)} active={open} />
    </Popover>
  );
}

function AsOfPill() {
  const coverage = useCoverage();
  const firm = useFirmContext();
  const [open, setOpen] = useState(false);
  // "Latest processed" is the firm's processing date; say which date that is.
  const latest = firm.processing_date ? `Latest processed, ${formatDate(firm.processing_date)}` : 'Latest processed';
  const pick = (value) => {
    coverage.setAsOf(value);
    setOpen(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="end"
      label="Change as-of date"
      width={264}
      trigger={
        <button type="button" className={cx('wc-pill', coverage.as_of && 'is-set')}>
          <Calendar size={14} strokeWidth={1.75} aria-hidden="true" />
          <span className="wc-pill__label">As of</span>
          <span className="wc-pill__value">{coverage.as_of ? formatDate(coverage.as_of) : latest}</span>
          <ChevronDown className="wc-pill__chevron" size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      }
    >
      <label className="wc-popover__title" htmlFor="wc-asof-date" style={{ display: 'block' }}>
        Show positions as of
      </label>
      <DateInput id="wc-asof-date" data-autofocus="" value={coverage.as_of || ''} max={today()} onChange={(value) => coverage.setAsOf(value || null)} />
      <div className="wc-asof__quick">
        <Button size="sm" variant="ghost" onClick={() => pick(null)}>
          {firm.processing_date ? `Latest processed date, ${formatDate(firm.processing_date)}` : 'Latest processed date'}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => pick(lastMonthEnd())}>
          Last month end
        </Button>
        <Button size="sm" variant="ghost" onClick={() => pick(lastFinancialYearEnd())}>
          Last financial year end
        </Button>
      </div>
    </Popover>
  );
}

/** A count that is quietly absent when its endpoint does not answer (a module that is not installed). */
function useCount(key, path, pick) {
  const query = useQuery({ queryKey: key, queryFn: () => api.get(path), retry: false, staleTime: 60 * 1000, refetchInterval: 2 * 60 * 1000 });
  if (!query.data) return 0;
  const n = Number(pick(query.data));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function CountButton({ icon, label, to, count }) {
  const text = count > 99 ? '99+' : String(count);
  return (
    <IconButton icon={icon} to={to} label={count ? `${label}: ${count} ${label === 'Alerts' ? 'open' : 'pending'}` : label} className="wc-topbar__count">
      {count ? (
        <span className="wc-topbar__badge" aria-hidden="true">
          {text}
        </span>
      ) : null}
    </IconButton>
  );
}

/**
 * The 48px bar across the top of every page: breadcrumbs on the left; on the right the
 * coverage and as-of pills (the one place those are chosen), the approvals and alerts
 * shortcuts with their counts, and the theme switch.
 * `onMenu` / `menuOpen` drive the navigation drawer on narrow screens.
 */
export function TopBar({ onMenu, menuOpen }) {
  const { resolved, toggle } = useTheme();
  const alerts = useCount(['alerts', 'summary'], '/alerts/summary', (data) => data.open);
  const approvals = useCount(['approvals', 'summary'], '/approvals/summary', (data) => (Array.isArray(data) ? data.reduce((sum, row) => sum + (Number(row.pending) || 0), 0) : data.pending));
  return (
    <header className="wc-topbar">
      <IconButton className="wc-topbar__menu" icon={Menu} label="Navigation" tooltip={false} onClick={onMenu} aria-expanded={menuOpen} />
      <Breadcrumbs />
      <div className="wc-topbar__context" role="region" aria-label="Coverage and as-of date">
        <CoveragePill />
        <AsOfPill />
      </div>
      <div className="wc-topbar__tools">
        <CountButton icon={CircleCheck} label="Approvals" to="/approvals" count={approvals} />
        <CountButton icon={Bell} label="Alerts" to="/alerts" count={alerts} />
        <IconButton icon={resolved === 'dark' ? Sun : Moon} label={resolved === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} onClick={toggle} />
      </div>
    </header>
  );
}
