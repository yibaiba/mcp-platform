import { afterAll, beforeAll, expect, test } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  searchToolsLexically,
  tokenizeText,
} from '../apps/server/src/modules/discovery/lexicalSearch.js';
import { harness } from './harness.js';
import { fixtureMcp } from './fixtureMcp.js';

let h: Awaited<ReturnType<typeof harness>>;
let upstream: Awaited<ReturnType<typeof fixtureMcp>>;

beforeAll(async () => {
  h = await harness();
  upstream = await fixtureMcp();
});

afterAll(async () => {
  await h?.close();
  await upstream?.close();
});

test('lexical scorer tokenizes English camelCase/snake_case and CJK text deterministically', () => {
  expect(tokenizeText('createGitHub_issue')).toEqual(['create', 'git', 'hub', 'issue']);
  expect(tokenizeText('查询日志')).toEqual(['查', '查询', '询', '询日', '日', '日志', '志']);

  const docs = [
    {
      toolId: 't_1',
      name: 'send_email',
      exposedName: 'mail__send_email',
      description: '发送电子邮件通知给收件人',
      parameterNames: ['recipient', 'subject'],
    },
    {
      toolId: 't_2',
      name: 'queryLogs',
      exposedName: 'obs__query_logs',
      description: 'Search production error logs by traceId',
      parameterNames: ['traceId', 'severity'],
    },
  ];

  const en = searchToolsLexically(docs, { query: 'traceId error logs', minScore: 0.3, limit: 5 });
  expect(en.map((hit) => hit.toolId)).toEqual(['t_2']);
  expect(en[0]!.score).toBeGreaterThanOrEqual(0.3);

  const zh = searchToolsLexically(docs, { query: '发送邮件', minScore: 0.3, limit: 5 });
  expect(zh.map((hit) => hit.toolId)).toEqual(['t_1']);

  const miss = searchToolsLexically(docs, { query: 'kubernetes helm', minScore: 0.3, limit: 5 });
  expect(miss).toEqual([]);
});

test('zero-config lexical search works without embedding, respects authorization, and reports token savings', async () => {
  const owner = await h.signup();
  const connection = await h.services.connections.create(owner.ownerId, {
    name: 'lex-srv',
    adapter: 'direct',
    mode: 'existing',
    transport: 'http',
    url: upstream.url,
  });
  const [tool] = await h.services.connections.discover(owner.ownerId, connection.id);
  expect(tool).toBeTruthy();

  // Exact strategy without embedding MUST still be rejected explicitly (no silent fallback).
  await expect(
    h.services.profiles.save(owner.ownerId, {
      name: 'missing-embed',
      toolIds: [tool!.id],
      discoveryMode: 'search',
      searchOptions: { strategy: 'exact', minScore: 0.3 },
    }),
  ).rejects.toMatchObject({ code: 'EMBEDDING_CONFIG' });

  // Lexical strategy saves cleanly without any embedding config.
  const profile = (await h.services.profiles.save(owner.ownerId, {
    name: 'lexical-profile',
    toolIds: [tool!.id],
    discoveryMode: 'search',
    searchOptions: { strategy: 'lexical', minScore: 0.3 },
    catalog: {
      tools: {
        [tool!.id]: {
          alias: 'public_echo',
          description: '回显输入文本的测试工具',
          hiddenParameters: ['delay'],
        },
      },
    },
  }))!;
  expect(profile.embedding).toBeNull();
  expect(profile.searchOptions.strategy).toBe('lexical');

  // Index status and rebuild succeed without calling any external embedding endpoint.
  const statusRes = await fetch(`${h.baseURL}/api/v1/profiles/${profile.id}/search-index`, {
    headers: { Cookie: owner.cookie },
  });
  expect(statusRes.status).toBe(200);
  expect(await statusRes.json()).toMatchObject({
    strategy: 'lexical',
    tools: 1,
    indexed: 1,
    hnsw: { state: 'not_applicable' },
  });

  const rebuildRes = await fetch(
    `${h.baseURL}/api/v1/profiles/${profile.id}/search-index/rebuild`,
    {
      method: 'POST',
      headers: { Cookie: owner.cookie, Origin: h.baseURL },
    },
  );
  expect(rebuildRes.status).toBe(200);

  // Footprint endpoint includes derived token savings fields alongside original contract.
  const footprintRes = await fetch(`${h.baseURL}/api/v1/profiles/${profile.id}/context-footprint`, {
    headers: { Cookie: owner.cookie },
  });
  expect(footprintRes.status).toBe(200);
  const footprint = (await footprintRes.json()) as {
    encoding: string;
    estimated: boolean;
    billing: boolean;
    mode: string;
    strategy: string;
    full: { tools: number; tokens: number };
    exposed: { tools: number; tokens: number };
    savedTokens: number;
    savedPercent: number;
  };
  expect(footprint).toMatchObject({
    encoding: 'o200k_base',
    estimated: true,
    billing: false,
    mode: 'search',
    strategy: 'lexical',
  });
  expect(footprint.savedTokens).toBe(Math.max(0, footprint.full.tokens - footprint.exposed.tokens));
  expect(footprint.savedPercent).toBeGreaterThanOrEqual(0);
  expect(footprint.savedPercent).toBeLessThanOrEqual(100);

  // Real MCP client discovers via lexical search (both English and Chinese) and invokes once.
  const key = await h.services.profiles.issue(owner.ownerId, profile.id);
  const client = new Client({ name: 'lexical-client', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${h.baseURL}/mcp/${profile.id}`), {
      requestInit: { headers: { Authorization: `Bearer ${key.token}` } },
    }),
  );
  try {
    expect((await client.listTools()).tools.map((row) => row.name)).toEqual([
      'platform_tools_search',
      'platform_tools_definition',
      'platform_tools_call',
    ]);
    const foundZh = await client.callTool({
      name: 'platform_tools_search',
      arguments: { query: '回显文本' },
    });
    expect(JSON.stringify(foundZh)).toContain(tool!.id);
    expect(JSON.stringify(foundZh)).toContain('public_echo');

    const before = upstream.count();
    const called = await client.callTool({
      name: 'platform_tools_call',
      arguments: { toolId: tool!.id, arguments: { value: 'hello-lexical' } },
    });
    expect(upstream.count()).toBe(before + 1);
    expect(JSON.stringify(called)).toContain('"name":"echo"');
  } finally {
    await client.close();
  }
});
