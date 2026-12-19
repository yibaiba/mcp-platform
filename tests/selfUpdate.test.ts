import { describe, expect, test, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import {
  SelfUpdateService,
  buildRestoreHint,
  detectDeployMode,
  parseAppliedMigrationCount,
  pnpmInvocation,
  sanitizeDatabaseUrl,
  type CommandRunner,
} from '../apps/server/src/modules/updates/selfUpdateService.js';
import {
  PlatformUpdateService,
  selectRollbackVersions,
} from '../apps/server/src/modules/updates/platformService.js';
import { platformUpdateRoutes } from '../apps/server/src/modules/updates/platformRoutes.js';
import { DiskConnectorFiles } from '../apps/server/src/modules/devices/connectorFiles.js';
import type { ApiEnv } from '../apps/server/src/shared/http.js';
import { AppError } from '../apps/server/src/shared/errors.js';

function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error('timed out waiting for self-update job state'));
      }
    }, 10);
  });
}

describe('detectDeployMode & selectRollbackVersions', () => {
  test('honors explicit docker/source overrides', () => {
    expect(detectDeployMode('docker', process.cwd())).toBe('docker');
    expect(detectDeployMode('source', process.cwd())).toBe('source');
  });

  test('selects up to 3 strictly older stable releases for release builds', () => {
    const releases = [
      {
        tag_name: 'v0.5.0',
        draft: false,
        prerelease: false,
        published_at: '2026-12-20T00:00:00Z',
        body: '',
        html_url: 'https://github.com/yibaiba/mcp-platform/releases/tag/v0.5.0',
      },
      {
        tag_name: 'v0.4.3',
        draft: false,
        prerelease: false,
        published_at: '2026-12-19T00:00:00Z',
        body: '',
        html_url: 'https://github.com/yibaiba/mcp-platform/releases/tag/v0.4.3',
      },
      {
        tag_name: 'v0.4.2',
        draft: false,
        prerelease: false,
        published_at: '2026-12-18T00:00:00Z',
        body: '',
        html_url: 'https://github.com/yibaiba/mcp-platform/releases/tag/v0.4.2',
      },
      {
        tag_name: 'v0.4.1',
        draft: false,
        prerelease: false,
        published_at: '2026-12-17T00:00:00Z',
        body: '',
        html_url: 'https://github.com/yibaiba/mcp-platform/releases/tag/v0.4.1',
      },
      {
        tag_name: 'v0.4.0',
        draft: false,
        prerelease: false,
        published_at: '2026-12-16T00:00:00Z',
        body: '',
        html_url: 'https://github.com/yibaiba/mcp-platform/releases/tag/v0.4.0',
      },
      {
        tag_name: 'v0.3.9',
        draft: false,
        prerelease: false,
        published_at: '2026-12-15T00:00:00Z',
        body: '',
        html_url: 'https://github.com/yibaiba/mcp-platform/releases/tag/v0.3.9',
      },
    ];
    const rollbacks = selectRollbackVersions(
      { version: 'v0.4.3', commit: 'abc', builtAt: null, release: true },
      releases,
    );
    expect(rollbacks.map((r) => r.version)).toEqual(['v0.4.2', 'v0.4.1', 'v0.4.0']);

    const devRollbacks = selectRollbackVersions(
      { version: 'dev', commit: 'abc', builtAt: null, release: false },
      releases,
    );
    expect(devRollbacks.map((r) => r.version)).toEqual(['v0.4.3', 'v0.4.2', 'v0.4.1']);
  });
});

