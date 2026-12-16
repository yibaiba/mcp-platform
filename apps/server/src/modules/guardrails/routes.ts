import { Hono } from 'hono';
import { owner, paramId, type ApiEnv } from '../../shared/http.js';
import type { GuardrailsService } from './guardrailsService.js';

export function guardrailsRoutes(service: GuardrailsService) {
  const app = new Hono<ApiEnv>();

  app.get('/policy', async (c) => c.json(await service.getPolicy(owner(c))));

  app.put('/policy', async (c) =>
    c.json(await service.savePolicy(owner(c), await c.req.json())),
  );

  app.get('/summary', async (c) => c.json(await service.metricsSummary(owner(c))));

  app.get('/approvals', (c) => c.json(service.listPendingApprovals(owner(c))));

  app.post('/approvals/:id/decide', async (c) =>
    c.json(service.decideApproval(owner(c), paramId(c), await c.req.json())),
  );

  app.get('/events', (c) => c.json(service.listEvents(owner(c))));

  app.post('/dlp/test', async (c) =>
    c.json(await service.testDlp(owner(c), await c.req.json())),
  );

  app.post('/notifications/test', async (c) =>
    c.json(await service.testNotification(owner(c), await c.req.json())),
  );

  return app;
}
