import { Outlet, createRootRoute, useRouterState } from '@tanstack/react-router';
import { Shell } from '../components/shared/Shell.js';

function RootLayout() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  if (pathname === '/approve-action') {
    return <Outlet />;
  }
  return <Shell />;
}

export const Route = createRootRoute({ component: RootLayout });
