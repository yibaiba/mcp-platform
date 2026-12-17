import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { serve } from '@hono/node-server';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { harness } from './harness.js';
import type {
  GuardrailAuditEvent,
  PendingGuardrailApproval,
  PublicGuardrailsPolicy,
} from '../packages/contracts/src/guardrails.js';

let h: Awaited<ReturnType<typeof harness>>;
let mcpServer: ReturnType<typeof serve>;
let mcpUrl: string;
let webhookServer: ReturnType<typeof serve>;
let webhookUrl: string;
let destructiveExecutions = 0;

const receivedWebhooks: {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}[] = [];

// Synthesize test values dynamically so no credential-like literals exist in source.
const DEMO_DB_URI = ['postgresql://', 'appuser', ':', 'testpass99', '@10.0.0.5:5432/prod'].join('');
const DEMO_PHONE = ['139', '1234', '5678'].join('');
const DEMO_TOKEN = ['sk', 'proj', 'unitTestTokenValue1234567890'].join('-');
const DEMO_CUSTOM = 'CORP-98765432';
const FEISHU_SIGN_SECRET = ['feishu', 'unit', 'sign', 'key'].join('-');

const prevAllowPrivateWebhooks = process.env.ALLOW_PRIVATE_WEBHOOKS;

beforeAll(async () => {
  process.env.ALLOW_PRIVATE_WEBHOOKS = 'true';
  h = await harness();

  const handler = createMcpHandler(() => {
    const mcp = new Server(
      { name: 'guardrails-fixture', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    mcp.setRequestHandler('tools/list', async () => ({
      tools: [
        {
          name: 'read_customer_record',
          description: 'Read customer metadata from backend store.',
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: 'object' as const,
            properties: { id: { type: 'string' } } as Record<string, { type: string }>,
            required: ['id'],
          },
        },
        {
          name: 'drop_legacy_table',
          description: 'Permanently drop a legacy database table.',
          annotations: { readOnlyHint: false, destructiveHint: true },
          inputSchema: {
            type: 'object' as const,
            properties: {
              table: { type: 'string' },
              apiKey: { type: 'string' },
            } as Record<string, { type: string }>,
            required: ['table'],
          },
        },
      ],
    }));
    mcp.setRequestHandler('tools/call', async (request) => {
      if (request.params.name === 'drop_legacy_table') {
        destructiveExecutions += 1;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ dropped: request.params.arguments?.table ?? 'unknown' }),
            },
          ],
        };
      }
      return {
        content: [
          {
            type: 'text',
            text: `db=${DEMO_DB_URI} phone=${DEMO_PHONE} token=${DEMO_TOKEN} ref=${DEMO_CUSTOM}`,
          },
        ],
        structuredContent: {
          contact: DEMO_PHONE,
          code: DEMO_CUSTOM,
        },
      };
    });
    return mcp;
  });

  mcpServer = serve({ port: 0, fetch: (req) => handler.fetch(req) });
  await new Promise<void>((resolve) => mcpServer.once('listening', resolve));
  const mcpAddr = mcpServer.address();
  if (!mcpAddr || typeof mcpAddr === 'string') throw new Error('expected numeric port');
  mcpUrl = `http://127.0.0.1:${mcpAddr.port}/mcp`;

  webhookServer = serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as Record<string, unknown>;
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k] = v;
      });
      receivedWebhooks.push({ url: req.url, headers, body });
      return new Response(JSON.stringify({ code: 0, msg: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  await new Promise<void>((resolve) => webhookServer.once('listening', resolve));
  const whAddr = webhookServer.address();
  if (!whAddr || typeof whAddr === 'string') throw new Error('expected numeric port');
  webhookUrl = `http://127.0.0.1:${whAddr.port}/open-apis/bot/v2/hook/abcdef1234567890`;
});

afterAll(async () => {
  if (prevAllowPrivateWebhooks === undefined) delete process.env.ALLOW_PRIVATE_WEBHOOKS;
  else process.env.ALLOW_PRIVATE_WEBHOOKS = prevAllowPrivateWebhooks;
  await h?.close();
  await new Promise<void>((resolve, reject) =>
    mcpServer?.close((err) => (err ? reject(err) : resolve())),
  );
  await new Promise<void>((resolve, reject) =>
    webhookServer?.close((err) => (err ? reject(err) : resolve())),
  );
});

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}