describe('SelfUpdateService', () => {
  test('rejects when disabled, docker mode, or unlisted/malformed tag', () => {
    const disabled = new SelfUpdateService({
      root: process.cwd(),
      enabled: false,
      deployMode: 'source',
    });
    expect(() =>
      disabled.start({ action: 'update', targetVersion: 'v0.4.4', allowedTags: ['v0.4.4'] }),
    ).toThrow(/SELF_UPDATE_ENABLED/);

    const docker = new SelfUpdateService({
      root: process.cwd(),
      enabled: true,
      deployMode: 'docker',
    });
    expect(() =>
      docker.start({ action: 'update', targetVersion: 'v0.4.4', allowedTags: ['v0.4.4'] }),
    ).toThrow(/Docker/);

    const source = new SelfUpdateService({
      root: process.cwd(),
      enabled: true,
      deployMode: 'source',
    });
    expect(() =>
      source.start({ action: 'update', targetVersion: 'v0.4.4;rm -rf /', allowedTags: ['v0.4.4'] }),
    ).toThrow(/GitHub Release/);
    expect(() =>
      source.start({ action: 'update', targetVersion: 'v9.9.9', allowedTags: ['v0.4.4'] }),
    ).toThrow(/GitHub Release/);
  });

  test('wraps pnpm.cmd with cmd.exe on Windows and strips passwords from DATABASE_URL', () => {
    expect(pnpmInvocation(['install', '--frozen-lockfile'], 'win32')).toEqual({
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', 'pnpm.cmd', 'install', '--frozen-lockfile'],
    });
    expect(pnpmInvocation(['build'], 'linux')).toEqual({
      command: 'pnpm',
      args: ['build'],
    });
    const fixtureUrl = new URL('postgresql://platform@127.0.0.1:5432/platform');
    fixtureUrl.password = 'fixture-test-val!';
    const sanitized = sanitizeDatabaseUrl(fixtureUrl.toString());
    expect(sanitized.url).toBe('postgresql://platform@127.0.0.1:5432/platform');
    expect(sanitized.pgPassword).toBe('fixture-test-val!');
  });

  test('executes native backup -> fetch -> checkout -> install -> build -> migrate sequentially and enforces mutex', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'mcp-selfupdate-'));
    try {
      mkdirSync(join(tempRoot, '.git'));
      writeFileSync(join(tempRoot, '.env'), 'PORT=4300\n');
      const dataDir = join(tempRoot, '.data');
      const calls: { command: string; args: string[]; pgPassword?: string; releaseTag?: string }[] =
        [];
      let releaseFirstStep!: () => void;
      const firstStepGate = new Promise<void>((resolve) => {
        releaseFirstStep = resolve;
      });

      const runner: CommandRunner = async (command, args, options) => {
        calls.push({
          command,
          args,
          pgPassword: options.env?.PGPASSWORD,
          releaseTag: options.env?.PLATFORM_RELEASE_TAG,
        });
        if (command === 'pg_dump') {
          await firstStepGate;
        }
        return { stdout: 'ok', stderr: '' };
      };

      const dbFixture = new URL('postgresql://platform@127.0.0.1:5432/platform');
      dbFixture.password = 'unit-test-pw';

      const svc = new SelfUpdateService({
        root: tempRoot,
        dataDir,
        databaseUrl: dbFixture.toString(),
        platform: 'win32',
        enabled: true,
        deployMode: 'source',
        run: runner,
        schemaStatus: async () => ({
          current: '0028_tool_definition_pinning',
          latestKnown: '0028_tool_definition_pinning',
          appliedCount: 29,
          totalCount: 29,
          pendingCount: 0,
          schemaAhead: false,
          checksumMismatches: [],
        }),
      });

      const started = svc.start({
        action: 'update',
        targetVersion: 'v0.4.4',
        allowedTags: ['v0.4.4'],
      });
      expect(started.phase).toBe('backup');

      expect(() =>
        svc.start({
          action: 'update',
          targetVersion: 'v0.4.4',
          allowedTags: ['v0.4.4'],
        }),
      ).toThrow(/正在执行/);

      releaseFirstStep();
      await waitFor(() => svc.job()?.phase === 'need_restart');

      const done = svc.job();
      expect(done?.needRestart).toBe(true);
      expect(done?.backupPath).toBeTruthy();
      expect(existsSync(join(done!.backupPath!, 'platform.env'))).toBe(true);
      expect(done?.error).toBeNull();
      expect(done?.schemaSummary).toEqual({
        before: '0028_tool_definition_pinning',
        after: '0028_tool_definition_pinning',
        appliedCount: 0,
        schemaAhead: false,
      });
      expect(done?.restoreHint).toBeNull();
      expect(calls).toHaveLength(6);
      expect(calls[0]?.command).toBe('pg_dump');
      expect(calls[0]?.args.join(' ')).not.toContain('unit-test-pw');
      expect(calls[0]?.pgPassword).toBe('unit-test-pw');
      expect(`${calls[1]?.command} ${calls[1]?.args.join(' ')}`).toBe(
        'git fetch --tags --force origin',
      );
      expect(`${calls[2]?.command} ${calls[2]?.args.join(' ')}`).toBe(
        'git checkout --detach v0.4.4',
      );
      expect(calls[3]).toMatchObject({
        command: 'cmd.exe',
        args: ['/d', '/s', '/c', 'pnpm.cmd', 'install', '--frozen-lockfile'],
      });
      expect(calls[4]).toMatchObject({
        command: 'cmd.exe',
        args: ['/d', '/s', '/c', 'pnpm.cmd', 'build'],
        releaseTag: 'v0.4.4',
      });
      expect(calls[5]).toMatchObject({
        command: 'cmd.exe',
        args: ['/d', '/s', '/c', 'pnpm.cmd', 'db:migrate'],
      });
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('records failed phase cleanly when a command fails and delays restart callback', async () => {
    const svc = new SelfUpdateService({
      root: process.cwd(),
      enabled: true,
      deployMode: 'source',
      backup: async () => '/tmp/mock-backup',
      run: async (_cmd, args) => {
        if (args[0] === 'checkout') throw new Error('tag not found');
        return { stdout: '', stderr: '' };
      },
    });
    svc.start({ action: 'rollback', targetVersion: 'v0.4.2', allowedTags: ['v0.4.2'] });
    await waitFor(() => svc.job()?.phase === 'failed');
    expect(svc.job()?.error).toContain('checkout');
    expect(svc.job()?.needRestart).toBe(false);

    const onRestart = vi.fn();
    svc.setRestartHandler(onRestart);
    const res = svc.requestRestart();
    expect(res.restarting).toBe(true);
    expect(onRestart).not.toHaveBeenCalled();
    await waitFor(() => onRestart.mock.calls.length === 1, 1500);
    expect(onRestart).toHaveBeenCalledTimes(1);
  });

  test('captures applied migration count on update and emits restoreHint on rollback / schemaAhead', async () => {
    expect(parseAppliedMigrationCount('数据库迁移完成：应用了 2 个，当前版本 0030_next。')).toBe(2);
    expect(parseAppliedMigrationCount('数据库已是最新（0028_tool_definition_pinning），没有需要应用的迁移。')).toBe(0);
    expect(parseAppliedMigrationCount('unrelated stdout')).toBeNull();
    expect(buildRestoreHint('/var/lib/mcp/backups/pre-1')).toContain(
      'pg_restore --clean --if-exists --dbname "$DATABASE_URL"',
    );
    expect(buildRestoreHint(null)).toBeNull();

    let callIdx = 0;
    const svc = new SelfUpdateService({
      root: process.cwd(),
      enabled: true,
      deployMode: 'source',
      backup: async () => '/tmp/pre-update-rollback',
      schemaStatus: async () => {
        callIdx += 1;
        return callIdx === 1
          ? {
              current: '0028_tool_definition_pinning',
              latestKnown: '0028_tool_definition_pinning',
              appliedCount: 29,
              totalCount: 29,
              pendingCount: 0,
              schemaAhead: false,
              checksumMismatches: [],
            }
          : {
              current: '@1797378812813',
              latestKnown: '0026_team_shares',
              appliedCount: 29,
              totalCount: 27,
              pendingCount: 0,
              schemaAhead: true,
              checksumMismatches: [],
            };
      },
      run: async (_cmd, args) => {
        if (args.includes('db:migrate')) {
          return { stdout: '数据库已是最新（@1797378812813），没有需要应用的迁移。', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });
    svc.start({ action: 'rollback', targetVersion: 'v0.4.2', allowedTags: ['v0.4.2'] });
    await waitFor(() => svc.job()?.phase === 'need_restart');
    const done = svc.job();
    expect(done?.schemaSummary).toEqual({
      before: '0028_tool_definition_pinning',
      after: '@1797378812813',
      appliedCount: 0,
      schemaAhead: true,
    });
    expect(done?.restoreHint).toContain('pg_restore --clean --if-exists');
    expect(done?.restoreHint).toContain('database.dump');
  });

  test('PlatformUpdateService.status exposes schema status from schemaStatus callback', async () => {
    const schema = {
      current: '0028_tool_definition_pinning',
      latestKnown: '0028_tool_definition_pinning',
      appliedCount: 29,
      totalCount: 29,
      pendingCount: 0,
      schemaAhead: false,
      checksumMismatches: [],
    };
    const db = {
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
    };
    const service = new PlatformUpdateService({
      db: db as never,
      network: { snapshot: async () => ({ revision: 1 }) } as never,
      build: { version: 'v0.4.3', commit: 'abc1234', builtAt: null, release: true },
      now: () => new Date(),
      schemaStatus: async () => schema,
    });
    const status = await service.status();
    expect(status.schema).toEqual(schema);
  });
});

describe('platformUpdateRoutes access & CLI Bearer guards', () => {
  function createRouteApp(opts: { role: 'admin' | 'member'; cliGrantId?: string }) {
    const check = vi.fn(async () => ({ result: { state: 'up_to_date' } }));
    const applyUpdate = vi.fn(async () => ({ id: 'j1', phase: 'backup', targetVersion: 'v0.4.4' }));
    const rollbackUpdate = vi.fn(async (_actor: string, raw: unknown) => {
      const payload = raw as { version?: string; acknowledgeBackup?: boolean };
      if (payload.acknowledgeBackup !== true) {
        throw new AppError('BAD_REQUEST', '需确认已备份', 400);
      }
      return { id: 'j2', phase: 'backup', targetVersion: payload.version };
    });
    const restart = vi.fn(async () => ({ restarting: true, operationId: 'r1', managedHint: 'ok' }));
    const jobStatus = vi.fn(async () => ({
      deployMode: 'source',
      selfUpdateEnabled: true,
      job: null,
    }));

    const app = new Hono<ApiEnv>();
    app.onError((err, c) => {
      if (err instanceof AppError) {
        return c.json({ code: err.code, message: err.message }, err.status as 400);
      }
      return c.json({ code: 'INTERNAL_ERROR', message: err.message }, 500);
    });
    app.use('*', async (c, next) => {
      c.set('ownerId', 'u1');
      c.set('role', opts.role);
      if (opts.cliGrantId) c.set('cliGrantId', opts.cliGrantId);
      await next();
    });
    const status = vi.fn(async () => ({ adminOnly: true }));
    const publicStatus = vi.fn(async () => ({ adminOnly: false }));
    app.route(
      '/',
      platformUpdateRoutes({
        status,
        publicStatus,
        adminStatus: vi.fn(async () => ({})),
        check,
        schedule: vi.fn(async () => ({})),
        jobStatus,
        applyUpdate,
        rollbackUpdate,
        restart,
      } as unknown as PlatformUpdateService),
    );
    return { app, check, applyUpdate, rollbackUpdate, restart, status, publicStatus };
  }

  test('serves redacted publicStatus on /version to non-admin members and CLI tokens', async () => {
    const memberApp = createRouteApp({ role: 'member' });
    const rMember = await memberApp.app.request('/version');
    expect(rMember.status).toBe(200);
    expect(await rMember.json()).toEqual({ adminOnly: false });
    expect(memberApp.publicStatus).toHaveBeenCalledTimes(1);
    expect(memberApp.status).not.toHaveBeenCalled();

    const cliAdminApp = createRouteApp({ role: 'admin', cliGrantId: 'grant-99' });
    const rCli = await cliAdminApp.app.request('/version');
    expect(rCli.status).toBe(200);
    expect(await rCli.json()).toEqual({ adminOnly: false });
    expect(cliAdminApp.publicStatus).toHaveBeenCalledTimes(1);
    expect(cliAdminApp.status).not.toHaveBeenCalled();

    const browserAdminApp = createRouteApp({ role: 'admin' });
    const rAdmin = await browserAdminApp.app.request('/version');
    expect(rAdmin.status).toBe(200);
    expect(await rAdmin.json()).toEqual({ adminOnly: true });
    expect(browserAdminApp.status).toHaveBeenCalledTimes(1);
    expect(browserAdminApp.publicStatus).not.toHaveBeenCalled();
  });

  test('blocks CLI Bearer tokens on apply, rollback, and restart', async () => {
    const { app, applyUpdate, rollbackUpdate, restart } = createRouteApp({
      role: 'admin',
      cliGrantId: 'grant-123',
    });

    const r1 = await app.request('/admin/platform-update/apply', {
      method: 'POST',
    });
    expect(r1.status).toBe(403);
    expect((await r1.json()).code).toBe('CLI_FORBIDDEN');

    const r2 = await app.request('/admin/platform-update/rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 'v0.4.2', acknowledgeBackup: true }),
    });
    expect(r2.status).toBe(403);

    const r3 = await app.request('/admin/platform-update/restart', { method: 'POST' });
    expect(r3.status).toBe(403);

    expect(applyUpdate).not.toHaveBeenCalled();
    expect(rollbackUpdate).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
  });

  test('passes force=true and validates rollback payload for browser admin', async () => {
    const { app, check, applyUpdate, rollbackUpdate } = createRouteApp({ role: 'admin' });

    const rCheck = await app.request('/admin/platform-update?force=true', { method: 'POST' });
    expect(rCheck.status).toBe(200);
    expect(check).toHaveBeenCalledWith('u1', { force: true });

    const rApply = await app.request('/admin/platform-update/apply', {
      method: 'POST',
    });
    expect(rApply.status).toBe(202);
    expect(applyUpdate).toHaveBeenCalledWith('u1');

    const rBadRollback = await app.request('/admin/platform-update/rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 'v0.4.2', acknowledgeBackup: false }),
    });
    expect(rBadRollback.status).toBe(400);

    const rRollback = await app.request('/admin/platform-update/rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 'v0.4.2', acknowledgeBackup: true }),
    });
    expect(rRollback.status).toBe(202);
    expect(rollbackUpdate).toHaveBeenCalledWith('u1', {
      version: 'v0.4.2',
      acknowledgeBackup: true,
    });
  });
});

