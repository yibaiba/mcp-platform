import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router';
export const Route = createFileRoute('/tasks')({
  validateSearch: (search: Record<string, unknown>): { task?: string } => ({
    ...(typeof search.task === 'string' && search.task ? { task: search.task } : {}),
  }),
  component: lazyRouteComponent(() => import('../features/tasks/TasksPage.js')),
});
