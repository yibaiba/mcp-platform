import { Hono, type Context } from 'hono';
import { AppError } from '../../shared/errors.js';
import { owner, type ApiEnv } from '../../shared/http.js';
import type { PlatformUpdateService } from './platformService.js';

function assertBrowserSession(c: Context<ApiEnv>) {
  if (c.get('cliGrantId')) {
    throw new AppError('CLI_FORBIDDEN', '系统自更新与重启操作仅限管理员在网页控制台执行', 403);
  }
}

export function platformUpdateRoutes(service: PlatformUpdateService) {
  const app = new Hono<ApiEnv>();
  app.get('/version', async (c) => {
    c.header('Cache-Control', 'no-store');
    const isBrowserAdmin = c.get('role') === 'admin' && !c.get('cliGrantId');
    return c.json(isBrowserAdmin ? await service.status() : await service.publicStatus());
  });
  app.get('/admin/platform-update', async (c) => c.json(await service.adminStatus(owner(c))));
  app.post('/admin/platform-update', async (c) => {
    const force = c.req.query('force') === 'true';
    return c.json(await service.check(owner(c), { force }));
  });
  app.patch('/admin/platform-update', async (c) =>
    c.json(await service.schedule(owner(c), await c.req.json())),
  );
  app.get('/admin/platform-update/job', async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await service.jobStatus(owner(c)));
  });
  app.post('/admin/platform-update/apply', async (c) => {
    assertBrowserSession(c);
    return c.json(await service.applyUpdate(owner(c)), 202);
  });
  app.post('/admin/platform-update/rollback', async (c) => {
    assertBrowserSession(c);
    return c.json(await service.rollbackUpdate(owner(c), await c.req.json()), 202);
  });
  app.post('/admin/platform-update/restart', async (c) => {
    assertBrowserSession(c);
    return c.json(await service.restart(owner(c)));
  });
  return app;
}