describe('SelfUpdateService containerized pg_dump backup', () => {
  test('uses docker exec -e PGPASSWORD without leaking credentials in argv and streams to outputFile', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'mcp-selfupdate-pgc-'));
    try {
      mkdirSync(join(tempRoot, '.git'));
      const calls: {
        command: string;
        args: string[];
        pgPassword?: string;
        outputFile?: string;
      }[] = [];
      const runner: CommandRunner = async (command, args, options) => {
        calls.push({
          command,
          args,
          pgPassword: options.env?.PGPASSWORD,
          outputFile: options.outputFile,
        });
        return { stdout: '数据库已是最新，没有需要应用的迁移。', stderr: '' };
      };
      const dbFixture = new URL('postgresql://platform@127.0.0.1:5432/mcp_db');
      dbFixture.password = 'container-secret-val';

      const svc = new SelfUpdateService({
        root: tempRoot,
        dataDir: join(tempRoot, '.data'),
        databaseUrl: dbFixture.toString(),
        pgContainer: 'mcp-platform-pg',
        enabled: true,
        deployMode: 'source',
        run: runner,
      });
      svc.start({ action: 'rollback', targetVersion: 'v0.4.2', allowedTags: ['v0.4.2'] });
      await waitFor(() => svc.job()?.phase === 'need_restart');

      expect(calls[0]?.command).toBe('docker');
      expect(calls[0]?.args).toEqual([
        'exec',
        '-e',
        'PGPASSWORD',
        'mcp-platform-pg',
        'pg_dump',
        '--format=custom',
        '--username',
        'platform',
        '--dbname',
        'mcp_db',
      ]);
      expect(calls[0]?.args.join(' ')).not.toContain('container-secret-val');
      expect(calls[0]?.pgPassword).toBe('container-secret-val');
      expect(calls[0]?.outputFile).toContain('database.dump');
      expect(svc.job()?.restoreHint).toContain(
        'docker exec -i mcp-platform-pg pg_restore --clean --if-exists --username platform --dbname mcp_db',
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('rejects invalid container names during backup and rejects missing .git upfront', async () => {
    const noGitRoot = mkdtempSync(join(tmpdir(), 'mcp-selfupdate-nogit-'));
    try {
      const noGitSvc = new SelfUpdateService({
        root: noGitRoot,
        enabled: true,
        deployMode: 'source',
        run: async () => ({ stdout: '', stderr: '' }),
      });
      expect(() =>
        noGitSvc.start({ action: 'update', targetVersion: 'v0.4.4', allowedTags: ['v0.4.4'] }),
      ).toThrow(/\.git/);
    } finally {
      rmSync(noGitRoot, { recursive: true, force: true });
    }

    const tempRoot = mkdtempSync(join(tmpdir(), 'mcp-selfupdate-badc-'));
    try {
      mkdirSync(join(tempRoot, '.git'));
      const svc = new SelfUpdateService({
        root: tempRoot,
        dataDir: join(tempRoot, '.data'),
        databaseUrl: 'postgresql://platform@127.0.0.1:5432/platform',
        pgContainer: '-bad;container',
        enabled: true,
        deployMode: 'source',
        run: async () => ({ stdout: '', stderr: '' }),
      });
      svc.start({ action: 'update', targetVersion: 'v0.4.4', allowedTags: ['v0.4.4'] });
      await waitFor(() => svc.job()?.phase === 'failed');
      expect(svc.job()?.error).toContain('SELF_UPDATE_PG_CONTAINER');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('DiskConnectorFiles deduplicates older desktop installers and merges SHA256SUMS', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mcp-connector-files-'));
    try {
      const desktopDir = join(root, 'desktop');
      const installersDir = join(root, 'installers');
      mkdirSync(desktopDir);
      mkdirSync(installersDir);
      writeFileSync(join(desktopDir, 'connector-desktop-darwin-arm64'), 'bin');
      writeFileSync(join(desktopDir, 'SHA256SUMS'), 'aaa  connector-desktop-darwin-arm64\n');
      writeFileSync(join(installersDir, 'mcplatform-connector_0.4.2_macos-universal.dmg'), 'old');
      writeFileSync(join(installersDir, 'mcplatform-connector_0.4.4_macos-universal.dmg'), 'new');
      writeFileSync(
        join(installersDir, 'SHA256SUMS'),
        'bbb  mcplatform-connector_0.4.4_macos-universal.dmg\n',
      );

      const files = new DiskConnectorFiles({
        downloads: root,
        installers: root,
        desktop: desktopDir,
        desktopInstallers: installersDir,
      });
      const listed = await files.listDesktop();
      expect(listed.checksums).toBe(true);
      expect(listed.items.map((i) => i.filename)).toEqual([
        'mcplatform-connector_0.4.4_macos-universal.dmg',
        'connector-desktop-darwin-arm64',
      ]);
      expect(listed.items[0]?.label).toContain('v0.4.4');

      const sumFile = await files.open({ kind: 'desktop', name: 'SHA256SUMS' });
      const text = await new Response(sumFile.body).text();
      expect(text).toContain('bbb  mcplatform-connector_0.4.4_macos-universal.dmg');
      expect(text).toContain('aaa  connector-desktop-darwin-arm64');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
