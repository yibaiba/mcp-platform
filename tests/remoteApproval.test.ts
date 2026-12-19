import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { afterEach, describe, expect, test } from 'vitest';
import type { Database } from '../packages/db/src/index.js';
import type { StoredGuardrailsPolicy } from '../packages/contracts/src/guardrails.js';
import { Vault } from '../apps/server/src/shared/crypto.js';
import { AppError } from '../apps/server/src/shared/errors.js';
import type { ApiEnv } from '../apps/server/src/shared/http.js';
import { RuntimeEvents } from '../apps/server/src/shared/runtimeEvents.js';
import { GuardrailsService } from '../apps/server/src/modules/guardrails/guardrailsService.js';
import {
  buildCsvDocument,
  escapeCsvCell,
  guardrailsRoutes,
  remoteApprovalRoutes,
} from '../apps/server/src/modules/guardrails/routes.js';
import { deliverWebhookNotification } from '../apps/server/src/modules/guardrails/webhookNotifier.js';
import { activityExportRoutes } from '../apps/server/src/modules/activity/routes.js';
import type { ActivityService } from '../apps/server/src/modules/activity/activityService.js';
import {
  PresentationService,
  ResultTrimTelemetry,
} from '../apps/server/src/modules/result-presentation/presentationService.js';
import { OverviewTelemetryService } from '../apps/server/src/modules/activity/telemetryService.js';

const TEST_VAULT = new Vault(randomBytes(32).toString('base64'));
const TEST_PUBLIC_URL = 'https://platform.example.test';
const prevAllowPrivate = process.env.ALLOW_PRIVATE_WEBHOOKS;

afterEach(() => {
  if (prevAllowPrivate === undefined) delete process.env.ALLOW_PRIVATE_WEBHOOKS;
  else process.env.ALLOW_PRIVATE_WEBHOOKS = prevAllowPrivate;
});

function createPolicyDb(policyByOwner: Map<string, StoredGuardrailsPolicy>): Database {
  const rows = new Map<string, { id: string; revision: number; encrypted: string }>();
  for (const [ownerId, policy] of policyByOwner.entries()) {
    const id = `guardrails:${ownerId}`;
    rows.set(id, { id, revision: 1, encrypted: TEST_VAULT.seal(policy, id) });
  }

  const db = {
    select: (cols?: Record<string, unknown>) => ({
      from: () => ({
        where: async () => {
          // Return the first matching stored policy row for single-owner test fixtures.
          const first = rows.values().next().value;
          if (!first) return [];
          if (cols && 'revision' in cols && Object.keys(cols).length === 1) {
            return [{ revision: first.revision }];
          }
          return [first];
        },
      }),
    }),
  };
  return db as unknown as Database;
}

function createErrorWrappedApp() {
  const app = new Hono<ApiEnv>();
  app.onError((error, c) => {
    if (error instanceof AppError) {
      return c.json({ code: error.code, error: error.message }, error.status as 400);
    }
    return c.json({ code: 'INTERNAL_ERROR', error: String(error) }, 500);
  });
  return app;
}

function buildApprovalPolicy(webhookUrl?: string): StoredGuardrailsPolicy {
  return {
    approval: {
      enabled: true,
      levels: ['destructive'],
      toolPatterns: [],
      timeoutSeconds: 60,
    },
    dlp: {
      enabled: false,
      mode: 'mask',
      detectors: [],
      customPatterns: [],
    },
    quotas: { enabled: false, rules: [] },
    circuitBreaker: {
      enabled: false,
      failureThreshold: 5,
      cooldownSeconds: 60,
      countToolErrors: true,
      ignoreToolPatterns: [],
    },
    channels: webhookUrl
      ? [
          {
            id: 'ch-feishu',
            name: '运维审批群',
            provider: 'feishu',
            enabled: true,
            webhookUrl,
            events: ['approval_required'],
          },
        ]
      : [],
  };
}

async function waitForCondition<T>(fn: () => T | undefined, timeoutMs = 2_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for condition');
}

