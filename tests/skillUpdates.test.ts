import { afterAll, beforeAll, expect, test } from 'vitest';
import { serve } from '@hono/node-server';
import { SkillDiscoveryService } from '../apps/server/src/modules/skills/skillDiscovery.js';
import { harness } from './harness.js';

const SHA_V1 = '1111111111111111111111111111111111111111';
const SHA_V2 = '2222222222222222222222222222222222222222';

let h: Awaited<ReturnType<typeof harness>>;
let mockGitHub: ReturnType<typeof serve>;
let baseUrl: string;
let headSha = SHA_V1;

const repoFilesBySha: Record<string, Record<string, string>> = {
  [SHA_V1]: {
    'skills/sql-auditor/SKILL.md':
      '---\nname: sql-auditor\ndescription: Audit SQL queries v1.\n---\n# SQL Auditor v1\nCheck WHERE clauses.\n',
  },
  [SHA_V2]: {
    'skills/sql-auditor/SKILL.md':
      '---\nname: sql-auditor\ndescription: Audit SQL queries v2 with index checks.\n---\n# SQL Auditor v2\nCheck WHERE clauses and composite indexes.\n',
    'skills/sql-auditor/references/indexes.md': '# Index Guide\nPrefer selective leading columns.\n',
  },
};

beforeAll(async () => {
  h = await harness();

  mockGitHub = serve({
    port: 0,
    fetch: (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/api/repos/demo-org/skills-repo') {
        return new Response(JSON.stringify({ default_branch: 'main' }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/api/repos/demo-org/skills-repo/commits/main') {
        return new Response(JSON.stringify({ sha: headSha }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      for (const sha of [SHA_V1, SHA_V2]) {
        if (url.pathname === `/api/repos/demo-org/skills-repo/git/trees/${sha}`) {
          const files = repoFilesBySha[sha]!;
          return new Response(
            JSON.stringify({
              tree: Object.keys(files).map((path) => ({ path, type: 'blob' })),
            }),
            { headers: { 'Content-Type': 'application/json' } },
          );
        }
        const rawPrefix = `/raw/demo-org/skills-repo/${sha}/`;
        if (url.pathname.startsWith(rawPrefix)) {
          const rel = decodeURIComponent(url.pathname.slice(rawPrefix.length));
          const content = repoFilesBySha[sha]?.[rel];
          if (content !== undefined) return new Response(content, { status: 200 });
        }
      }
      return new Response('not found', { status: 404 });
    },
  });

  await new Promise<void>((resolve) => mockGitHub.once('listening', resolve));
  const addr = mockGitHub.address();
  if (!addr || typeof addr === 'string') throw new Error('expected numeric port');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await h?.close();
  await new Promise<void>((resolve, reject) =>
    mockGitHub?.close((err) => (err ? reject(err) : resolve())),
  );
});

test('Skills safe update detects upstream commit, previews file-level diffs, migrates Agents, and rolls back via activate', async () => {
  const { cookie, ownerId } = await h.signup();
  const origin = h.config.WEB_ORIGIN;

  const discovery = new SkillDiscoveryService({
    apiBaseUrl: `${baseUrl}/api`,
    rawBaseUrl: `${baseUrl}/raw`,
  });

  // 1. Import Skill v1 at SHA_V1 and authorize it on an Agent profile.
  headSha = SHA_V1;
  const imp1 = await discovery.importFromGitHub({
    url: 'https://github.com/demo-org/skills-repo/tree/main/skills/sql-auditor',
  });
  const v1 = (await h.services.skills.import(ownerId, imp1))!;
  expect(v1.revision).toBe(SHA_V1);

  const agent = (await h.services.profiles.save(ownerId, {
    name: 'DBA Agent',
    instructions: 'audit sql',
    toolIds: [],
    contentIds: [],
    skillVersionIds: [v1.id],
    artifactIds: [],
  }))!;

  // Initially up to date.
  const check1 = await discovery.checkUpdates([v1]);
  expect(check1[v1.id]?.status).toBe('up_to_date');

  // 2. Upstream pushes SHA_V2 with modified SKILL.md and new references/indexes.md.
  headSha = SHA_V2;
  const check2 = await discovery.checkUpdates([v1]);
  expect(check2[v1.id]?.status).toBe('update_available');
  expect(check2[v1.id]?.latestRevision).toBe(SHA_V2);

  // 3. Preview file-level diff before pulling.
  const preview = await discovery.previewSkillUpdate(v1);
  expect(preview.upToDate).toBe(false);
  expect(preview.latestRevision).toBe(SHA_V2);
  expect(preview.changes.map((c) => `${c.kind}:${c.path}`)).toEqual([
    'modified:SKILL.md',
    'added:references/indexes.md',
  ]);
  expect(preview.changes[0]?.beforeText).toContain('SQL Auditor v1');
  expect(preview.changes[0]?.afterText).toContain('SQL Auditor v2');

  // 4. Import v2 and migrate Agent references atomically.
  const latest = await discovery.fetchLatestForSkill(v1);
  const v2 = (await h.services.skills.import(ownerId, latest))!;
  expect(v2.id).not.toBe(v1.id);
  expect(v2.revision).toBe(SHA_V2);

  const migrated = await h.services.skills.activateVersion(ownerId, v2.id);
  expect(migrated.migratedProfiles).toEqual([{ id: agent.id, name: 'DBA Agent' }]);

  const agentAfterUpgrade = await h.services.profiles.owned(ownerId, agent.id);
  expect(agentAfterUpgrade.skillVersionIds).toEqual([v2.id]);

  // Verify GET /api/v1/skills returns usedByProfiles accurately.
  const listRes = await h.app.request('/api/v1/skills', { headers: { cookie } });
  expect(listRes.status).toBe(200);
  const skillsList = (await listRes.json()) as {
    id: string;
    usedByProfiles: { id: string; name: string }[];
  }[];
  expect(skillsList.find((s) => s.id === v2.id)?.usedByProfiles).toEqual([
    { id: agent.id, name: 'DBA Agent' },
  ]);
  expect(skillsList.find((s) => s.id === v1.id)?.usedByProfiles).toEqual([]);

  // 5. Rollback via POST /api/v1/skills/:v1Id/activate -> Agent switches back to v1!
  const rollbackRes = await h.app.request(`/api/v1/skills/${v1.id}/activate`, {
    method: 'POST',
    headers: { cookie, Origin: origin },
  });
  expect(rollbackRes.status).toBe(200);
  const rolled = (await rollbackRes.json()) as { migratedProfiles: { id: string; name: string }[] };
  expect(rolled.migratedProfiles).toEqual([{ id: agent.id, name: 'DBA Agent' }]);

  const agentAfterRollback = await h.services.profiles.owned(ownerId, agent.id);
  expect(agentAfterRollback.skillVersionIds).toEqual([v1.id]);
});
