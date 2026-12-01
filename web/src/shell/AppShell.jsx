import { Suspense, useEffect, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../lib/auth.jsx';
import { CoverageProvider } from '../lib/coverage.jsx';
import { setBreadcrumb } from '../ui/pageTitle.js';
import { CommandMenuProvider } from './CommandMenu.jsx';
import { ErrorBoundary } from './ErrorBoundary.jsx';
import { PageSkeleton } from './PageSkeleton.jsx';
import { TopProgress } from './TopProgress.jsx';
import { Shortcuts } from './Shortcuts.jsx';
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

  // A new page starts at the top, without the last page's breadcrumb or tab title.
  useEffect(() => {
    const main = document.getElementById('wc-main');
    if (main && typeof main.scrollTo === 'function') main.scrollTo(0, 0);
    return () => {
      setBreadcrumb('');
      document.title = 'WealthCortex';
    };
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
            <TopProgress />
            <main id="wc-main" className="wc-shell__main" tabIndex={-1}>
              {/* A page that fails to draw leaves the frame standing; going elsewhere clears it. */}
              <ErrorBoundary inline resetKey={location.pathname}>
                <Suspense fallback={<PageSkeleton />}>
                  <Outlet />
                </Suspense>
              </ErrorBoundary>
            </main>
          </div>
        </div>
        <Shortcuts />
      </CommandMenuProvider>
    </CoverageProvider>
  );
}
