import { afterEach, describe, expect, it } from 'vitest';
import { serve } from '@hono/node-server';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { harness } from './harness.js';

type SseEvent = { event: string; data: string };

async function startFixtureMcp() {
  const handler = createMcpHandler(() => {
    const mcp = new Server(
      { name: 'phase3-fixture', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    mcp.setRequestHandler('tools/list', async () => ({
      tools: [
        {
          name: 'echo',
          description: 'Echoes the provided text back to the caller.',
          inputSchema: {
            type: 'object' as const,
            properties: { text: { type: 'string' } } as Record<string, { type: string }>,
            required: ['text'],
          },
        },
        {
          name: 'search_docs',
          description: 'Searches indexed platform documentation by keyword.',
          inputSchema: {
            type: 'object' as const,
            properties: { query: { type: 'string' } } as Record<string, { type: string }>,
            required: ['query'],
          },
        },
      ],
    }));
    mcp.setRequestHandler('tools/call', async (request) => ({
      content: [
        {
          type: 'text',
          text: `echoed:${String((request.params.arguments as { text?: string } | undefined)?.text ?? '')}`,
        },
      ],
    }));
    return mcp;
  });
  const server = serve({ fetch: (request) => handler.fetch(request), port: 0 });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: async () => {
      await handler.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Incrementally parses Server-Sent Events from a Web ReadableStream. */
function createSseReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const queue: SseEvent[] = [];

  async function nextEvent(timeoutMs = 8000): Promise<SseEvent> {
    if (queue.length > 0) return queue.shift()!;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), remaining),
        ),
      ]);
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        if (!block.trim() || block.startsWith(':')) continue;
        let event = 'message';
        const dataLines: string[] = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        queue.push({ event, data: dataLines.join('\n') });
      }
      if (queue.length > 0) return queue.shift()!;
    }
    throw new Error('Timed out waiting for SSE event');
  }

  return {
    nextEvent,
    close: () => reader.cancel(),
  };
}

async function reqJson<T>(
  user: Awaited<ReturnType<Awaited<ReturnType<typeof harness>>['signup']>>,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await user.request(path, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    throw new Error(`${method} ${path} failed (${res.status}): ${await res.text()}`);
  }
  return (await res.json()) as T;
}

