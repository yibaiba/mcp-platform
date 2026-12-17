import { describe, expect, it } from 'vitest';
import { exportMcpJson, previewImport } from '../apps/server/src/modules/mcp/importService.js';
import type { ConnectionService } from '../apps/server/src/modules/mcp/connectionService.js';
import {
  createHostVerifier,
  formatKnownHostEntry,
  parseKnownHostKey,
} from '../apps/server/src/modules/sftp/hostVerifier.js';
import {
  buildArgumentsFromForm,
  extractSchemaFields,
  generateSampleArguments,
  seedFormValues,
} from '../apps/web/src/features/tools/toolSchema.js';
import { safeHttpUrl } from '../apps/web/src/lib/url.js';

describe('Batch mcp.json importer normalization', () => {
  it('supports VS Code servers, Windsurf serverUrl, streamableHttp alias, and disabled flags', () => {
    const rows = previewImport({
      servers: {
        docs: {
          type: 'streamableHttp',
          serverUrl: 'https://docs.example.test/mcp',
          headers: { Authorization: 'Bearer tok' },
        },
        legacy: {
          type: 'SSE',
          url: 'https://sse.example.test/sse',
          disabled: true,
        },
      },
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      name: 'docs',
      errors: [],
      disabled: false,
      config: {
        transport: 'http',
        adapter: 'direct',
        url: 'https://docs.example.test/mcp',
      },
    });
    expect(rows[1]).toMatchObject({
      name: 'legacy',
      errors: [],
      disabled: true,
      config: {
        transport: 'sse',
        url: 'https://sse.example.test/sse',
      },
    });
    expect(rows[1]!.warnings.some((w) => w.field === 'disabled')).toBe(true);
  });

  it('supports bare server maps, stdioTarget=direct, and selectedNames filtering', () => {
    const rows = previewImport({
      github: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
      },
      remote: {
        url: 'https://mcp.example.test/mcp',
      },
      stdioTarget: 'direct',
      selectedNames: ['github'],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'github',
      needsDevice: false,
      errors: [],
      config: {
        adapter: 'direct',
        transport: 'stdio',
        mode: 'managed',
        command: 'npx',
      },
    });
  });

  it('keeps stdio bound to device by default when deviceId and stdioTarget are omitted', () => {
    const rows = previewImport({
      mcpServers: {
        local: { command: 'node', args: ['server.js'] },
      },
    });
    expect(rows[0]).toMatchObject({
      name: 'local',
      needsDevice: true,
      config: { adapter: 'device', transport: 'stdio' },
    });
    expect(rows[0]!.errors.length).toBeGreaterThan(0);
  });
});

describe('Tool Playground JSON Schema form & sample generation', () => {
  it('extracts examples/defaults/types and generates valid sample arguments', () => {
    const fields = extractSchemaFields({
      type: 'object',
      required: ['query', 'limit'],
      properties: {
        query: { type: 'string', examples: ['mcp security'] },
        limit: { type: 'integer', minimum: 5 },
        mode: { type: 'string', enum: ['fast', 'deep'] },
        dryRun: { type: 'boolean', default: true },
        filters: { type: 'object' },
        tags: { type: 'array' },
      },
    });
    const sample = generateSampleArguments(fields);
    expect(sample).toEqual({
      query: 'mcp security',
      limit: 5,
      mode: 'fast',
      dryRun: true,
      filters: {},
      tags: [],
    });
    const seeded = seedFormValues(fields, sample);
    expect(buildArgumentsFromForm(fields, seeded)).toEqual(sample);
  });
});

