import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { getToken } from './lib/api.js';
import { AuthProvider, useAuth } from './lib/auth.jsx';
import { loginPath } from './lib/returnTo.js';
import { ThemeProvider } from './lib/theme.jsx';
import { ErrorBoundary } from './shell/ErrorBoundary.jsx';
import { Login } from './shell/Login.jsx';
import { ShellSkeleton } from './shell/PageSkeleton.jsx';
// Named files, not the 'ui' index: the sign-in page should not pull in the whole design system.
import { Spinner } from './ui/feedback.jsx';
import { ToastProvider, useToast } from './ui/Toast.jsx';
import './shell/boot.css';

// The application behind the sign-in (frame, modules, CRUD screens) is a chunk of its
// own. Someone with a session starts fetching it at once, alongside the session check.
const loadApp = () => import('./shell/AuthedApp.jsx');
const AuthedApp = lazy(loadApp);
if (getToken()) loadApp().catch(() => {});
// Setting up two-step sign-in when a role requires it: rarely needed, so a chunk of its own.
const MfaRequired = lazy(() => import('./shell/MfaRequired.jsx'));

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30 * 1000,
        refetchOnWindowFocus: false,
        // Retrying a 4xx never helps; retry once for network and server faults.
        retry: (count, error) => count < 1 && (!error || !error.status || error.status >= 500),
      },
    },
  });
}

/**
 * Lets signed-in users through. Anyone else goes to the sign-in page, which brings them
 * back to the page they wanted (`return_to`): after a deep link, and after a session
 * that expired under them, which also says so in a toast. Signing out goes to a plain
 * sign-in page.
 */
function RequireAuth({ children }) {
  const { status, ended, user } = useAuth();
  const location = useLocation();
  const toast = useToast();
  const told = useRef(false);

  useEffect(() => {
    if (status === 'authed') told.current = false;
    else if (status === 'anon' && ended === 'expired' && !told.current) {
      told.current = true;
      toast.info('Your session has ended', { description: 'Sign in again to carry on where you left off.', duration: 8000 });
    }
  }, [status, ended, toast]);

  if (status === 'loading') {
    return (
      <div className="wc-boot">
        <Spinner label="Checking your session" />
      </div>
    );
  }
  if (status !== 'authed') {
    const from = location.pathname + location.search + location.hash;
    return <Navigate to={ended === 'logout' ? '/login' : loginPath(from)} replace state={ended === 'logout' ? null : { from }} />;
  }
  // A role that requires two-step sign-in: until it is set up the server refuses everything else, so the
  // application is not loaded at all and the set-up screen stands in its place.
  if (user && user.mfa_setup_required) {
    return (
      <Suspense fallback={<div className="wc-boot"><Spinner label="Loading" /></div>}>
        <MfaRequired />
      </Suspense>
    );
  }
  return children;
}

export default function App() {
  const [queryClient] = useState(makeQueryClient);
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <BrowserRouter>
            <ToastProvider>
              <AuthProvider>
                <Routes>
                  <Route path="/login" element={<Login />} />
                  <Route
                    path="/*"
                    element={
                      <RequireAuth>
                        <Suspense fallback={<ShellSkeleton />}>
                          <AuthedApp />
                        </Suspense>
                      </RequireAuth>
                    }
                  />
                </Routes>
              </AuthProvider>
            </ToastProvider>
          </BrowserRouter>
        </ThemeProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}