describe('Phase 3 Ecosystem: Legacy /sse gateway, /metrics enrichment, and IDE push endpoint', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it('supports Legacy MCP HTTP+SSE (/sse + /messages) end-to-end with session isolation', async () => {
    const h = await harness();
    cleanups.push(() => h.close());

    const mock = await startFixtureMcp();
    cleanups.push(() => mock.close());

    const user = await h.signup({ role: 'admin' });
    const conn = await reqJson<{ id: string }>(user, 'POST', '/connections', {
      name: 'Legacy SSE Upstream',
      adapter: 'direct',
      transport: 'http',
      mode: 'existing',
      url: mock.url,
    });
    await reqJson(user, 'POST', `/connections/${conn.id}/discover`);
    const tools = await reqJson<{ id: string; name: string }[]>(user, 'GET', '/tools');
    const echoTool = tools.find((t) => t.name === 'echo');
    expect(echoTool).toBeTruthy();

    const profile = await reqJson<{ id: string }>(user, 'POST', '/profiles', {
      name: 'Dify Workflow Agent',
      toolIds: [echoTool!.id],
    });
    const issued = await reqJson<{ token: string }>(
      user,
      'POST',
      `/profiles/${profile.id}/keys`,
      {},
    );

    // 1. Unauthorized SSE rejected with 401 + WWW-Authenticate
    const unauth = await fetch(`${h.baseURL}/mcp/${profile.id}/sse`);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toContain('resource_metadata=');

    // 2. Authorized SSE opens stream and emits `event: endpoint`
    const controller = new AbortController();
    const sseRes = await fetch(`${h.baseURL}/mcp/${profile.id}/sse`, {
      headers: { Authorization: `Bearer ${issued.token}` },
      signal: controller.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const sse = createSseReader(sseRes.body!);
    try {
      const endpointEvt = await sse.nextEvent();
      expect(endpointEvt.event).toBe('endpoint');
      expect(endpointEvt.data).toMatch(
        new RegExp(`^/mcp/${profile.id}/messages\\?sessionId=[^&]+$`),
      );
      const messagesUrl = `${h.baseURL}${endpointEvt.data}`;

      // 3. Reject wrong sessionId with 404
      const badSession = await fetch(
        `${h.baseURL}/mcp/${profile.id}/messages?sessionId=00000000-0000-0000-0000-000000000000`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${issued.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
        },
      );
      expect(badSession.status).toBe(404);

      // 4. Send initialize -> receive JSON-RPC response on SSE stream
      const initPost = await fetch(messagesUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${issued.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'dify-test', version: '1.0.0' },
          },
        }),
      });
      expect(initPost.status).toBe(202);
      const initEvt = await sse.nextEvent();
      const initMsg = JSON.parse(initEvt.data) as {
        id: number;
        result?: { serverInfo?: { name: string } };
      };
      expect(initMsg.id).toBe(1);
      expect(initMsg.result?.serverInfo?.name).toBe('mcp-platform');

      // 5. Send notifications/initialized + tools/list
      await fetch(messagesUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${issued.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });

      const listPost = await fetch(messagesUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${issued.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      expect(listPost.status).toBe(202);
      const listEvt = await sse.nextEvent();
      const listMsg = JSON.parse(listEvt.data) as {
        id: number;
        result?: { tools: { name: string }[] };
      };
      expect(listMsg.id).toBe(2);
      expect(listMsg.result?.tools.some((t) => t.name.endsWith('echo'))).toBe(true);
      const exposedEcho = listMsg.result!.tools.find((t) => t.name.endsWith('echo'))!.name;

      // 6. Send tools/call and verify real upstream execution over Legacy SSE
      const callPost = await fetch(messagesUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${issued.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: exposedEcho, arguments: { text: 'hello-dify-sse' } },
        }),
      });
      expect(callPost.status).toBe(202);
      const callEvt = await sse.nextEvent();
      const callMsg = JSON.parse(callEvt.data) as {
        id: number;
        result?: { content: { type: string; text?: string }[] };
      };
      expect(callMsg.id).toBe(3);
      expect(callMsg.result?.content[0]?.text).toContain('echoed:hello-dify-sse');
    } finally {
      await sse.close().catch(() => undefined);
      controller.abort();
    }

    // 7. Verify legacy-sse client export preset returns /sse URL
    const exp = await reqJson<{ preset: string; config: string }>(
      user,
      'GET',
      `/profiles/${profile.id}/export?client=legacy-sse&auth=key`,
    );
    expect(exp.preset).toBe('legacy-sse');
    expect(exp.config).toContain(`/mcp/${profile.id}/sse`);
  });

  it('exposes Guardrails, Rug-Pull, Agent mode, and Token savings gauges on /metrics', async () => {
    const metricsToken = ['prom', 'metrics', 'test', 'token', '0123456789abcdef'].join('-');
    const h = await harness({
      env: { METRICS_ENABLED: 'true', METRICS_TOKEN: metricsToken },
    });
    cleanups.push(() => h.close());

    const mock = await startFixtureMcp();
    cleanups.push(() => mock.close());

    const user = await h.signup({ role: 'admin' });
    const conn = await reqJson<{ id: string }>(user, 'POST', '/connections', {
      name: 'Pinned Upstream',
      adapter: 'direct',
      transport: 'http',
      mode: 'existing',
      url: mock.url,
      pinToolDefinitions: true,
    });
    await reqJson(user, 'POST', `/connections/${conn.id}/discover`);
    const tools = await reqJson<{ id: string }[]>(user, 'GET', '/tools');
    await reqJson(user, 'POST', '/profiles', {
      name: 'Code Mode Agent',
      discoveryMode: 'code',
      searchOptions: { strategy: 'lexical' },
      toolIds: tools.map((t) => t.id),
    });

    const res = await fetch(`${h.baseURL}/metrics`, {
      headers: { Authorization: `Bearer ${metricsToken}` },
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('platform_tools_total ');
    expect(body).toContain('platform_tools_pinned ');
    expect(body).toContain('platform_tools_pending_reviews 0');
    expect(body).toContain('platform_guardrails_pending_approvals 0');
    expect(body).toContain('platform_guardrails_dlp_redactions_24h 0');
    expect(body).toContain('platform_guardrails_events_24h{kind="dlp_redacted"} 0');
    expect(body).toContain('platform_agents_by_mode{mode="code"} 1');
    expect(body).toContain('platform_tokens_per_turn_full ');
    expect(body).toContain('platform_tokens_per_turn_exposed ');
    expect(body).toContain('platform_tokens_saved_per_turn ');
  });
});