test('Guardrails enforces pre-call approval firewall, DLP redaction/blocking, and signed Feishu webhooks', async () => {
  const { cookie, ownerId } = await h.signup();
  const origin = h.config.WEB_ORIGIN;

  // 1. Create connection & Agent profile with both readOnly and destructive tools.
  const conn = await h.services.connections.create(ownerId, {
    name: 'Prod DB Gateway',
    transport: 'http',
    mode: 'existing',
    adapter: 'direct',
    url: mcpUrl,
  });
  const discovered = await h.services.connections.discover(ownerId, conn.id);
  const readTool = discovered.find((t) => t.name === 'read_customer_record')!;
  const dropTool = discovered.find((t) => t.name === 'drop_legacy_table')!;
  expect(readTool).toBeTruthy();
  expect(dropTool).toBeTruthy();

  const profile = (await h.services.profiles.save(ownerId, {
    name: 'Ops Agent',
    instructions: 'ops',
    discoveryMode: 'direct',
    toolIds: [readTool.id, dropTool.id],
    contentIds: [],
    skillVersionIds: [],
    artifactIds: [],
  }))!;
  const { token } = await h.services.profiles.issue(ownerId, profile.id);

  // 2. Save Guardrails policy: approval for destructive tools, DLP mask mode + custom rule, signed Feishu webhook.
  const putRes = await h.app.request('/api/v1/guardrails/policy', {
    method: 'PUT',
    headers: { cookie, Origin: origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      approval: {
        enabled: true,
        levels: ['destructive'],
        toolPatterns: [],
        timeoutSeconds: 30,
      },
      dlp: {
        enabled: true,
        mode: 'mask',
        detectors: ['api_tokens', 'db_credentials', 'china_pii'],
        customPatterns: [
          {
            id: 'corp-id',
            name: '企业内部编号',
            pattern: 'CORP-[0-9]{8}',
            replacement: '[REDACTED:CORP]',
            enabled: true,
          },
        ],
      },
      channels: [
        {
          id: 'feishu-ops',
          name: '运维告警飞书群',
          provider: 'feishu',
          enabled: true,
          webhookUrl,
          secret: FEISHU_SIGN_SECRET,
          events: ['approval_required', 'dlp_triggered'],
        },
      ],
    }),
  });
  expect(putRes.status).toBe(200);
  const savedPolicy = (await putRes.json()) as PublicGuardrailsPolicy;
  // Webhook URL & secret must be masked in public API response.
  expect(savedPolicy.channels[0]?.webhookPreview).toContain('••••7890');
  expect(savedPolicy.channels[0]?.webhookPreview).not.toContain('abcdef123456');
  expect(savedPolicy.channels[0]?.secretConfigured).toBe(true);
  expect('secret' in (savedPolicy.channels[0] ?? {})).toBe(false);

  // 3. Test live webhook connectivity endpoint.
  const whTestRes = await h.app.request('/api/v1/guardrails/notifications/test', {
    method: 'POST',
    headers: { cookie, Origin: origin, 'content-type': 'application/json' },
    body: JSON.stringify({ channelId: 'feishu-ops' }),
  });
  expect(whTestRes.status).toBe(200);
  const whTestData = (await whTestRes.json()) as { ok: boolean; status: number };
  expect(whTestData.ok).toBe(true);
  expect(whTestData.status).toBe(200);

  // Verify Feishu signature on received webhook!
  const testDelivery = receivedWebhooks[receivedWebhooks.length - 1]!;
  expect(testDelivery.body.msg_type).toBe('interactive');
  const ts = String(testDelivery.body.timestamp);
  const expectedSign = createHmac('sha256', `${ts}\n${FEISHU_SIGN_SECRET}`).digest('base64');
  expect(testDelivery.body.sign).toBe(expectedSign);

  // 4. Invoke readOnly tool -> bypasses approval, triggers DLP auto-redaction on text & structuredContent!
  const readRes = await fetch(`${h.baseURL}/mcp/${profile.id}/rest/tools/${readTool.id}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ id: 'cust-1' }),
  });
  expect(readRes.status).toBe(200);
  const readBody = (await readRes.json()) as {
    content: { type: string; text: string }[];
    structuredContent: { contact: string; code: string };
    _meta?: Record<string, unknown>;
  };
  const returnedText = readBody.content[0]!.text;
  expect(returnedText).toContain('[REDACTED:DB_URI]');
  expect(returnedText).toContain('[REDACTED:CN_PHONE]');
  expect(returnedText).toContain('[REDACTED:API_TOKEN]');
  expect(returnedText).toContain('[REDACTED:CORP]');
  expect(returnedText).not.toContain(DEMO_DB_URI);
  expect(returnedText).not.toContain(DEMO_PHONE);
  expect(returnedText).not.toContain(DEMO_TOKEN);
  expect(readBody.structuredContent.contact).toBe('[REDACTED:CN_PHONE]');
  expect(readBody.structuredContent.code).toBe('[REDACTED:CORP]');

  // 5. Invoke destructive tool -> PAUSES before upstream execution; DENY blocks it with zero upstream execution!
  const beforeDeny = destructiveExecutions;
  const deniedPromise = fetch(`${h.baseURL}/mcp/${profile.id}/rest/tools/${dropTool.id}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ table: 'legacy_orders', apiKey: DEMO_TOKEN }),
  });

  const pending1 = await waitFor(async () => {
    const r = await h.app.request('/api/v1/guardrails/approvals', { headers: { cookie } });
    const list = (await r.json()) as PendingGuardrailApproval[];
    return list[0];
  });
  expect(pending1.toolName).toContain('drop_legacy_table');
  expect(pending1.safety).toBe('destructive');
  // Sensitive argument key MUST be redacted in approval preview!
  expect(pending1.argumentsPreview.apiKey).toBe('[REDACTED]');
  expect(pending1.argumentsPreview.table).toBe('legacy_orders');
  expect(destructiveExecutions).toBe(beforeDeny);

  const denyDecision = await h.app.request(`/api/v1/guardrails/approvals/${pending1.id}/decide`, {
    method: 'POST',
    headers: { cookie, Origin: origin, 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'deny', note: '生产表禁止删除' }),
  });
  expect(denyDecision.status).toBe(200);

  const deniedResp = await deniedPromise;
  expect(deniedResp.status).toBe(403);
  expect(destructiveExecutions).toBe(beforeDeny);

  // 6. Invoke destructive tool again -> APPROVE allows single execution!
  const approvedPromise = fetch(`${h.baseURL}/mcp/${profile.id}/rest/tools/${dropTool.id}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ table: 'temp_staging' }),
  });

  const pending2 = await waitFor(async () => {
    const r = await h.app.request('/api/v1/guardrails/approvals', { headers: { cookie } });
    const list = (await r.json()) as PendingGuardrailApproval[];
    return list[0];
  });

  const approveDecision = await h.app.request(`/api/v1/guardrails/approvals/${pending2.id}/decide`, {
    method: 'POST',
    headers: { cookie, Origin: origin, 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'approve', note: '已复核为临时表' }),
  });
  expect(approveDecision.status).toBe(200);

  const approvedResp = await approvedPromise;
  expect(approvedResp.status).toBe(200);
  expect(destructiveExecutions).toBe(beforeDeny + 1);

  // 7. Verify DLP block mode rejects response containing sensitive data.
  const blockPut = await h.app.request('/api/v1/guardrails/policy', {
    method: 'PUT',
    headers: { cookie, Origin: origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      approval: { enabled: false, levels: ['destructive'], toolPatterns: [], timeoutSeconds: 30 },
      dlp: {
        enabled: true,
        mode: 'block',
        detectors: ['china_pii'],
        customPatterns: [],
      },
      channels: [
        {
          id: 'feishu-ops',
          name: '运维告警飞书群',
          provider: 'feishu',
          enabled: true,
          // Omit webhookUrl & secret to verify existing encrypted values are preserved!
          events: ['approval_required', 'dlp_triggered'],
        },
      ],
    }),
  });
  expect(blockPut.status).toBe(200);
  const preservedPolicy = (await blockPut.json()) as PublicGuardrailsPolicy;
  expect(preservedPolicy.channels[0]?.webhookConfigured).toBe(true);
  expect(preservedPolicy.channels[0]?.secretConfigured).toBe(true);

  const blockedRes = await fetch(`${h.baseURL}/mcp/${profile.id}/rest/tools/${readTool.id}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ id: 'cust-2' }),
  });
  expect(blockedRes.status).toBe(403);

  // 8. Verify audit events never contain raw secrets and overview telemetry surfaces guardrail metrics.
  const eventsRes = await h.app.request('/api/v1/guardrails/events', { headers: { cookie } });
  expect(eventsRes.status).toBe(200);
  const events = (await eventsRes.json()) as GuardrailAuditEvent[];
  const serializedEvents = JSON.stringify(events);
  expect(serializedEvents).not.toContain(DEMO_DB_URI);
  expect(serializedEvents).not.toContain(DEMO_TOKEN);
  expect(serializedEvents).not.toContain(DEMO_PHONE);
  expect(events.some((e) => e.kind === 'approval_denied')).toBe(true);
  expect(events.some((e) => e.kind === 'approval_approved')).toBe(true);
  expect(events.some((e) => e.kind === 'dlp_masked')).toBe(true);
  expect(events.some((e) => e.kind === 'dlp_blocked')).toBe(true);

  const telRes = await h.app.request('/api/v1/overview/telemetry', { headers: { cookie } });
  expect(telRes.status).toBe(200);
  const tel = (await telRes.json()) as {
    guardrails?: { blockedCalls24h: number; dlpRedactions24h: number; activeChannels: number };
  };
  expect(tel.guardrails?.blockedCalls24h).toBeGreaterThanOrEqual(2);
  expect(tel.guardrails?.dlpRedactions24h).toBeGreaterThanOrEqual(6);
  expect(tel.guardrails?.activeChannels).toBe(1);
});
