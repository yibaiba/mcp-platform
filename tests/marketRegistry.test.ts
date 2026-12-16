import { describe, expect, test } from 'vitest';
import { registryServer } from '../packages/contracts/src/index.js';
import {
  parseRegistryPage,
  RegistryClient,
} from '../apps/server/src/modules/market/registryClient.js';
import { summarizeRegistryServer } from '../apps/server/src/modules/market/marketService.js';

describe('market registry tolerance, summaries, and caching', () => {
  test('parseRegistryPage skips malformed individual entries without failing valid results', () => {
    const page = parseRegistryPage({
      servers: [
        {
          server: {
            name: 'io.example/good',
            version: '1.0.0',
            description: 'Valid server',
            remotes: [{ type: 'streamable-http', url: 'https://example.test/mcp' }],
          },
        },
        {
          server: {
            name: '',
            version: '1.0.0',
          },
        },
        {
          server: {
            name: 'io.example/nonstandard-arg-type',
            version: '1.0.3',
            description: 'Real-world registry entry with empty arg type and empty URLs',
            websiteUrl: '',
            repository: { url: '', source: 'github' },
            packages: [
              {
                registryType: 'npm',
                identifier: 'example-scout-mcp',
                version: '1.0.3',
                transport: { type: 'stdio' },
                packageArguments: [{ type: '', name: '--mode', value: 'read-only' }],
              },
            ],
          },
        },
      ],
      metadata: { nextCursor: 'next-1' },
    });

    expect(page.servers.map((s) => s.server.name)).toEqual([
      'io.example/good',
      'io.example/nonstandard-arg-type',
    ]);
    expect(page.metadata).toEqual({ nextCursor: 'next-1', skipped: 1 });
    expect(page.servers[1]!.server.websiteUrl).toBeUndefined();
    expect(page.servers[1]!.server.repository?.url).toBeUndefined();
    expect(page.servers[1]!.server.packages[0]!.packageArguments[0]!.type).toBeUndefined();
  });

  test('summarizeRegistryServer distinguishes remote, supported package, and unsupported entries', () => {
    const remoteOnly = registryServer.parse({
      name: 'io.example/remote',
      version: '1.0.0',
      description: 'Remote',
      remotes: [{ type: 'streamable-http', url: 'https://example.test/mcp' }],
    });
    expect(summarizeRegistryServer(remoteOnly)).toEqual({
      installable: true,
      remoteCount: 1,
      packageTypes: [],
      unsupportedCount: 0,
      packageOnly: false,
    });

    const ociOnly = registryServer.parse({
      name: 'io.example/docker',
      version: '1.0.0',
      description: 'Docker',
      packages: [
        {
          registryType: 'oci',
          identifier: 'ghcr.io/example/mcp',
          version: '1.0.0',
          transport: { type: 'stdio' },
        },
      ],
    });
    expect(summarizeRegistryServer(ociOnly)).toEqual({
      installable: false,
      remoteCount: 0,
      packageTypes: [],
      unsupportedCount: 1,
      packageOnly: false,
    });

    const npmAndPypi = registryServer.parse({
      name: 'io.example/pkg',
      version: '1.0.0',
      description: 'Packages',
      packages: [
        {
          registryType: 'npm',
          identifier: '@example/mcp',
          version: '1.0.0',
          transport: { type: 'stdio' },
        },
        {
          registryType: 'pypi',
          identifier: 'example-mcp',
          version: '1.0.0',
          transport: { type: 'stdio' },
        },
      ],
    });
    expect(summarizeRegistryServer(npmAndPypi)).toEqual({
      installable: true,
      remoteCount: 0,
      packageTypes: ['npm', 'pypi'],
      unsupportedCount: 0,
      packageOnly: true,
    });
  });

  test('RegistryClient caches search() while keeping detail() uncached for security verification', async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async (input) => {
      calls += 1;
      const url = String(input);
      const body = url.includes('/versions/1.0.0')
        ? {
            server: {
              name: 'io.example/cached',
              version: '1.0.0',
              description: `call-${calls}`,
              remotes: [{ type: 'streamable-http', url: 'https://example.test/mcp' }],
            },
          }
        : {
            servers: [
              {
                server: {
                  name: 'io.example/cached',
                  version: '1.0.0',
                  description: 'Listed',
                  remotes: [{ type: 'streamable-http', url: 'https://example.test/mcp' }],
                },
              },
            ],
            metadata: {},
          };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const client = new RegistryClient({
      fetch: mockFetch,
      baseUrl: 'https://registry.example.test/v0.1/',
      cacheTtlMs: 60_000,
    });

    await client.search({ search: 'cached' });
    await client.search({ search: 'cached' });
    expect(calls).toBe(1);

    const firstDetail = await client.detail('io.example/cached', '1.0.0');
    const secondDetail = await client.detail('io.example/cached', '1.0.0');
    expect(calls).toBe(3);
    expect(firstDetail.server.description).toBe('call-2');
    expect(secondDetail.server.description).toBe('call-3');
  });
});
