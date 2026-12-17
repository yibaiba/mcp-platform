import { afterAll, beforeAll, expect, test } from 'vitest';
import { serve } from '@hono/node-server';
import {
  SkillDiscoveryService,
  normalizeSkillSlug,
  parseGitHubSkillTarget,
} from '../apps/server/src/modules/skills/skillDiscovery.js';
import { validatePackage } from '../apps/server/src/modules/skills/packageService.js';

const MOCK_SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

let mockServer: ReturnType<typeof serve>;
let baseUrl: string;
let treeCalls = 0;

beforeAll(async () => {
  const files: Record<string, string> = {
    'skills/sql-auditor/SKILL.md':
      '---\nname: SQL Auditor\ndescription: Audit SQL queries for safety and index usage.\n---\n# SQL Auditor\nCheck queries.\n',
    'skills/sql-auditor/references/checklist.md': '# Checklist\n- Always verify WHERE clause\n',
    'skills/pdf-helper/SKILL.md':
      '---\nname: pdf-helper\ndescription: Extract and summarize PDF documents.\n---\n# PDF Helper\n',
  };

  mockServer = serve({
    port: 0,
    fetch: (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/api/repos/demo-org/skills-repo') {
        return new Response(JSON.stringify({ default_branch: 'main' }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/api/repos/demo-org/skills-repo/commits/main') {
        return new Response(JSON.stringify({ sha: MOCK_SHA }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === `/api/repos/demo-org/skills-repo/git/trees/${MOCK_SHA}`) {
        treeCalls += 1;
        return new Response(
          JSON.stringify({
            tree: Object.keys(files).map((path) => ({ path, type: 'blob' })),
          }),
          { headers: { 'Content-Type': 'application/json' } },
        );
      }
      const rawPrefix = `/raw/demo-org/skills-repo/${MOCK_SHA}/`;
      if (url.pathname.startsWith(rawPrefix)) {
        const rel = decodeURIComponent(url.pathname.slice(rawPrefix.length));
        if (rel in files) {
          return new Response(files[rel], { status: 200 });
        }
      }
      return new Response('not found', { status: 404 });
    },
  });

  await new Promise<void>((resolve) => mockServer.once('listening', resolve));
  const addr = mockServer.address();
  if (!addr || typeof addr === 'string') throw new Error('expected numeric port');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    mockServer?.close((err) => (err ? reject(err) : resolve())),
  );
});

test('parseGitHubSkillTarget and normalizeSkillSlug parse shorthand, tree URLs, and blob URLs', () => {
  expect(parseGitHubSkillTarget('anthropics/skills')).toEqual({
    owner: 'anthropics',
    repo: 'skills',
    ref: undefined,
    subpath: '',
  });
  expect(
    parseGitHubSkillTarget('https://github.com/anthropics/skills/tree/main/skills/pdf'),
  ).toEqual({
    owner: 'anthropics',
    repo: 'skills',
    ref: 'main',
    subpath: 'skills/pdf',
  });
  expect(
    parseGitHubSkillTarget('https://github.com/demo-org/skills-repo/blob/dev/skills/pdf/SKILL.md'),
  ).toEqual({
    owner: 'demo-org',
    repo: 'skills-repo',
    ref: 'dev',
    subpath: 'skills/pdf',
  });
  expect(normalizeSkillSlug('SQL Auditor_v2')).toBe('sql-auditor-v2');
});

test('SkillDiscoveryService scans multi-skill repos with caching and imports a skill via tree URL without manual 40-char SHA', async () => {
  const discovery = new SkillDiscoveryService({
    apiBaseUrl: `${baseUrl}/api`,
    rawBaseUrl: `${baseUrl}/raw`,
  });

  expect(discovery.listCuratedRepos().some((r) => r.repo === 'anthropics/skills')).toBe(true);

  const scan1 = await discovery.scanRepo({ repo: 'demo-org/skills-repo' });
  expect(scan1.commitSha).toBe(MOCK_SHA);
  expect(scan1.skills).toHaveLength(2);
  const auditor = scan1.skills.find((s) => s.slug === 'sql-auditor')!;
  expect(auditor).toBeTruthy();
  expect(auditor.fileCount).toBe(2);
  expect(auditor.description).toContain('Audit SQL queries');
  expect(treeCalls).toBe(1);

  // Cached second scan does not hit GitHub tree endpoint again
  await discovery.scanRepo({ repo: 'demo-org/skills-repo' });
  expect(treeCalls).toBe(1);

  // Refresh bypasses cache
  await discovery.scanRepo({ repo: 'demo-org/skills-repo', refresh: true });
  expect(treeCalls).toBe(2);

  // Smart import from tree URL (no 40-char SHA needed!) normalizes "SQL Auditor" -> "sql-auditor"
  const imported = await discovery.importFromGitHub({
    url: 'https://github.com/demo-org/skills-repo/tree/main/skills/sql-auditor',
  });
  expect(imported.revision).toBe(MOCK_SHA);
  const validated = validatePackage(imported.package);
  expect(validated.name).toBe('sql-auditor');
  expect(Object.keys(validated.files).sort()).toEqual(['SKILL.md', 'references/checklist.md']);

  // Importing repo root with multiple skills throws MULTIPLE_SKILLS_FOUND
  await expect(
    discovery.importFromGitHub({ url: 'demo-org/skills-repo' }),
  ).rejects.toMatchObject({ code: 'MULTIPLE_SKILLS_FOUND' });
});
