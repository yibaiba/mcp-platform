import { afterAll, beforeAll, expect, test } from 'vitest';
import { serve } from '@hono/node-server';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { harness } from './harness.js';
import type { OverviewTelemetry } from '../apps/server/src/modules/activity/telemetryService.js';

let h: Awaited<ReturnType<typeof harness>>;
let server: ReturnType<typeof serve>;
let url: string;

beforeAll(async () => {
  h = await harness();
  const handler = createMcpHandler(() => {
    const mcp = new Server(
      { name: 'telemetry-fixture', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    mcp.setRequestHandler('tools/list', async () => ({
      tools: Array.from({ length: 12 }, (_, idx) => ({
        name: `query_dataset_${idx + 1}`,
        description: `Execute analytical SQL and structured filter queries against warehouse table #${idx + 1} with pagination, sorting, and export format options.`,
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'SQL or structured filter query expression.' },
            limit: { type: 'number', description: 'Maximum number of rows to return (1-1000).' },
            offset: { type: 'number', description: 'Zero-based pagination offset.' },
            format: { type: 'string', enum: ['json', 'csv', 'markdown'] },
          },
          required: ['query'],
        },
      })),
    }));
    mcp.setRequestHandler('tools/call', async (request) => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            tool: request.params.name,
            args: request.params.arguments,
          }),
        },
      ],
    }));
    return mcp;
  });
  server = serve({ port: 0, fetch: (request) => handler.fetch(request) });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected numeric port');
  url = `http://127.0.0.1:${address.port}/mcp`;
});

afterAll(async () => {
  await h?.close();
  await new Promise<void>((resolve, reject) =>
    server?.close((error) => (error ? reject(error) : resolve())),
  );
});

test('GET /api/v1/overview/telemetry returns live topology, real o200k_base token savings, pinned count, and 24h call stats', async () => {
  const { cookie, ownerId } = await h.signup();

  // 1. Create a pinned remote MCP connection and discover its 12 tools.
  const conn = await h.services.connections.create(ownerId, {
    name: 'Warehouse Analytics',
    transport: 'http',
    mode: 'existing',
    adapter: 'direct',
    url,
    pinToolDefinitions: true,
  });

  const discovered = await h.services.connections.discover(ownerId, conn.id);
  const toolIds = discovered.map((t) => t.id);
  expect(toolIds.length).toBe(12);

  // 2. Create two Agent profiles: one in 'direct' mode and one in 'code' mode.
  const directAgent = (await h.services.profiles.save(ownerId, {
    name: 'Direct Agent',
    instructions: 'direct',
    discoveryMode: 'direct',
    toolIds,
    contentIds: [],
    skillVersionIds: [],
    artifactIds: [],
  }))!;

  const codeAgent = (await h.services.profiles.save(ownerId, {
    name: 'Code Mode Agent',
    instructions: 'code',
    discoveryMode: 'code',
    searchOptions: { strategy: 'lexical' },
    toolIds,
    contentIds: [],
    skillVersionIds: [],
    artifactIds: [],
  }))!;

  // 3. Issue a key on Direct Agent and invoke a real tool call through its protected REST gateway.
  const { token } = await h.services.profiles.issue(ownerId, directAgent.id);

  const callRes = await fetch(`${h.baseURL}/mcp/${directAgent.id}/rest/tools/${toolIds[0]}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query: 'SELECT 1' }),
  });
  expect(callRes.status).toBe(200);

  // 4. Query GET /api/v1/overview/telemetry and validate every section.
  const telemetryRes = await h.app.request('/api/v1/overview/telemetry', {
    headers: { cookie },
  });
  expect(telemetryRes.status).toBe(200);
  const data = (await telemetryRes.json()) as OverviewTelemetry;

  expect(data.windowHours).toBe(24);
  expect(data.summary.agentsCount).toBe(2);
  expect(data.summary.optimizedAgentsCount).toBe(1);
  expect(data.summary.connectionsCount).toBe(1);
  expect(data.summary.connectedCount).toBe(1);
  expect(data.summary.toolsTotal).toBe(12);
  expect(data.summary.toolsPinnedCount).toBe(12);
  expect(data.summary.pendingDriftCount).toBe(0);
  expect(data.summary.calls24h).toBeGreaterThanOrEqual(1);
  expect(data.summary.callsSucceeded24h).toBeGreaterThanOrEqual(1);

  expect(data.tokens.encoding).toBe('o200k_base');
  expect(data.tokens.totalFullTokensPerTurn).toBeGreaterThan(0);
  expect(data.tokens.totalExposedTokensPerTurn).toBeLessThan(data.tokens.totalFullTokensPerTurn);
  expect(data.tokens.savedTokensPerTurn).toBeGreaterThan(0);
  expect(data.tokens.savedPercent).toBeGreaterThan(0);

  const directBreakdown = data.tokens.byAgent.find((a) => a.id === directAgent.id);
  const codeBreakdown = data.tokens.byAgent.find((a) => a.id === codeAgent.id);
  expect(directBreakdown?.savedTokens).toBe(0);
  expect(codeBreakdown?.savedTokens).toBeGreaterThan(0);
  expect(codeBreakdown?.savedPercent).toBeGreaterThan(0);

  expect(data.topology.agents).toHaveLength(2);
  expect(data.topology.upstreams).toHaveLength(1);
  expect(data.topology.upstreams[0]?.pinned).toBe(true);
  expect(data.topology.upstreams[0]?.toolCount).toBe(12);
  expect(data.topology.edges).toHaveLength(2);

  const directEdge = data.topology.edges.find(
    (e) => e.agentId === directAgent.id && e.upstreamId === conn.id,
  );
  expect(directEdge?.toolCount).toBe(12);
  expect(directEdge?.calls24h).toBeGreaterThanOrEqual(1);
  expect(directEdge?.recentActive).toBe(true);
});
