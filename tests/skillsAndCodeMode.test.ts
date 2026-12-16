import { expect, test } from 'vitest';
import { extractSkillDescription, skillToolset } from '../apps/server/src/modules/skills/skillTools.js';
import { executeCodeMode } from '../apps/server/src/modules/discovery/codeMode.js';

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

test('skillToolset hides tools when no skills are attached and exposes catalog + safe file reads when attached', async () => {
  const skillId = '22222222-2222-4222-8222-222222222222';
  const skillRow = {
    id: skillId,
    ownerId: 'owner-1',
    name: 'deploy-checklist',
    digest: 'a'.repeat(64),
    revision: 'v1',
    source: 'upload',
    dependencies: [],
    createdAt: new Date(),
    files: {
      'SKILL.md': b64(
        '---\nname: deploy-checklist\ndescription: Production deployment verification guide\n---\n\n# Steps\n1. Backup DB\n2. Run migrations\n',
      ),
      'references/rollback.md': b64('Rollback steps here'),
    },
  };

  expect(extractSkillDescription(skillRow.files)).toBe('Production deployment verification guide');

  const emptySet = await skillToolset(
    {
      profiles: { owned: async () => ({ skillVersionIds: [] }) } as never,
      skills: { versions: async () => [] } as never,
    },
    { ownerId: 'owner-1', profileId: 'prof-1' },
  );
  expect(emptySet.tools).toHaveLength(0);

  const activeSet = await skillToolset(
    {
      profiles: { owned: async () => ({ skillVersionIds: [skillId] }) } as never,
      skills: { versions: async () => [skillRow] } as never,
    },
    { ownerId: 'owner-1', profileId: 'prof-1' },
  );
  expect(activeSet.tools.map((t) => t.name)).toEqual([
    'platform_skills_catalog',
    'platform_skills_read',
  ]);

  const catalog = await activeSet.call('platform_skills_catalog', {});
  expect(catalog.structuredContent.skills).toEqual([
    {
      id: skillId,
      name: 'deploy-checklist',
      description: 'Production deployment verification guide',
      digest: 'a'.repeat(64),
      revision: 'v1',
      files: ['SKILL.md', 'references/rollback.md'],
    },
  ]);

  const readDefault = await activeSet.call('platform_skills_read', { name: 'deploy-checklist' });
  expect(readDefault.structuredContent.file).toBe('SKILL.md');
  expect(readDefault.structuredContent.content).toContain('Backup DB');

  const readRef = await activeSet.call('platform_skills_read', {
    id: skillId,
    file: 'references/rollback.md',
  });
  expect(readRef.structuredContent.content).toBe('Rollback steps here');

  // Path traversal blocked
  await expect(
    activeSet.call('platform_skills_read', { id: skillId, file: '../etc/passwd' }),
  ).rejects.toThrow(/不安全的相对路径/);

  // Unauthorized skill blocked
  await expect(
    activeSet.call('platform_skills_read', { name: 'unassigned-skill' }),
  ).rejects.toThrow(/未挂载/);
});

test('executeCodeMode orchestrates multi-step search and tool calls in an isolated sandbox', async () => {
  const output = await executeCodeMode({
    code: `
      const hits = await mcp.search('orders');
      console.log('found', hits.length, 'tools');
      const def = await mcp.definition(hits[0].toolId);
      const list = await mcp.call(hits[0].toolId, { status: 'open' });
      const filtered = list.json.items.filter((x) => x.amount >= 100);
      return { toolName: def.definition.name, count: filtered.length, total: filtered.reduce((s, x) => s + x.amount, 0) };
    `,
    search: async (query) => [{ toolId: 'conn:list_orders', query }],
    definition: async (toolId) => ({ toolId, definition: { name: 'list_orders' } }),
    call: async (_toolId, args) => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            status: args.status,
            items: [
              { id: 1, amount: 50 },
              { id: 2, amount: 120 },
              { id: 3, amount: 300 },
            ],
          }),
        },
      ],
    }),
  });

  expect(output.result).toEqual({ toolName: 'list_orders', count: 2, total: 420 });
  expect(output.logs).toEqual(['found 1 tools']);
  expect(output.calls).toHaveLength(1);
  expect(output.calls[0]?.toolId).toBe('conn:list_orders');
  expect(output.calls[0]?.isError).toBe(false);
});

test('executeCodeMode blocks host globals, dynamic codegen, call-limit abuse, oversized results, and infinite loops', async () => {
  const noop = async () => ({ content: [{ type: 'text', text: '{}' }] });

  const dynamicCodeExpr = ['ev', 'al("1+1")'].join('');
  const fnCtorExpr = ['new Func', 'tion("return 1")()'].join('');
  const probe = await executeCodeMode({
    code: `
      let evalBlocked = false;
      try { ${dynamicCodeExpr}; } catch { evalBlocked = true; }
      let fnBlocked = false;
      try { ${fnCtorExpr}; } catch { fnBlocked = true; }
      return {
        hasProcess: typeof process !== 'undefined',
        hasRequire: typeof require !== 'undefined',
        hasFetch: typeof fetch !== 'undefined',
        hasBuffer: typeof Buffer !== 'undefined',
        evalBlocked,
        fnBlocked,
      };
    `,
    search: async () => [],
    definition: async () => ({}),
    call: noop,
  });
  expect(probe.result).toEqual({
    hasProcess: false,
    hasRequire: false,
    hasFetch: false,
    hasBuffer: false,
    evalBlocked: true,
    fnBlocked: true,
  });

  // Enforces call budget
  await expect(
    executeCodeMode({
      code: `
        for (let i = 0; i < 4; i++) await mcp.call('t1', { i });
        return 'ok';
      `,
      maxCalls: 2,
      search: async () => [],
      definition: async () => ({}),
      call: noop,
    }),
  ).rejects.toThrow(/最多允许调用 2 次工具/);

  // Enforces result size cap
  await expect(
    executeCodeMode({
      code: `return 'x'.repeat(100000);`,
      search: async () => [],
      definition: async () => ({}),
      call: noop,
    }),
  ).rejects.toThrow(/上限/);

  // Terminates infinite loop promptly
  const started = Date.now();
  await expect(
    executeCodeMode({
      code: `while (true) {}`,
      timeoutMs: 1000,
      search: async () => [],
      definition: async () => ({}),
      call: noop,
    }),
  ).rejects.toThrow(/超时/);
  expect(Date.now() - started).toBeLessThan(5000);
});
