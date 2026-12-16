import { describe, expect, test } from 'vitest';
import {
  DEFAULT_MARKET_SOURCES,
  marketSelection,
  marketSourcesInput,
  parseCursorMcpInput,
} from '../packages/contracts/src/index.js';
import {
  GitHubMarketplaceClient,
  compileGitHubChoice,
  isGitHubMarketplaceInput,
  normalizeGitHubRepoUrl,
  parseGitHubMarketplaceUrl,
} from '../apps/server/src/modules/market/githubMarketplaceClient.js';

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
    expect(marketSourcesInput.parse({ sources: DEFAULT_MARKET_SOURCES }).sources.length).toBe(2);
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
    ).toThrow(/在线搜索源/);
  });

  test('parseGitHubMarketplaceUrl handles owner/repo shorthand, github repo, tree branch, and raw URLs', () => {
    expect(isGitHubMarketplaceInput('cursor/plugins')).toBe(true);
    expect(isGitHubMarketplaceInput('https://registry.modelcontextprotocol.io/v0.1/')).toBe(false);
    expect(normalizeGitHubRepoUrl('cursor/plugins')).toBe('https://github.com/cursor/plugins');
    expect(parseGitHubMarketplaceUrl('cursor/plugins')).toEqual({
      owner: 'cursor',
      repo: 'plugins',
    });
    expect(parseGitHubMarketplaceUrl('https://github.com/cursor/plugins')).toEqual({
      owner: 'cursor',
      repo: 'plugins',
      branch: undefined,
    });
    expect(parseGitHubMarketplaceUrl('https://github.com/cursor/plugins/tree/dev')).toEqual({
      owner: 'cursor',
      repo: 'plugins',
      branch: 'dev',
    });
    expect(
      parseGitHubMarketplaceUrl(
        'https://raw.githubusercontent.com/cursor/plugins/main/.cursor-plugin/marketplace.json',
      ),
    ).toEqual({
      owner: 'cursor',
      repo: 'plugins',
      branch: 'main',
      manifestPath: '.cursor-plugin/marketplace.json',
    });
  });

  test('GitHubMarketplaceClient searches marketplace.json and compiles remote/stdio mcp.json with ${VAR} interpolation', async () => {
    const files: Record<string, unknown> = {
      'https://raw.githubusercontent.com/cursor/plugins/main/.cursor-plugin/marketplace.json': {
        name: 'cursor-plugins',
        plugins: [
          { name: 'teaching', source: 'teaching', description: 'Workflow skill only' },
          { name: 'github', source: 'third_party/github', description: 'GitHub MCP integration' },
          {
            name: 'playwright',
            source: 'third_party/playwright',
            description: 'Browser automation MCP',
          },
        ],
      },
      'https://raw.githubusercontent.com/cursor/plugins/main/third_party/github/.cursor-plugin/plugin.json':
        {
          name: 'github',
          displayName: 'GitHub',
          version: '1.2.0',
          description: 'Official GitHub MCP',
        },
      'https://raw.githubusercontent.com/cursor/plugins/main/third_party/github/mcp.json': {
        mcpServers: {
          github: {
            type: 'http',
            url: 'https://api.githubcopilot.com/mcp/',
            headers: { Authorization: 'Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN}' },
          },
        },
      },
      'https://raw.githubusercontent.com/cursor/plugins/main/third_party/playwright/mcp.json': {
        mcpServers: {
          playwright: {
            command: 'npx',
            args: ['-y', '@playwright/mcp@latest'],
          },
        },
      },
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url in files) {
        return new Response(JSON.stringify(files[url]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const client = new GitHubMarketplaceClient({
      fetch: mockFetch,
      repoUrl: 'https://github.com/cursor/plugins',
    });

    const listed = await client.search({});
    // third_party MCP plugins prioritized ahead of workflow-only plugins
    expect(listed.servers.map((s) => s.server.name)).toEqual(['github', 'playwright', 'teaching']);

    const filtered = await client.search({ search: 'play' });
    expect(filtered.servers.map((s) => s.server.name)).toEqual(['playwright']);

    const ghDetail = await client.detail('github');
    expect(ghDetail.choices).toHaveLength(1);
    expect(ghDetail.choices[0]!.distribution).toBe('remote');
    expect(ghDetail.choices[0]!.fields).toEqual([
      expect.objectContaining({
        key: 'var.GITHUB_PERSONAL_ACCESS_TOKEN',
        isRequired: true,
        isSecret: true,
      }),
    ]);

    const compiledRemote = compileGitHubChoice(
      ghDetail,
      marketSelection.parse({
        sourceId: 'cursor-plugins',
        serverName: 'github',
        version: '1.2.0',
        distribution: 'remote',
        index: 0,
        adapter: 'direct',
        name: 'GitHub from Cursor',
        values: { 'var.GITHUB_PERSONAL_ACCESS_TOKEN': 'ghp_test_token' },
      }),
    );
    expect(compiledRemote).toMatchObject({
      transport: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer ghp_test_token' },
    });

    const pwDetail = await client.detail('playwright');
    const compiledStdio = compileGitHubChoice(
      pwDetail,
      marketSelection.parse({
        sourceId: 'cursor-plugins',
        serverName: 'playwright',
        version: 'main',
        distribution: 'package',
        index: 0,
        adapter: 'direct',
        name: 'Playwright from Cursor',
      }),
    );
    expect(compiledStdio).toMatchObject({
      transport: 'stdio',
      mode: 'managed',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest'],
    });
  });
});
