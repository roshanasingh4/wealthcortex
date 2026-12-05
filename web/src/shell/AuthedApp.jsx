import { Suspense, lazy } from 'react';
import { Route, Routes } from 'react-router-dom';
import { ResourceForm } from '../crud/ResourceForm.jsx';
import { ResourceList } from '../crud/ResourceList.jsx';
import { usePermission } from '../lib/permissions.js';
import { NoAccess } from '../ui/feedback.jsx';
import { PageHeader } from '../ui/layout.jsx';
import { AppShell } from './AppShell.jsx';
import { getModuleRoutes } from './modules.js';
import { NotFound } from './NotFound.jsx';
import { PageSkeleton } from './PageSkeleton.jsx';
import { Security } from './Security.jsx';

// Everything behind the sign-in: the frame, every module's routes and the generic CRUD
// screens. App.jsx loads this file on demand, so the sign-in page ships without it.
// The style guide is a further chunk: only administrators open it.
const StyleGuide = lazy(() => import('./StyleGuide.jsx').then((module) => ({ default: module.StyleGuide })));

/**
 * A page that needs a permission (see lib/permissions.js). Without it the page is not
 * mounted at all, so none of its requests are sent and refused: the user gets the page title
 * and the reason instead.
 */
function Guarded({ permission, title, children }) {
  const { allowed, reason } = usePermission(permission, { what: 'open this page' });
  if (allowed) return children;
  return (
    <>
      <PageHeader title={title || 'No access'} />
      <NoAccess title="You do not have access to this page" reason={reason} />
    </>
  );
}

export default function AuthedApp() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        {getModuleRoutes().map((route) => (
          <Route
            key={route.path}
            path={route.path}
            element={route.permission ? <Guarded permission={route.permission} title={route.title}>{route.element}</Guarded> : route.element}
          />
        ))}
        <Route
          path="/styleguide"
          element={
            <Suspense fallback={<PageSkeleton label="Loading the style guide" />}>
              <StyleGuide />
            </Suspense>
          }
        />
        <Route path="/account/security" element={<Security />} />
        <Route path="/r/:resource" element={<ResourceList />} />
        <Route path="/r/:resource/new" element={<ResourceForm />} />
        <Route path="/r/:resource/:id" element={<ResourceForm />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
