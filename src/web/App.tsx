// App router (owned by T09). Live and result routes come from their own folders.
import { createBrowserRouter, RouterProvider } from 'react-router';
import { liveRoutes } from './pages/live/routes.tsx';
import { resultRoutes } from './pages/result/routes.tsx';
import { setupRoutes } from './pages/setup/routes.tsx';

const router = createBrowserRouter([
  ...setupRoutes,
  ...liveRoutes,
  ...resultRoutes,
  { path: '*', element: <p>Page not found.</p> },
]);

export function App() {
  return <RouterProvider router={router} />;
}
