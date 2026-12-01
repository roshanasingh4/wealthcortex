import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { ResourceForm } from './crud/ResourceForm.jsx';
import { ResourceList } from './crud/ResourceList.jsx';
import { AuthProvider, useAuth } from './lib/auth.jsx';
import { ThemeProvider } from './lib/theme.jsx';
import { AppShell } from './shell/AppShell.jsx';
import { Login } from './shell/Login.jsx';
import { getModuleRoutes } from './shell/modules.js';
import { NotFound } from './shell/NotFound.jsx';
import { StyleGuide } from './shell/StyleGuide.jsx';
import { Spinner, ToastProvider } from './ui';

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

function RequireAuth({ children }) {
  const { status } = useAuth();
  const location = useLocation();
  if (status === 'loading') {
    return (
      <div className="wc-boot">
        <Spinner label="Checking your session" />
      </div>
    );
  }
  if (status !== 'authed') return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  return children;
}

export default function App() {
  const [queryClient] = useState(makeQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
      <BrowserRouter>
        <ToastProvider>
          <AuthProvider>
            <Routes>
              <Route path="/login" element={<Login />} />
              <Route
                element={
                  <RequireAuth>
                    <AppShell />
                  </RequireAuth>
                }
              >
                {getModuleRoutes().map((route) => (
                  <Route key={route.path} path={route.path} element={route.element} />
                ))}
                <Route path="/styleguide" element={<StyleGuide />} />
                <Route path="/r/:resource" element={<ResourceList />} />
                <Route path="/r/:resource/new" element={<ResourceForm />} />
                <Route path="/r/:resource/:id" element={<ResourceForm />} />
                <Route path="*" element={<NotFound />} />
              </Route>
            </Routes>
          </AuthProvider>
        </ToastProvider>
      </BrowserRouter>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
