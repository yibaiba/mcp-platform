import { afterAll, beforeAll, expect, test } from 'vitest';
import { serve } from '@hono/node-server';
import { eq } from 'drizzle-orm';
import { networkConfiguration, updateChecks } from '../packages/db/src/index.js';
import { rewritePackageVersion } from '../packages/network/src/runner.js';
import { harness } from './harness.js';

let h: Awaited<ReturnType<typeof harness>>;
let registryServer: ReturnType<typeof serve>;
let registryUrl: string;

const SYNTHETIC_ARG_SECRET = ['arg', 'secret', 'value', '9999'].join('-');

beforeAll(async () => {
  h = await harness({ hostStdio: true });
  await h.db.delete(networkConfiguration);

  registryServer = serve({
    port: 0,
    fetch: (req) => {
      const url = new URL(req.url);
      if (url.pathname.includes('mcp-srv')) {
        return new Response(
          JSON.stringify({
            name: '@demo/mcp-srv',
            versions: {
              '1.0.0': {},
              '1.4.2': {},
              '2.0.0-beta.1': {},
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    },
  });
  await new Promise<void>((resolve) => registryServer.once('listening', resolve));
  const addr = registryServer.address();
  if (!addr || typeof addr === 'string') throw new Error('expected numeric port');
  registryUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (h) await h.db.delete(networkConfiguration);
  await h?.close();
  await new Promise<void>((resolve, reject) =>
    registryServer?.close((err) => (err ? reject(err) : resolve())),
  );
});

test('rewritePackageVersion rewrites npx, npm exec, uvx, and uv tool run declarations and rejects non-static commands', () => {
  const npxRes = rewritePackageVersion(
    { command: 'npx', args: ['-y', '@demo/mcp-srv@1.0.0', '--port', '8080'] },
    '1.4.2',
  );
  expect(npxRes.args).toEqual(['-y', '@demo/mcp-srv@1.4.2', '--port', '8080']);
  expect(npxRes.previousVersion).toBe('1.0.0');

  const npmExec = rewritePackageVersion(
    { command: 'npm', args: ['exec', '--package=@demo/mcp-srv@1.0.0', '--', 'mcp-srv'] },
    '1.4.2',
  );
  expect(npmExec.args).toEqual(['exec', '--package=@demo/mcp-srv@1.4.2', '--', 'mcp-srv']);

  const uvxRes = rewritePackageVersion(
    { command: 'uvx', args: ['mcp-server-sqlite==0.5.0', '--db', '/tmp/a.db'] },
    '0.9.1',
  );
  expect(uvxRes.args).toEqual(['mcp-server-sqlite==0.9.1', '--db', '/tmp/a.db']);

  const uvTool = rewritePackageVersion(
    { command: 'uv', args: ['tool', 'run', '--from', 'mcp-server-git', 'mcp-server-git'] },
    '1.2.0',
  );
  expect(uvTool.args).toEqual([
    'tool',
    'run',
    '--from',
    'mcp-server-git==1.2.0',
    'mcp-server-git',
  ]);

  expect(() =>
    rewritePackageVersion({ command: 'bash', args: ['-c', 'echo hi'] }, '1.0.0'),
  ).toThrow();
});

test('MCP package updates support batch check-all, safe 1-click upgrade with masked rollback snapshot, and rollback', async () => {
  const { cookie, ownerId } = await h.signup({ role: 'admin' });
  const origin = h.config.WEB_ORIGIN;

  // 1. Configure platform npmRegistry mirror to our loopback mock registry.
  const netGet = await h.app.request('/api/v1/admin/network-settings', { headers: { cookie } });
  expect(netGet.status).toBe(200);
  const netView = (await netGet.json()) as { revision: number; settings: Record<string, unknown> };

  const netSave = await h.app.request('/api/v1/admin/network-settings', {
    method: 'PUT',
    headers: { cookie, Origin: origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      revision: netView.revision,
      settings: {
        ...netView.settings,
        npmRegistry: registryUrl,
        replacePublicSources: true,
      },
      secrets: {},
    }),
  });
  expect(netSave.status).toBe(200);

  // Verify mirror-status reports npm active.
  const mirrorRes = await h.app.request('/api/v1/network/mirror-status', { headers: { cookie } });
  expect(mirrorRes.status).toBe(200);
  const mirror = (await mirrorRes.json()) as { npmRegistry: boolean; activeCount: number };
  expect(mirror.npmRegistry).toBe(true);
  expect(mirror.activeCount).toBeGreaterThanOrEqual(1);

  // 2. Create a host stdio npx connection with a sensitive argument.
  const conn = await h.services.connections.create(ownerId, {
    name: 'Demo NPM MCP',
    transport: 'stdio',
    mode: 'managed',
    adapter: 'direct',
    command: 'npx',
    args: ['-y', '@demo/mcp-srv@1.0.0', '--token', SYNTHETIC_ARG_SECRET],
    sensitiveArguments: [3],
  });

  // 3. Batch check-all detects 1.4.2 (ignoring 2.0.0-beta.1 prerelease).
  const checkAllRes = await h.app.request('/api/v1/connections/package-updates/check-all', {
    method: 'POST',
    headers: { cookie, Origin: origin },
  });
  expect(checkAllRes.status).toBe(200);
  const checkAll = (await checkAllRes.json()) as {
    total: number;
    updatesAvailable: number;
    statuses: Record<string, { latest: string; updateAvailable: boolean; canUpgrade: boolean }>;
  };
  expect(checkAll.total).toBe(1);
  expect(checkAll.updatesAvailable).toBe(1);
  expect(checkAll.statuses[conn.id]?.latest).toBe('1.4.2');
  expect(checkAll.statuses[conn.id]?.updateAvailable).toBe(true);
  expect(checkAll.statuses[conn.id]?.canUpgrade).toBe(true);

  // 4. Safe upgrade to 1.4.2 (rediscover=false since npx binary is not executed in fixture).
  const upgradeRes = await h.app.request(`/api/v1/connections/${conn.id}/package-update/upgrade`, {
    method: 'POST',
    headers: { cookie, Origin: origin, 'content-type': 'application/json' },
    body: JSON.stringify({ targetVersion: '1.4.2', rediscover: false }),
  });
  expect(upgradeRes.status).toBe(200);
  const upgraded = (await upgradeRes.json()) as {
    upgradedFrom: string;
    upgradedTo: string;
    rollbackAvailable: { version: string };
  };
  expect(upgraded.upgradedFrom).toBe('1.0.0');
  expect(upgraded.upgradedTo).toBe('1.4.2');
  expect(upgraded.rollbackAvailable.version).toBe('1.0.0');

  // Verify persisted rollbackSnapshot in DB NEVER contains the sensitive argument plaintext!
  const [checkRow] = await h.db
    .select()
    .from(updateChecks)
    .where(eq(updateChecks.connectionId, conn.id));
  expect(JSON.stringify(checkRow?.result ?? {})).not.toContain(SYNTHETIC_ARG_SECRET);

  // Verify connection config now pins 1.4.2 while preserving the real sensitive argument.
  const afterUpgradeCtx = await h.services.connections.context(ownerId, conn.id);
  expect(afterUpgradeCtx.config.args).toEqual([
    '-y',
    '@demo/mcp-srv@1.4.2',
    '--token',
    SYNTHETIC_ARG_SECRET,
  ]);

  // 5. Rollback to 1.0.0 and verify both version and sensitive argument are restored intact!
  const rollbackRes = await h.app.request(
    `/api/v1/connections/${conn.id}/package-update/rollback`,
    {
      method: 'POST',
      headers: { cookie, Origin: origin },
    },
  );
  expect(rollbackRes.status).toBe(200);
  const rolled = (await rollbackRes.json()) as { rolledBackTo: string };
  expect(rolled.rolledBackTo).toBe('1.0.0');

  const afterRollbackCtx = await h.services.connections.context(ownerId, conn.id);
  expect(afterRollbackCtx.config.args).toEqual([
    '-y',
    '@demo/mcp-srv@1.0.0',
    '--token',
    SYNTHETIC_ARG_SECRET,
  ]);
});
