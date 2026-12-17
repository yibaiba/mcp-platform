import { Hono } from 'hono';
import { z } from 'zod';
import { owner, paramId, type ApiEnv } from '../../shared/http.js';
import { AppError } from '../../shared/errors.js';
import type { GuardrailsService } from './guardrailsService.js';

export function guardrailsRoutes(service: GuardrailsService) {
  const app = new Hono<ApiEnv>();

  app.get('/policy', async (c) => c.json(await service.getPolicy(owner(c))));

  app.put('/policy', async (c) =>
    c.json(await service.savePolicy(owner(c), await c.req.json())),
  );

  app.get('/summary', async (c) => c.json(await service.metricsSummary(owner(c))));

  app.get('/runtime', async (c) => c.json(await service.runtimeSnapshot(owner(c))));

  app.post('/circuits/:toolId/reset', (c) =>
    c.json(
      service.resetCircuit(owner(c), z.string().trim().min(1).max(200).parse(c.req.param('toolId'))),
    ),
  );

  app.get('/approvals', (c) => c.json(service.listPendingApprovals(owner(c))));

  app.post('/approvals/:id/decide', async (c) => {
    if (c.get('cliGrantId'))
      throw new AppError('BROWSER_CONSENT_REQUIRED', '高危工具人工审批必须在浏览器中确认', 403);
    return c.json(service.decideApproval(owner(c), paramId(c), await c.req.json()));
  });

  app.get('/events', (c) => c.json(service.listEvents(owner(c))));

  app.post('/dlp/test', async (c) =>
    c.json(await service.testDlp(owner(c), await c.req.json())),
  );

  app.post('/notifications/test', async (c) =>
    c.json(await service.testNotification(owner(c), await c.req.json())),
  );

  return app;
}