describe('One-Tap Mobile Remote Guardrails Approval', () => {
  test('issues signed remote approval URL in webhooks, wakes suspended MCP call on approve, and rejects HMAC tamper & single-use replay', async () => {
    process.env.ALLOW_PRIVATE_WEBHOOKS = 'true';
    const capturedBodies: Record<string, unknown>[] = [];
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({ code: 0, msg: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const ownerId = 'owner-1';
    const service = new GuardrailsService({
      db: createPolicyDb(
        new Map([[ownerId, buildApprovalPolicy('http://127.0.0.1:9999/open-apis/bot/v2/hook/abc')]]),
      ),
      vault: TEST_VAULT,
      events: new RuntimeEvents(),
      publicUrl: TEST_PUBLIC_URL,
      fetch: mockFetch,
    });

    const app = createErrorWrappedApp();
    app.route('/api/v1/guardrails/remote-approval', remoteApprovalRoutes(service));

    let resumed = false;
    const ac = new AbortController();
    const pendingCall = service.evaluatePreCall({
      ownerId,
      callId: 'call-1',
      toolId: 'tool-drop',
      toolName: 'drop_table',
      exposedName: 'prod_db__drop_table',
      connectionId: 'conn-1',
      connectionName: 'Prod Postgres',
      profileId: 'prof-1',
      profileName: 'Ops Agent',
      safety: 'destructive',
      entry: 'gateway',
      arguments: {
        table: 'legacy_logs',
        apiKey: ['sk', 'live', 'superSecretValue123456'].join('-'),
      },
      signal: ac.signal,
      onResumed: async () => {
        resumed = true;
      },
    });

    // Wait for webhook dispatch containing the mobile remote approval URL.
    const webhookBody = await waitForCondition(() => capturedBodies[0]);
    const serializedWebhook = JSON.stringify(webhookBody);
    const urlMatch = /https:\/\/platform\.example\.test\/approve-action\?token=([^"\\)\s]+)/.exec(
      serializedWebhook,
    );
    expect(urlMatch).toBeTruthy();
    const token = decodeURIComponent(urlMatch![1]!);

    // 1. Inspect via public GET endpoint -> returns redacted approval context.
    const inspectRes = await app.request(
      `/api/v1/guardrails/remote-approval?token=${encodeURIComponent(token)}`,
    );
    expect(inspectRes.status).toBe(200);
    expect(inspectRes.headers.get('cache-control')).toBe('no-store');
    expect(inspectRes.headers.get('referrer-policy')).toBe('no-referrer');
    const detail = (await inspectRes.json()) as {
      status: string;
      toolName: string;
      connectionName: string;
      agentName: string;
      argumentsPreview: Record<string, unknown>;
    };
    expect(detail.status).toBe('pending');
    expect(detail.toolName).toBe('prod_db__drop_table');
    expect(detail.connectionName).toBe('Prod Postgres');
    expect(detail.agentName).toBe('Ops Agent');
    expect(JSON.stringify(detail.argumentsPreview)).not.toContain('superSecretValue123456');

    // 2. Reject tampered HMAC signature on both GET and POST.
    const parts = token.split('.');
    expect(parts.length).toBe(3);
    const lastChar = parts[2]!.slice(-1);
    const flippedChar = lastChar === 'A' ? 'B' : 'A';
    const tamperedSigToken = `${parts[0]}.${parts[1]}.${parts[2]!.slice(0, -1)}${flippedChar}`;

    const badGet = await app.request(
      `/api/v1/guardrails/remote-approval?token=${encodeURIComponent(tamperedSigToken)}`,
    );
    expect(badGet.status).toBe(401);
    expect(((await badGet.json()) as { code: string }).code).toBe('INVALID_APPROVAL_TOKEN');

    const badPost = await app.request('/api/v1/guardrails/remote-approval', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: tamperedSigToken, decision: 'approve' }),
    });
    expect(badPost.status).toBe(401);

    // 3. Reject tampered payload with original signature.
    const payloadObj = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    payloadObj.oid = 'attacker-owner';
    const tamperedPayloadToken = `${parts[0]}.${Buffer.from(JSON.stringify(payloadObj)).toString('base64url')}.${parts[2]}`;
    const badPayloadPost = await app.request('/api/v1/guardrails/remote-approval', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: tamperedPayloadToken, decision: 'approve' }),
    });
    expect(badPayloadPost.status).toBe(401);

    // 4. Approve via public POST -> wakes suspended evaluatePreCall promise cleanly!
    const approveRes = await app.request('/api/v1/guardrails/remote-approval', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, decision: 'approve', note: 'Confirmed from phone' }),
    });
    expect(approveRes.status).toBe(200);
    const approveJson = (await approveRes.json()) as { decision: string; status: string };
    expect(approveJson.decision).toBe('approve');
    expect(approveJson.status).toBe('resolved');

    await expect(pendingCall).resolves.toBeUndefined();
    expect(resumed).toBe(true);

    // 5. Inspect after resolution -> shows resolved status.
    const afterInspect = await app.request(
      `/api/v1/guardrails/remote-approval?token=${encodeURIComponent(token)}`,
    );
    expect(afterInspect.status).toBe(200);
    const afterJson = (await afterInspect.json()) as { status: string; decision: string };
    expect(afterJson.status).toBe('resolved');
    expect(afterJson.decision).toBe('approve');

    // 6. Strict single-use replay rejection!
    const replayRes = await app.request('/api/v1/guardrails/remote-approval', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, decision: 'deny' }),
    });
    expect(replayRes.status).toBe(409);
    expect(((await replayRes.json()) as { code: string }).code).toBe('APPROVAL_TOKEN_REPLAYED');

    service.shutdown();
  });

  test('rejects expired remote approval tokens and denies suspended calls cleanly', async () => {
    const ownerId = 'owner-exp';
    const service = new GuardrailsService({
      db: createPolicyDb(new Map([[ownerId, buildApprovalPolicy()]])),
      vault: TEST_VAULT,
      events: new RuntimeEvents(),
      publicUrl: TEST_PUBLIC_URL,
    });
    const app = createErrorWrappedApp();
    app.route('/api/v1/guardrails/remote-approval', remoteApprovalRoutes(service));

    // A) Expired token rejection
    const ac1 = new AbortController();
    const call1 = service.evaluatePreCall({
      ownerId,
      callId: 'call-exp',
      toolId: 'tool-del',
      toolName: 'delete_bucket',
      connectionId: 'conn-1',
      connectionName: 'S3',
      profileName: 'Cleanup Agent',
      safety: 'destructive',
      entry: 'gateway',
      arguments: { bucket: 'tmp' },
      signal: ac1.signal,
    });
    const pending1 = await waitForCondition(() => service.listPendingApprovals(ownerId)[0]);
    const expiredToken = service.issueRemoteApprovalTokenForPending(
      ownerId,
      pending1.id,
      Date.now() - 1_000,
    );

    const expPost = await app.request('/api/v1/guardrails/remote-approval', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: expiredToken, decision: 'approve' }),
    });
    expect(expPost.status).toBe(410);
    expect(((await expPost.json()) as { code: string }).code).toBe('APPROVAL_EXPIRED');

    await expect(call1).rejects.toMatchObject({ code: 'GUARDRAIL_TIMEOUT', status: 408 });

    const expGet = await app.request(
      `/api/v1/guardrails/remote-approval?token=${encodeURIComponent(expiredToken)}`,
    );
    expect(expGet.status).toBe(200);
    expect(((await expGet.json()) as { status: string }).status).toBe('expired');

    // B) Remote deny wakes suspended promise with GUARDRAIL_DENIED
    const ac2 = new AbortController();
    const call2 = service.evaluatePreCall({
      ownerId,
      callId: 'call-deny',
      toolId: 'tool-del',
      toolName: 'delete_bucket',
      connectionId: 'conn-1',
      connectionName: 'S3',
      profileName: 'Cleanup Agent',
      safety: 'destructive',
      entry: 'gateway',
      arguments: { bucket: 'prod-data' },
      signal: ac2.signal,
    });
    const pending2 = await waitForCondition(() => service.listPendingApprovals(ownerId)[0]);
    const validToken2 = service.issueRemoteApprovalTokenForPending(ownerId, pending2.id);

    const denyPost = await app.request('/api/v1/guardrails/remote-approval', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: validToken2, decision: 'deny', note: 'Production bucket!' }),
    });
    expect(denyPost.status).toBe(200);
    await expect(call2).rejects.toMatchObject({ code: 'GUARDRAIL_DENIED', status: 403 });

    service.shutdown();
  });

  test('includes remoteApprovalUrl in Feishu, DingTalk, WeCom, Slack, Telegram, and Generic webhooks', async () => {
    process.env.ALLOW_PRIVATE_WEBHOOKS = 'true';
    const remoteApprovalUrl = 'https://platform.example.test/approve-action?token=v1.abc.def';
    const basePayload = {
      event: 'approval_required' as const,
      title: '高危工具待审批：drop_table',
      severity: 'danger' as const,
      summary: '等待人工放行',
      fields: [{ label: '工具名称', value: 'drop_table' }],
      actionUrl: 'https://platform.example.test/tools?tab=guardrails',
      remoteApprovalUrl,
      sentAt: new Date().toISOString(),
    };

    const providers = [
      { provider: 'feishu' as const, webhookUrl: 'http://127.0.0.1:9999/feishu' },
      { provider: 'dingtalk' as const, webhookUrl: 'http://127.0.0.1:9999/dingtalk' },
      { provider: 'wecom' as const, webhookUrl: 'http://127.0.0.1:9999/wecom' },
      { provider: 'slack' as const, webhookUrl: 'http://127.0.0.1:9999/slack' },
      { provider: 'telegram' as const, webhookUrl: 'http://127.0.0.1:9999/telegram' },
      { provider: 'webhook' as const, webhookUrl: 'http://127.0.0.1:9999/generic' },
    ];

    for (const channel of providers) {
      let sentBody = '';
      const res = await deliverWebhookNotification(channel, basePayload, async (_url, init) => {
        sentBody = String(init?.body ?? '');
        return new Response(JSON.stringify({ ok: true, code: 0, errcode: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });
      expect(res.ok).toBe(true);
      expect(sentBody).toContain(remoteApprovalUrl);
    }
  });
});

describe('CSV Formula-Injection Protection & Audit / Activity Exports', () => {
  test('escapeCsvCell neutralizes leading =, +, -, @, tab, and CR characters', () => {
    expect(escapeCsvCell('=CMD("calc")')).toBe(`"'=CMD(""calc"")"` );
    expect(escapeCsvCell('+1+2')).toBe("'+1+2");
    expect(escapeCsvCell('-2+3')).toBe("'-2+3");
    expect(escapeCsvCell('@SUM(A1:A10)')).toBe("'@SUM(A1:A10)");
    expect(escapeCsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(escapeCsvCell('\r=1+1')).toBe(`"'\r=1+1"`);
    expect(escapeCsvCell('safe, "quoted" text')).toBe('"safe, ""quoted"" text"');
    expect(escapeCsvCell(null)).toBe('');
    expect(escapeCsvCell(undefined)).toBe('');
  });

  test('guardrails audit export returns owner-scoped CSV (formula-safe) and JSON without secrets', async () => {
    const ownerId = 'owner-audit';
    const service = new GuardrailsService({
      db: createPolicyDb(new Map([[ownerId, buildApprovalPolicy()]])),
      vault: TEST_VAULT,
      events: new RuntimeEvents(),
      publicUrl: TEST_PUBLIC_URL,
    });

    // Trigger an approval and resolve it with a malicious spreadsheet formula note.
    const ac = new AbortController();
    const callPromise = service.evaluatePreCall({
      ownerId,
      callId: 'call-csv',
      toolId: 'tool-1',
      toolName: 'exec_sql',
      connectionId: 'conn-1',
      connectionName: 'Analytics DB',
      profileName: 'BI Agent',
      safety: 'destructive',
      entry: 'gateway',
      arguments: { sql: 'DELETE FROM tmp' },
      signal: ac.signal,
    });
    const pending = await waitForCondition(() => service.listPendingApprovals(ownerId)[0]);
    service.decideApproval(ownerId, pending.id, {
      decision: 'approve',
      note: '=HYPERLINK("https://evil.test","pwn")',
    });
    await callPromise;

    const app = createErrorWrappedApp();
    app.use('*', async (c, next) => {
      c.set('ownerId', c.req.header('x-test-owner') ?? ownerId);
      c.set('role', 'member');
      await next();
    });
    app.route('/api/v1/guardrails', guardrailsRoutes(service));

    const csvRes = await app.request('/api/v1/guardrails/audit/export?format=csv');
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toContain('text/csv');
    expect(csvRes.headers.get('content-disposition')).toContain('guardrails-audit-');
    const csvText = await csvRes.text();
    expect(csvText).toContain(`"'=HYPERLINK(""https://evil.test"",""pwn"")"`);

    const jsonRes = await app.request('/api/v1/guardrails/audit/export?format=json');
    expect(jsonRes.status).toBe(200);
    const jsonBody = (await jsonRes.json()) as { count: number; items: { note: string }[] };
    expect(jsonBody.count).toBe(1);
    expect(jsonBody.items[0]?.note).toBe('=HYPERLINK("https://evil.test","pwn")');

    // Different owner sees zero records.
    const otherRes = await app.request('/api/v1/guardrails/audit/export?format=json', {
      headers: { 'x-test-owner': 'other-owner' },
    });
    expect(((await otherRes.json()) as { count: number }).count).toBe(0);

    service.shutdown();
  });

  test('activity export returns formula-safe CSV and JSON excluding credential/session fields', async () => {
    const startedAt = new Date('2026-12-19T12:00:00.000Z');
    const endedAt = new Date('2026-12-19T12:00:01.250Z');
    const mockActivityService = {
      list: async (ownerId: string) => ({
        items:
          ownerId === 'owner-act'
            ? [
                {
                  id: 'call-1',
                  ownerId,
                  status: 'failed',
                  toolId: '@formula_tool',
                  connectionId: 'conn-1',
                  profileId: 'prof-1',
                  deviceId: null,
                  taskId: null,
                  adapter: 'direct',
                  entry: 'gateway',
                  phase: 'upstream',
                  startedAt,
                  endedAt,
                  error: '=1+1; secret',
                  credentialId: 'SECRET_CRED_ID_MUST_NOT_EXPORT',
                  sessionId: 'SECRET_SESSION_MUST_NOT_EXPORT',
                  bindingId: 'SECRET_BINDING_MUST_NOT_EXPORT',
                },
              ]
            : [],
        nextCursor: null,
      }),
    } as unknown as ActivityService;

    const app = createErrorWrappedApp();
    app.use('*', async (c, next) => {
      c.set('ownerId', 'owner-act');
      c.set('role', 'member');
      await next();
    });
    app.route('/api/v1/activity', activityExportRoutes(mockActivityService));

    const csvRes = await app.request('/api/v1/activity/export?format=csv');
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toContain('text/csv');
    const csvText = await csvRes.text();
    expect(csvText).toContain("'@formula_tool");
    expect(csvText).toContain("'=1+1; secret");
    expect(csvText).not.toContain('SECRET_CRED_ID_MUST_NOT_EXPORT');
    expect(csvText).not.toContain('SECRET_SESSION_MUST_NOT_EXPORT');
    expect(csvText).not.toContain('SECRET_BINDING_MUST_NOT_EXPORT');

    const jsonRes = await app.request('/api/v1/activity/export?format=json');
    expect(jsonRes.status).toBe(200);
    const jsonText = await jsonRes.text();
    const parsed = JSON.parse(jsonText) as { count: number; items: { durationMs: number }[] };
    expect(parsed.count).toBe(1);
    expect(parsed.items[0]?.durationMs).toBe(1250);
    expect(jsonText).not.toContain('SECRET_CRED_ID_MUST_NOT_EXPORT');
    expect(buildCsvDocument(['a'], [['+1']])).toContain("'+1");
  });
});

describe('Result-Trimming Token Savings Telemetry', () => {
  test('PresentationService records trimmed bytes/tokens and OverviewTelemetryService combines them into 24h savings', async () => {
    const telemetry = new ResultTrimTelemetry();
    const ownerId = 'owner-trim';
    const profileId = 'prof-trim';

    // 1. Prunes events older than 24h cleanly
    const now = Date.now();
    telemetry.record({
      ownerId,
      profileId,
      callId: 'old-call',
      originalBytes: 40_000,
      retainedBytes: 4_000,
      at: now - 25 * 3_600_000,
    });
    expect(telemetry.summary24h(ownerId, now).trimmedCalls24h).toBe(0);

    // 2. PresentationService trims an oversized result and records savings into telemetry
    const presentation = new PresentationService({
      telemetry,
      artifacts: {
        originalWriter: async () => async () => ({
          id: 'art-1',
          size: 40_000,
          sha256: 'deadbeef',
        }),
      } as never,
      profiles: {
        owned: async () => ({
          id: profileId,
          resultPresentation: {
            enabled: true,
            thresholdBytes: 1_024,
            retainBytes: 256,
            strategy: 'head-tail',
          },
        }),
      } as never,
    });

    const present = await presentation.prepare({
      ownerId,
      profileId,
      connectionId: 'conn-1',
      toolId: 'tool-big',
      callId: 'call-big-1',
      definition: {},
    });

    const largeText = 'x'.repeat(20_000);
    const trimmed = await present({
      content: [{ type: 'text', text: largeText }],
    });
    expect(trimmed._meta?.['platform/resultExcerpt']).toBeTruthy();

    const summary = telemetry.summary24h(ownerId);
    expect(summary.trimmedCalls24h).toBe(1);
    expect(summary.originalBytes24h).toBe(20_000);
    expect(summary.savedBytes24h).toBeGreaterThan(18_000);
    expect(summary.estimatedSavedTokens24h).toBeGreaterThan(4_500);
    expect(summary.byProfile[profileId]?.trimmedCalls24h).toBe(1);

    // 3. OverviewTelemetryService wires result-trimming savings alongside tool-definition savings
    const emptyQueryDb = {
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
    } as unknown as Database;

    const overview = new OverviewTelemetryService({
      db: emptyQueryDb,
      connections: { list: async () => [] } as never,
      profiles: {
        list: async () => [
          {
            id: profileId,
            name: 'Trimming Agent',
            discoveryMode: 'direct',
            toolIds: [],
            pinnedTools: [],
            skillVersionIds: [],
          },
        ],
        catalog: async () => [],
      } as never,
      devices: { list: async () => [] } as never,
      shares: { incoming: async () => [] } as never,
      resultTrimTelemetry: telemetry,
    });

    const snapshot = await overview.snapshot(ownerId);
    expect(snapshot.tokens.toolDefinitionSavedTokens24h).toBe(0);
    expect(snapshot.tokens.resultTrimming.trimmedCalls24h).toBe(1);
    expect(snapshot.tokens.resultTrimming.savedBytes24h).toBe(summary.savedBytes24h);
    expect(snapshot.tokens.resultTrimming.estimatedSavedTokens24h).toBe(
      summary.estimatedSavedTokens24h,
    );
    expect(snapshot.tokens.estimatedSavedTokens24h).toBe(summary.estimatedSavedTokens24h);
    expect(snapshot.tokens.estimatedSavedUsd24h).toBeGreaterThan(0);
    expect(snapshot.tokens.byAgent[0]?.resultTrimSavedTokens24h).toBe(
      summary.estimatedSavedTokens24h,
    );
  });
});
