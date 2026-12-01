import { Suspense, lazy } from 'react';
import { Route, Routes } from 'react-router-dom';
import { ResourceForm } from '../crud/ResourceForm.jsx';
import { ResourceList } from '../crud/ResourceList.jsx';
import { AppShell } from './AppShell.jsx';
import { getModuleRoutes } from './modules.js';
import { NotFound } from './NotFound.jsx';
import { PageSkeleton } from './PageSkeleton.jsx';

// Everything behind the sign-in: the frame, every module's routes and the generic CRUD
// screens. App.jsx loads this file on demand, so the sign-in page ships without it.
// The style guide is a further chunk: only administrators open it.
const StyleGuide = lazy(() => import('./StyleGuide.jsx').then((module) => ({ default: module.StyleGuide })));

export default function AuthedApp() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        {getModuleRoutes().map((route) => (
          <Route key={route.path} path={route.path} element={route.element} />
        ))}
        <Route
          path="/styleguide"
          element={
            <Suspense fallback={<PageSkeleton label="Loading the style guide" />}>
              <StyleGuide />
            </Suspense>
          }
        />
        <Route path="/r/:resource" element={<ResourceList />} />
        <Route path="/r/:resource/new" element={<ResourceForm />} />
        <Route path="/r/:resource/:id" element={<ResourceForm />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
