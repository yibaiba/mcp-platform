import { Link, RouterProvider, createRouter } from '@tanstack/react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { routeTree } from './routeTree.gen.js';
import { ListSkeleton } from './components/shared/Controls.js';
import { Button } from './components/ui/button.js';
import { Card } from './components/ui/card.js';
import { initTheme } from './lib/theme.js';
import './index.css';
import './workspace-polish.css';
import './motion.css';
import './style.css';
initTheme();
// Seamlessly reload if a newly deployed build replaced hashed lazy-route chunks while a tab stayed open.
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  window.location.reload();
});
const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, retry: false, refetchOnWindowFocus: true } },
});
function RouteError({ error, reset }: { error: Error; reset: () => void }) {
  const chunkError =
    /Failed to fetch dynamically imported module|Importing a module script failed/i.test(
      error.message,
    );
  return (
    <Card className="panel padded m-4 space-y-3" role="alert">
      <h2>{chunkError ? '页面资源已更新' : '页面加载出错'}</h2>
      <p className="text-sm text-muted-foreground">
        {chunkError ? '平台版本可能已升级，请刷新页面以加载最新资源。' : error.message}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={() => window.location.reload()}>
          刷新页面
        </Button>
        {!chunkError ? (
          <Button type="button" variant="outline" onClick={reset}>
            重试
          </Button>
        ) : null}
      </div>
    </Card>
  );
}
function RouteNotFound() {
  return (
    <Card className="panel padded m-4 space-y-3">
      <h2>页面不存在</h2>
      <p className="text-sm text-muted-foreground">请检查地址，或返回总览页继续操作。</p>
      <div>
        <Link to="/" className="underline">
          返回总览
        </Link>
      </div>
    </Card>
  );
}
const router = createRouter({
  routeTree,
  defaultPreload: 'intent',
  defaultPendingComponent: () => (
    <>
      <div className="route-progress" aria-hidden="true" />
      <ListSkeleton />
    </>
  ),
  defaultErrorComponent: RouteError,
  defaultNotFoundComponent: RouteNotFound,
});
declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
createRoot(document.getElementById('app')!).render(
  <QueryClientProvider client={queryClient}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
