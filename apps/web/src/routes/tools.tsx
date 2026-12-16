import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router';
import { parseToolSearch } from '../features/tools/toolCatalog.js';
export const Route = createFileRoute('/tools')({
  validateSearch: parseToolSearch,
  component: lazyRouteComponent(() => import('../features/tools/ToolsPage.js')),
});
