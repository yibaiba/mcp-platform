import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router';
import { parseActivitySearch } from '../features/activity/activitySearch.js';
export const Route = createFileRoute('/activity')({
  validateSearch: parseActivitySearch,
  component: lazyRouteComponent(() => import('../features/activity/ActivityPage.js')),
});
