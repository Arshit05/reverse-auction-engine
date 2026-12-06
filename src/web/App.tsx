// App router (owned by T09). Live and result routes come from their own folders.
// U01: every route renders inside the branded app shell (header, nav, footer).
import { createBrowserRouter, RouterProvider } from 'react-router';
import { AppShell } from './components/Shell.tsx';
import { NotFound } from './components/States.tsx';
import { liveRoutes } from './pages/live/routes.tsx';
import { resultRoutes } from './pages/result/routes.tsx';
import { setupRoutes } from './pages/setup/routes.tsx';

const router = createBrowserRouter([
  {
    element: <AppShell />,
    children: [
      ...setupRoutes,
      ...liveRoutes,
      ...resultRoutes,
      {
        path: '*',
        element: <NotFound />,
      },
    ],
  },
]);

export function App() {
  return <RouterProvider router={router} />;
}
