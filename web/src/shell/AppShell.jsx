import { useEffect, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../lib/auth.jsx';
import { CoverageProvider } from '../lib/coverage.jsx';
import { CommandMenuProvider } from './CommandMenu.jsx';
import { Sidebar } from './Sidebar.jsx';
import { TopBar } from './TopBar.jsx';
import './shell.css';

/**
 * Sidebar, top bar, command menu and the routed page. Everything inside can call
 * useCoverage(). The page scrolls inside <main>; the sidebar and top bar stay put.
 */
export function AppShell() {
  const { user } = useAuth();
  const location = useLocation();
  const [drawer, setDrawer] = useState(false);

  useEffect(() => {
    setDrawer(false);
  }, [location.pathname]);

  // A new page starts at the top.
  useEffect(() => {
    const main = document.getElementById('wc-main');
    if (main && typeof main.scrollTo === 'function') main.scrollTo(0, 0);
  }, [location.pathname]);

  useEffect(() => {
    if (!drawer) return undefined;
    const onKey = (e) => e.key === 'Escape' && setDrawer(false);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawer]);

  return (
    <CoverageProvider storageKey={`wc_coverage:${user ? user.id : 'anon'}`}>
      <CommandMenuProvider>
        <div className="wc-shell">
          <a className="wc-skip" href="#wc-main">
            Skip to content
          </a>
          <Sidebar open={drawer} onNavigate={() => setDrawer(false)} />
          {drawer ? <div className="wc-shell__scrim" onClick={() => setDrawer(false)} /> : null}
          <div className="wc-shell__body">
            <TopBar onMenu={() => setDrawer((v) => !v)} menuOpen={drawer} />
            <main id="wc-main" className="wc-shell__main" tabIndex={-1}>
              <Outlet />
            </main>
          </div>
        </div>
      </CommandMenuProvider>
    </CoverageProvider>
  );
}
