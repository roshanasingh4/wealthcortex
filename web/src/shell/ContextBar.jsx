import { useState } from 'react';
import { useAuth } from '../lib/auth.jsx';
import { scopeKind, useCoverage } from '../lib/coverage.jsx';
import { useFirmContext } from '../lib/firm.jsx';
import { formatDate, humanize, today } from '../lib/format.js';
import { Button, DateInput } from '../ui';
import { ChangePassword } from './ChangePassword.jsx';
import { CoveragePicker } from './CoveragePicker.jsx';
import { usePopover } from './usePopover.js';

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

function Caret() {
  return (
    <svg width="10" height="6" viewBox="0 0 10 6" aria-hidden="true">
      <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function AsOf() {
  const coverage = useCoverage();
  const firm = useFirmContext();
  const { open, setOpen, ref } = usePopover();
  // "Latest processed" is the firm's processing date; say which date that is.
  const latest = firm.processing_date ? `Latest processed, ${formatDate(firm.processing_date)}` : 'Latest processed';
  const pick = (value) => {
    coverage.setAsOf(value);
    setOpen(false);
  };
  return (
    <div className="wc-bar__slot" ref={ref}>
      <button type="button" className="wc-bar__control" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)}>
        <span className="wc-bar__label">As of</span>
        <span className="wc-bar__value">{coverage.as_of ? formatDate(coverage.as_of) : latest}</span>
        <Caret />
      </button>
      {open ? (
        <div className="wc-pop" role="dialog" aria-label="Change as-of date">
          <label className="wc-pop__label" htmlFor="wc-asof-date">
            Show positions as of
          </label>
          <DateInput id="wc-asof-date" value={coverage.as_of || ''} max={today()} onChange={(value) => coverage.setAsOf(value || null)} autoFocus />
          <div className="wc-pop__quick">
            <Button size="sm" onClick={() => pick(null)}>
              {firm.processing_date ? `Latest processed date, ${formatDate(firm.processing_date)}` : 'Latest processed date'}
            </Button>
            <Button size="sm" onClick={() => pick(lastMonthEnd())}>
              Last month end
            </Button>
            <Button size="sm" onClick={() => pick(lastFinancialYearEnd())}>
              Last financial year end
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function UserMenu() {
  const { user, logout } = useAuth();
  const { open, setOpen, ref } = usePopover();
  const [changing, setChanging] = useState(false);
  if (!user) return null;
  const name = user.name || user.login;
  return (
    <div className="wc-bar__slot wc-bar__slot--end" ref={ref}>
      <button type="button" className="wc-bar__control wc-bar__control--plain" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen(!open)}>
        <span className="wc-bar__value">{name}</span>
        <Caret />
      </button>
      {open ? (
        <div className="wc-pop wc-pop--end">
          <p className="wc-pop__title">{name}</p>
          <p className="wc-pop__meta">Signed in as {user.login}</p>
          {Array.isArray(user.roles) && user.roles.length ? <p className="wc-pop__meta">{user.roles.map(humanize).join(', ')}</p> : null}
          <div className="wc-pop__quick">
            <Button
              size="sm"
              onClick={() => {
                setOpen(false);
                setChanging(true);
              }}
            >
              Change password
            </Button>
            <Button size="sm" onClick={logout}>
              Sign out
            </Button>
          </div>
        </div>
      ) : null}
      <ChangePassword open={changing} onClose={() => setChanging(false)} />
    </div>
  );
}

/**
 * The strip across the top of every page. It states what the page below is
 * showing (which clients, as of which date) and is the one place to change it.
 */
export function ContextBar({ onMenu, menuOpen }) {
  const coverage = useCoverage();
  const [picking, setPicking] = useState(false);
  const kind = scopeKind(coverage.scope_kind);
  return (
    <div className="wc-bar" role="region" aria-label="Coverage and as-of date">
      <button type="button" className="wc-bar__menu" onClick={onMenu} aria-expanded={menuOpen} aria-label="Navigation">
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path d="M0 1h16M0 6h16M0 11h16" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </button>
      <div className="wc-bar__slot wc-bar__slot--grow">
        <button type="button" className="wc-bar__control" onClick={() => setPicking(true)} aria-haspopup="dialog">
          <span className="wc-bar__label">{coverage.scope_kind === 'firm' || !kind ? 'Coverage' : kind.label}</span>
          <span className="wc-bar__value">{coverage.scope_label}</span>
          <Caret />
        </button>
      </div>
      <AsOf />
      <UserMenu />
      <CoveragePicker open={picking} onClose={() => setPicking(false)} />
    </div>
  );
}