describe('Standard mcp.json export (secret-redacted)', () => {
  it('exports HTTP/SSE/stdio with secrets redacted, skips platform-only sources, and disambiguates duplicate names', async () => {
    const fakeService = {
      listForMcpExport: async () => [
        {
          id: '1',
          name: 'docs',
          source: 'mcp',
          adapter: 'direct',
          transport: 'http',
          url: 'https://docs.example.test/mcp',
          urlHasQuery: true,
          command: undefined,
          args: [],
          cwd: undefined,
          envKeys: [],
          headerKeys: ['Authorization'],
        },
        {
          id: '2',
          name: 'docs',
          source: 'mcp',
          adapter: 'direct',
          transport: 'sse',
          url: 'https://legacy.example.test/sse',
          urlHasQuery: false,
          command: undefined,
          args: [],
          cwd: undefined,
          envKeys: [],
          headerKeys: [],
        },
        {
          id: '3',
          name: 'github',
          source: 'mcp',
          adapter: 'device',
          transport: 'stdio',
          url: undefined,
          urlHasQuery: false,
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          cwd: '/work',
          envKeys: ['GITHUB_TOKEN'],
          headerKeys: [],
        },
        {
          id: '4',
          name: 'prod-sftp',
          source: 'sftp',
          adapter: 'direct',
          transport: 'http',
          url: undefined,
          urlHasQuery: false,
          command: undefined,
          args: [],
          cwd: undefined,
          envKeys: [],
          headerKeys: [],
        },
        {
          id: '5',
          name: 'remote-ssh',
          source: 'mcp',
          adapter: 'direct',
          transport: 'ssh-stdio',
          url: undefined,
          urlHasQuery: false,
          command: 'node',
          args: [],
          cwd: undefined,
          envKeys: [],
          headerKeys: [],
        },
      ],
    } as unknown as ConnectionService;

    const exported = await exportMcpJson(fakeService, 'owner-1');
    expect(exported.exportedCount).toBe(3);
    expect(exported.mcpServers).toEqual({
      docs: {
        url: 'https://docs.example.test/mcp',
        type: 'streamable-http',
        headers: { Authorization: '<REDACTED>' },
      },
      'docs (2)': {
        url: 'https://legacy.example.test/sse',
        type: 'sse',
      },
      github: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        cwd: '/work',
        env: { GITHUB_TOKEN: '<REDACTED>' },
      },
    });
    expect(exported.skipped).toHaveLength(2);
    expect(exported.notes.some((n) => n.includes('<REDACTED>'))).toBe(true);
    expect(exported.notes.some((n) => n.includes('查询参数'))).toBe(true);
  });
});

describe('SSH/SFTP TOFU host key pinning & safeHttpUrl', () => {
  it('captures formatted known_hosts entry on first use and rejects a different key afterwards', () => {
    const typeBuf = Buffer.from('ssh-ed25519', 'ascii');
    const makeWireKey = (seed: number) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(typeBuf.length, 0);
      return Buffer.concat([len, typeBuf, Buffer.alloc(32, seed)]);
    };
    const keyA = makeWireKey(0xaa);
    const keyB = makeWireKey(0xbb);

    let persisted: string | undefined;
    const verifier = createHostVerifier({
      trustFirstUse: true,
      host: '10.0.0.5',
      port: 2222,
      onFirstUse: (line) => {
        persisted = line;
      },
    });

    expect(verifier.verify(keyA)).toBe(true);
    expect(persisted).toBe(formatKnownHostEntry('10.0.0.5', 2222, keyA));
    expect(persisted?.startsWith('[10.0.0.5]:2222 ssh-ed25519 ')).toBe(true);
    expect(parseKnownHostKey(persisted!).key.equals(keyA)).toBe(true);
    // Same key remains accepted, rotated/MITM key is rejected.
    expect(verifier.verify(keyA)).toBe(true);
    expect(verifier.verify(keyB)).toBe(false);
    expect(verifier.getFailure()).toContain('主机指纹校验失败');
  });

  it('allows only http(s) URLs and strips embedded credentials in safeHttpUrl', () => {
    expect(safeHttpUrl('https://github.com/cursor/plugins')).toBe(
      'https://github.com/cursor/plugins',
    );
    expect(safeHttpUrl('https://user:secret@example.com/path?a=1')).toBe(
      'https://example.com/path?a=1',
    );
    expect(safeHttpUrl('javascript:alert(1)')).toBeUndefined();
    expect(safeHttpUrl('data:text/html,<h1>hi</h1>')).toBeUndefined();
    expect(safeHttpUrl('file:///etc/passwd')).toBeUndefined();
    expect(safeHttpUrl('   ')).toBeUndefined();
  });
});
