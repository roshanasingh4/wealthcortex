import { useEffect, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../lib/auth.jsx';
import { CoverageProvider } from '../lib/coverage.jsx';
import { ContextBar } from './ContextBar.jsx';
import { Rail } from './Rail.jsx';
import './shell.css';

/** Rail, context bar and the routed page. Everything inside can call useCoverage(). */
export function AppShell() {
  const { user } = useAuth();
  const location = useLocation();
  const [drawer, setDrawer] = useState(false);

  useEffect(() => {
    setDrawer(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!drawer) return undefined;
    const onKey = (e) => e.key === 'Escape' && setDrawer(false);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawer]);

  return (
    <CoverageProvider storageKey={`wc_coverage:${user ? user.id : 'anon'}`}>
      <div className="wc-shell">
        <a className="wc-skip" href="#wc-main">
          Skip to content
        </a>
        <Rail open={drawer} onNavigate={() => setDrawer(false)} />
        {drawer ? <div className="wc-shell__scrim" onClick={() => setDrawer(false)} /> : null}
        <div className="wc-shell__body">
          <ContextBar onMenu={() => setDrawer((v) => !v)} menuOpen={drawer} />
          <main id="wc-main" className="wc-shell__main" tabIndex={-1}>
            <Outlet />
          </main>
        </div>
      </div>
    </CoverageProvider>
  );
}
