import { afterEach, describe, expect, it } from 'vitest';
import { serve } from '@hono/node-server';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { harness } from './harness.js';

async function startFlakyUpstreamMcp() {
  let upstreamCalls = 0;
  let shouldFail = false;

  const handler = createMcpHandler(() => {
    const mcp = new Server(
      { name: 'flaky-fixture', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    mcp.setRequestHandler('tools/list', async () => ({
      tools: [
        {
          name: 'billable_search',
          description: 'Paid search tool for quota testing',
          inputSchema: {
            type: 'object' as const,
            properties: { q: { type: 'string' } } as Record<string, { type: string }>,
            required: ['q'],
          },
        },
        {
          name: 'flaky_job',
          description: 'Tool that fails on demand for circuit breaker testing',
          inputSchema: {
            type: 'object' as const,
            properties: { mode: { type: 'string' } } as Record<string, { type: string }>,
          },
        },
      ],
    }));
    mcp.setRequestHandler('tools/call', async (req) => {
      upstreamCalls += 1;
      if (req.params.name === 'flaky_job' && shouldFail) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: 'upstream boom: 503 overloaded' }],
        };
      }
      return {
        content: [{ type: 'text' as const, text: `ok:${req.params.name}:${upstreamCalls}` }],
      };
    });
    return mcp;
  });

  const server = serve({
    port: 0,
    fetch: (request) => handler.fetch(request),
  });

  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected numeric port');

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    getCalls: () => upstreamCalls,
    setShouldFail: (v: boolean) => {
      shouldFail = v;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe('Guardrails: Per-Agent / Per-Tool Quotas & Automatic Circuit Breaker', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
  });

  it('enforces Agent & Tool RPM quotas (429), trips per-tool circuit breaker (503), supports reset, and reports /metrics', async () => {
    const metricsToken = ['quota', 'circuit', 'metrics', 'token', '9876543210abcdef'].join('-');
    const h = await harness({
      env: { METRICS_ENABLED: 'true', METRICS_TOKEN: metricsToken },
    });
    cleanups.push(() => h.close());

    const mock = await startFlakyUpstreamMcp();
    cleanups.push(() => mock.close());

    const { cookie, ownerId } = await h.signup({ role: 'admin' });

    const conn = await h.services.connections.create(ownerId, {
      name: 'Paid & Flaky Upstream',
      adapter: 'direct',
      transport: 'http',
      mode: 'existing',
      url: mock.url,
    });
    const tools = await h.services.connections.discover(ownerId, conn.id);
    const searchTool = tools.find((t) => t.name === 'billable_search')!;
    const flakyTool = tools.find((t) => t.name === 'flaky_job')!;
    expect(searchTool).toBeTruthy();
    expect(flakyTool).toBeTruthy();

    const profile = (await h.services.profiles.save(ownerId, {
      name: 'Budgeted Agent',
      instructions: 'test',
      discoveryMode: 'direct',
      toolIds: [searchTool.id, flakyTool.id],
      contentIds: [],
      skillVersionIds: [],
      artifactIds: [],
    }))!;
    const { token } = await h.services.profiles.issue(ownerId, profile.id);

    // 1. Configure Tool RPM limit = 2 on billable_* and Circuit Breaker threshold = 2
    const putRes = await h.app.request('/api/v1/guardrails/policy', {
      method: 'PUT',
      headers: { cookie, origin: h.baseURL, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quotas: {
          enabled: true,
          rules: [
            {
              id: 'q-paid-search',
              name: '付费搜索每分钟限流',
              enabled: true,
              scope: 'tool',
              target: '*billable_*',
              rpmLimit: 2,
            },
            {
              id: 'q-agent-daily',
              name: 'Agent 每日预算',
              enabled: true,
              scope: 'agent',
              target: profile.id,
              dailyLimit: 20,
            },
          ],
        },
        circuitBreaker: {
          enabled: true,
          failureThreshold: 2,
          cooldownSeconds: 60,
          countToolErrors: true,
          ignoreToolPatterns: [],
        },
      }),
    });
    expect(putRes.status).toBe(200);

    const callTool = (toolId: string, args: Record<string, unknown>) =>
      fetch(`${h.baseURL}/mcp/${profile.id}/rest/tools/${toolId}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(args),
      });

    // 2. First 2 calls to billable_search succeed, 3rd hits 429 RATE_LIMIT_EXCEEDED without touching upstream
    expect((await callTool(searchTool.id, { q: 'one' })).status).toBe(200);
    expect((await callTool(searchTool.id, { q: 'two' })).status).toBe(200);
    const callsBeforeQuotaBlock = mock.getCalls();
    const blocked = await callTool(searchTool.id, { q: 'three' });
    expect(blocked.status).toBe(429);
    const blockedBody = (await blocked.json()) as { code?: string };
    expect(blockedBody.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(mock.getCalls()).toBe(callsBeforeQuotaBlock);

    // 3. Two consecutive isError responses on flaky_job trip its circuit breaker
    mock.setShouldFail(true);
    const fail1 = await callTool(flakyTool.id, {});
    expect(fail1.status).toBe(200); // MCP tool returned isError: true
    const fail2 = await callTool(flakyTool.id, {});
    expect(fail2.status).toBe(200);

    const callsBeforeCircuitBlock = mock.getCalls();
    const tripped = await callTool(flakyTool.id, {});
    expect(tripped.status).toBe(503);
    const trippedBody = (await tripped.json()) as { code?: string };
    expect(trippedBody.code).toBe('CIRCUIT_OPEN');
    // Strictly fast-failed without touching upstream
    expect(mock.getCalls()).toBe(callsBeforeCircuitBlock);

    // 4. Runtime snapshot lists the open circuit & quota usage
    const runtimeRes = await h.app.request('/api/v1/guardrails/runtime', {
      headers: { cookie },
    });
    expect(runtimeRes.status).toBe(200);
    const runtime = (await runtimeRes.json()) as {
      circuits: { toolId: string; state: string; consecutiveFailures: number }[];
      quotaUsage: { ruleId: string; rpmUsed: number }[];
    };
    expect(runtime.circuits.some((c) => c.toolId === flakyTool.id && c.state === 'open')).toBe(
      true,
    );
    expect(runtime.quotaUsage.some((q) => q.ruleId === 'q-paid-search' && q.rpmUsed === 2)).toBe(
      true,
    );

    // 5. Prometheus /metrics reports open circuit & quota/circuit event counters
    const metricsRes = await fetch(`${h.baseURL}/metrics`, {
      headers: { Authorization: `Bearer ${metricsToken}` },
    });
    expect(metricsRes.status).toBe(200);
    const metricsText = await metricsRes.text();
    expect(metricsText).toContain('platform_guardrails_open_circuits 1');
    expect(metricsText).toContain('platform_guardrails_events_24h{kind="quota_exceeded"} 1');
    expect(metricsText).toContain('platform_guardrails_events_24h{kind="circuit_opened"} 1');
    expect(metricsText).toContain('platform_guardrails_events_24h{kind="circuit_blocked"} 1');

    // 6. Manual circuit reset restores immediate invocation once upstream recovers
    mock.setShouldFail(false);
    const resetRes = await h.app.request(`/api/v1/guardrails/circuits/${flakyTool.id}/reset`, {
      method: 'POST',
      headers: { cookie, origin: h.baseURL },
    });
    expect(resetRes.status).toBe(200);
    const recovered = await callTool(flakyTool.id, {});
    expect(recovered.status).toBe(200);
  });
});
