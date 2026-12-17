import { describe, expect, it } from 'vitest';
import { previewImport } from '../apps/server/src/modules/mcp/importService.js';
import {
  buildArgumentsFromForm,
  extractSchemaFields,
  generateSampleArguments,
  seedFormValues,
} from '../apps/web/src/features/tools/toolSchema.js';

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
