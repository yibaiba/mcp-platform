import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router';
export const Route = createFileRoute('/profiles')({
  validateSearch: (
    search: Record<string, unknown>,
  ): { workspace?: string; connectionId?: string } => ({
    ...(typeof search.workspace === 'string' && search.workspace
      ? { workspace: search.workspace }
      : {}),
    ...(typeof search.connectionId === 'string' && search.connectionId
      ? { connectionId: search.connectionId }
      : {}),
  }),
  component: lazyRouteComponent(() => import('../features/profiles/ProfilesPage.js')),
});
