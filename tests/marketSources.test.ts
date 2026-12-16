import { describe, expect, test } from 'vitest';
import {
  DEFAULT_MARKET_SOURCES,
  marketSourcesInput,
  parseCursorMcpInput,
} from '../packages/contracts/src/index.js';

describe('Cursor MCP link parser and market source configuration', () => {
  test('parses cursor:// deeplink for stdio server with URL-safe base64 and warnings', () => {
    const config = {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-postgres'],
      env: { DATABASE_URL: 'YOUR_DATABASE_URL' },
    };
    const b64 = Buffer.from(JSON.stringify(config), 'utf8').toString('base64url');
    const link = `cursor://anysphere.cursor-deeplink/mcp/install?name=postgres&config=${b64}`;

    const servers = parseCursorMcpInput(link);
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({
      name: 'postgres',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-postgres'],
      env: { DATABASE_URL: 'YOUR_DATABASE_URL' },
    });
    expect(servers[0]!.warnings).toEqual([
      '环境变量 DATABASE_URL 疑似占位符，请替换为真实值',
    ]);
  });

  test('parses cursor.com web install-mcp link for remote HTTP/SSE server', () => {
    const config = {
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer token-123' },
    };
    const b64 = encodeURIComponent(Buffer.from(JSON.stringify(config), 'utf8').toString('base64'));
    const link = `https://cursor.com/en/install-mcp?name=context7&config=${b64}`;

    const servers = parseCursorMcpInput(link);
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({
      name: 'context7',
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer token-123' },
      warnings: [],
    });
  });

  test('parses standard mcp.json with multiple servers', () => {
    const raw = JSON.stringify({
      mcpServers: {
        docs: { url: 'https://docs.mcp.cloudflare.com/mcp' },
        legacy: { url: 'https://example.test/sse' },
      },
    });
    const servers = parseCursorMcpInput(raw);
    expect(servers.map((s) => ({ name: s.name, transport: s.transport }))).toEqual([
      { name: 'docs', transport: 'http' },
      { name: 'legacy', transport: 'sse' },
    ]);
  });

  test('marketSourcesInput validates defaults and enforces at least one registry source', () => {
    expect(marketSourcesInput.parse({ sources: DEFAULT_MARKET_SOURCES }).sources.length).toBeGreaterThanOrEqual(
      3,
    );
    expect(() =>
      marketSourcesInput.parse({
        sources: [
          {
            id: 'cursor-only',
            name: 'Cursor Directory',
            kind: 'directory',
            url: 'https://cursor.directory/mcp',
          },
        ],
      }),
    ).toThrow(/在线 Registry/);
  });
});
