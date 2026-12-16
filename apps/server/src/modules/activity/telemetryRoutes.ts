import { Hono } from 'hono';
import { owner, type ApiEnv } from '../../shared/http.js';
import type { OverviewTelemetryService } from './telemetryService.js';

export function overviewTelemetryRoutes(service: OverviewTelemetryService) {
  const app = new Hono<ApiEnv>();
  app.get('/telemetry', async (c) => c.json(await service.snapshot(owner(c))));
  return app;
}
