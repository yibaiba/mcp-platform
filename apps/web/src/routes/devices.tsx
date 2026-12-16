import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router';
export const Route = createFileRoute('/devices')({
  validateSearch: (search: Record<string, unknown>): { tab?: 'ssh'; device?: string } => ({
    ...(search.tab === 'ssh' ? { tab: 'ssh' } : {}),
    ...(typeof search.device === 'string' && search.device ? { device: search.device } : {}),
  }),
  component: lazyRouteComponent(() => import('../features/devices/DevicesPage.js')),
});
