import { Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { owner, paramId, type ApiEnv } from '../../shared/http.js';
import { AppError } from '../../shared/errors.js';
import type { GuardrailsService } from './guardrailsService.js';

const exportFormatSchema = z.enum(['csv', 'json']).default('json');

/**
 * Neutralizes spreadsheet CSV formula injection by prefixing `'` when a cell starts with
 * `=`, `+`, `-`, `@`, `\t`, or `\r`, then applies RFC 4180 quoting.
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = Array.isArray(value)
    ? value.map((item) => String(item)).join('; ')
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value);
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export function buildCsvDocument(headers: readonly string[], rows: unknown[][]): string {
  const lines = [
    headers.map((header) => escapeCsvCell(header)).join(','),
    ...rows.map((row) => row.map((cell) => escapeCsvCell(cell)).join(',')),
  ];
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function exportStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

/**
 * Public, HMAC-signed endpoints for 1-tap mobile remote approvals.
 * Mounted BEFORE session authentication and protected by rate limiting + timing-safe HMAC verification.
 */
export function remoteApprovalRoutes(
  service: GuardrailsService,
  options?: { rateLimit?: MiddlewareHandler },
) {
  const app = new Hono<ApiEnv>();
  if (options?.rateLimit) {
    app.use('*', options.rateLimit);
  }

  app.get('/', (c) => {
    const token = (c.req.query('token') ?? '').trim();
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.json(service.inspectRemoteApproval(token));
  });

  app.post('/', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.json(service.decideRemoteApproval(await c.req.json()));
  });

  return app;
}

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

  app.get('/audit/export', (c) => {
    const format = exportFormatSchema.parse(c.req.query('format') ?? 'json');
    const items = service.listEvents(owner(c)).map((ev) => ({
      id: ev.id,
      at: ev.at,
      kind: ev.kind,
      callId: ev.callId ?? '',
      toolName: ev.toolName ?? '',
      connectionName: ev.connectionName ?? '',
      profileName: ev.profileName ?? '',
      safety: ev.safety ?? '',
      summary: ev.summary,
      rules: ev.rules ?? [],
      redactedCount: ev.redactedCount ?? '',
      note: ev.note ?? '',
    }));
    const stamp = exportStamp();
    c.header('Cache-Control', 'no-store');
    if (format === 'csv') {
      const headers = [
        'id',
        'at',
        'kind',
        'callId',
        'toolName',
        'connectionName',
        'profileName',
        'safety',
        'summary',
        'rules',
        'redactedCount',
        'note',
      ] as const;
      const csv = buildCsvDocument(
        headers,
        items.map((item) => [
          item.id,
          item.at,
          item.kind,
          item.callId,
          item.toolName,
          item.connectionName,
          item.profileName,
          item.safety,
          item.summary,
          item.rules,
          item.redactedCount,
          item.note,
        ]),
      );
      c.header('Content-Type', 'text/csv; charset=utf-8');
      c.header('Content-Disposition', `attachment; filename="guardrails-audit-${stamp}.csv"`);
      return c.body(csv, 200);
    }
    const payload = JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        count: items.length,
        items,
      },
      null,
      2,
    );
    c.header('Content-Type', 'application/json; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="guardrails-audit-${stamp}.json"`);
    return c.body(payload, 200);
  });

  app.post('/dlp/test', async (c) =>
    c.json(await service.testDlp(owner(c), await c.req.json())),
  );

  app.post('/notifications/test', async (c) =>
    c.json(await service.testNotification(owner(c), await c.req.json())),
  );

  return app;
}
