import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { owner, paramId, type ApiEnv } from '../../shared/http.js';
import { buildCsvDocument } from '../guardrails/routes.js';
import type { ActivityService } from './activityService.js';

const exportFormatSchema = z.enum(['csv', 'json']).default('json');
const exportLimitSchema = z.coerce.number().int().positive().max(2000).default(1000);
const EXPORT_BATCH_SIZE = 500;

function exportStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

type ExportCallRow = {
  id: string;
  status: string;
  toolId: string;
  connectionId: string;
  profileId: string | null;
  deviceId: string | null;
  taskId: string | null;
  adapter: string;
  entry: string | null;
  phase: string;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  error: string | null;
};

async function handleActivityExport(c: Context<ApiEnv>, service: ActivityService) {
  const query = c.req.query();
  const { format: rawFormat, limit: rawLimit, ...rawFilters } = query;
  const format = exportFormatSchema.parse(rawFormat ?? 'json');
  const maxRows = exportLimitSchema.parse(rawLimit);
  const ownerId = owner(c);

  const exported: ExportCallRow[] = [];
  let cursor: string | null = null;
  while (exported.length < maxRows) {
    const remaining = maxRows - exported.length;
    const batchLimit = Math.min(EXPORT_BATCH_SIZE, remaining);
    const page = await service.list(ownerId, {
      ...rawFilters,
      limit: String(batchLimit),
      ...(cursor ? { cursor } : {}),
    });
    for (const row of page.items) {
      const started = row.startedAt instanceof Date ? row.startedAt : new Date(row.startedAt);
      const ended = row.endedAt
        ? row.endedAt instanceof Date
          ? row.endedAt
          : new Date(row.endedAt)
        : null;
      const durationMs =
        ended && Number.isFinite(started.getTime()) && Number.isFinite(ended.getTime())
          ? Math.max(0, Math.round(ended.getTime() - started.getTime()))
          : null;
      exported.push({
        id: row.id,
        status: row.status,
        toolId: row.toolId,
        connectionId: row.connectionId,
        profileId: row.profileId ?? null,
        deviceId: row.deviceId ?? null,
        taskId: row.taskId ?? null,
        adapter: row.adapter,
        entry: row.entry ?? null,
        phase: row.phase,
        startedAt: started.toISOString(),
        endedAt: ended ? ended.toISOString() : null,
        durationMs,
        error: row.error ?? null,
      });
    }
    if (!page.nextCursor || page.items.length === 0) break;
    cursor = page.nextCursor;
  }

  const stamp = exportStamp();
  c.header('Cache-Control', 'no-store');
  if (format === 'csv') {
    const headers = [
      'id',
      'status',
      'toolId',
      'connectionId',
      'profileId',
      'deviceId',
      'taskId',
      'adapter',
      'entry',
      'phase',
      'startedAt',
      'endedAt',
      'durationMs',
      'error',
    ] as const;
    const csv = buildCsvDocument(
      headers,
      exported.map((item) => [
        item.id,
        item.status,
        item.toolId,
        item.connectionId,
        item.profileId ?? '',
        item.deviceId ?? '',
        item.taskId ?? '',
        item.adapter,
        item.entry ?? '',
        item.phase,
        item.startedAt,
        item.endedAt ?? '',
        item.durationMs ?? '',
        item.error ?? '',
      ]),
    );
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="activity-calls-${stamp}.csv"`);
    return c.body(csv, 200);
  }

  const payload = JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      count: exported.length,
      items: exported,
    },
    null,
    2,
  );
  c.header('Content-Type', 'application/json; charset=utf-8');
  c.header('Content-Disposition', `attachment; filename="activity-calls-${stamp}.json"`);
  return c.body(payload, 200);
}

export function activityExportRoutes(service: ActivityService) {
  const app = new Hono<ApiEnv>();
  app.get('/export', (c) => handleActivityExport(c, service));
  return app;
}

export function activityRoutes(service: ActivityService) {
  const app = new Hono<ApiEnv>();
  app.get('/', async (c) => c.json(await service.list(owner(c), c.req.query())));
  app.get('/stats', async (c) => c.json(await service.stats(owner(c), c.req.query())));
  app.get('/export', (c) => handleActivityExport(c, service));
  app.get('/:id', async (c) => c.json(await service.detail(owner(c), paramId(c))));
  app.post('/cleanup/preview', async (c) =>
    c.json(await service.preview(owner(c), await c.req.json())),
  );
  app.post('/cleanup', async (c) => c.json(await service.clear(owner(c), await c.req.json())));
  return app;
}
