import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { MigrationStatus } from '@platform/db';
import { AppError } from '../../shared/errors.js';

const execFileAsync = promisify(execFile);

export type DeployMode = 'docker' | 'source';

export type SelfUpdatePhase =
  | 'idle'
  | 'backup'
  | 'fetch'
  | 'checkout'
  | 'install'
  | 'build'
  | 'migrate'
  | 'need_restart'
  | 'failed';

export type SchemaUpdateSummary = {
  before: string | null;
  after: string | null;
  appliedCount: number;
  schemaAhead: boolean;
};

export type SelfUpdateJob = {
  id: string;
  action: 'update' | 'rollback';
  targetVersion: string;
  phase: SelfUpdatePhase;
  startedAt: string;
  finishedAt: string | null;
  backupPath: string | null;
  error: string | null;
  needRestart: boolean;
  schemaSummary: SchemaUpdateSummary | null;
  restoreHint: string | null;
};

export type CommandRunner = (
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv; outputFile?: string },
) => Promise<{ stdout: string; stderr: string }>;

const STRICT_RELEASE_TAG = /^v\d+\.\d+\.\d+$/;
const STRICT_CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const STEP_TIMEOUT_MS = 5 * 60_000;
const TOTAL_TIMEOUT_MS = 15 * 60_000;

export function detectDeployMode(
  configured: 'auto' | 'docker' | 'source',
  root: string,
): DeployMode {
  if (configured === 'docker' || configured === 'source') return configured;
  if (existsSync('/.dockerenv')) return 'docker';
  if (existsSync(join(root, '.git'))) return 'source';
  return 'docker';
}

/**
 * Node.js >= 18.20 / 22+ rejects direct `execFile('pnpm.cmd', ...)` on Windows with EINVAL
 * (CVE-2024-27980). Only hardcoded constant pnpm subcommands are passed here — never user input.
 */
export function pnpmInvocation(
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === 'win32') {
    return { command: 'cmd.exe', args: ['/d', '/s', '/c', 'pnpm.cmd', ...args] };
  }
  return { command: 'pnpm', args };
}

export function sanitizeDatabaseUrl(
  rawUrl: string,
  passwordFile?: string,
): { url: string; pgPassword?: string; username: string; database: string } {
  const parsed = new URL(rawUrl);
  const queryPasswords = parsed.searchParams.getAll('password');
  let pgPassword: string | undefined;
  if (parsed.password || queryPasswords.length > 0) {
    pgPassword = queryPasswords.at(-1) ?? decodeURIComponent(parsed.password);
  } else if (passwordFile && existsSync(passwordFile)) {
    pgPassword = readFileSync(passwordFile, 'utf8').replace(/\r?\n$/, '');
  }
  const username = parsed.username ? decodeURIComponent(parsed.username) : 'postgres';
  const database = parsed.pathname.replace(/^\//, '')
    ? decodeURIComponent(parsed.pathname.replace(/^\//, ''))
    : 'postgres';
  parsed.password = '';
  parsed.searchParams.delete('password');
  return { url: parsed.toString(), pgPassword, username, database };
}

const defaultRunner: CommandRunner = async (command, args, options) => {
  const env = {
    ...process.env,
    ...options.env,
    GIT_TERMINAL_PROMPT: '0',
  };
  if (options.outputFile) {
    const fd = openSync(options.outputFile, 'wx', 0o600);
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        windowsHide: true,
        env,
        stdio: ['ignore', fd, 'pipe'],
      });
      let stderr = '';
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          closeSync(fd);
        } catch {
          // Ignore double close.
        }
        if (err) {
          try {
            unlinkSync(options.outputFile!);
          } catch {
            // Best-effort cleanup of incomplete dump file.
          }
          rejectPromise(err);
        } else {
          resolvePromise({ stdout: '', stderr });
        }
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(new Error(`${command} timed out after ${options.timeoutMs}ms`));
      }, options.timeoutMs);
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 32_768) stderr += chunk.toString('utf8');
      });
      child.once('error', (error) => finish(error));
      child.once('close', (code, signal) => {
        if (code === 0) finish();
        else {
          const detail = stderr.trim() || `exit code ${code ?? 'null'} (signal ${signal ?? 'none'})`;
          finish(new Error(`${command} failed: ${detail}`));
        }
      });
    });
  }
  const result = await execFileAsync(command, args, {
    cwd: options.cwd,
    timeout: options.timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    env,
  });
  return { stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
};

function formatBackupStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

export function parseAppliedMigrationCount(stdout: string): number | null {
  const applied = /应用了\s+(\d+)\s+个/.exec(stdout);
  if (applied) return Number(applied[1]);
  if (stdout.includes('没有需要应用的迁移')) return 0;
  return null;
}

function safeCliToken(value: string): string {
  return /^[a-zA-Z0-9_.-]+$/.test(value) ? value : JSON.stringify(value);
}

export function buildRestoreHint(
  backupPath: string | null,
  pgContainer?: string,
  db?: { username?: string; database?: string },
): string | null {
  if (!backupPath) return null;
  const dumpFile = join(backupPath, 'database.dump');
  const container = pgContainer?.trim();
  if (container && STRICT_CONTAINER_NAME.test(container)) {
    const user = safeCliToken(db?.username?.trim() || 'platform');
    const database = safeCliToken(db?.database?.trim() || 'platform');
    return `docker exec -i ${container} pg_restore --clean --if-exists --username ${user} --dbname ${database} < "${dumpFile}"`;
  }
  return `pg_restore --clean --if-exists --dbname "$DATABASE_URL" "${dumpFile}"`;
}

export class SelfUpdateService {
  readonly deployMode: DeployMode;
  readonly enabled: boolean;
  private currentJob: SelfUpdateJob | null = null;
  private running = false;
  private restartHandler?: () => void;

  constructor(
    private readonly deps: {
      root: string;
      enabled: boolean;
      deployMode: 'auto' | 'docker' | 'source';
      dataDir?: string;
      databaseUrl?: string;
      databasePasswordFile?: string;
      pgContainer?: string;
      platform?: NodeJS.Platform;
      run?: CommandRunner;
      backup?: (timeoutMs: number) => Promise<string | null>;
      schemaStatus?: () => Promise<MigrationStatus | null>;
      onRestartRequested?: () => void;
      now?: () => Date;
    },
  ) {
    this.deployMode = detectDeployMode(deps.deployMode, deps.root);
    this.enabled = deps.enabled;
    this.restartHandler = deps.onRestartRequested;
  }

  setRestartHandler(handler: () => void) {
    this.restartHandler = handler;
  }

  job(): SelfUpdateJob | null {
    return this.currentJob
      ? {
          ...this.currentJob,
          schemaSummary: this.currentJob.schemaSummary
            ? { ...this.currentJob.schemaSummary }
            : null,
        }
      : null;
  }

  start(input: {
    action: 'update' | 'rollback';
    targetVersion: string;
    allowedTags: string[];
  }): SelfUpdateJob {
    if (!this.enabled) {
      throw new AppError(
        'SELF_UPDATE_DISABLED',
        '当前实例未开启在线自更新（请在 .env 中设置 SELF_UPDATE_ENABLED=true 后重启生效）',
        403,
      );
    }
    if (this.deployMode !== 'source') {
      throw new AppError(
        'SELF_UPDATE_DOCKER_UNSUPPORTED',
        'Docker 容器模式不支持在容器内覆盖镜像，请在宿主机使用 docker compose pull && docker compose up -d 升级',
        400,
      );
    }
    if (!existsSync(join(this.deps.root, '.git'))) {
      throw new AppError(
        'SELF_UPDATE_GIT_MISSING',
        '当前源码目录缺少 .git 仓库，无法执行在线版本切换；请通过 git clone 部署或先初始化并关联 origin 远程仓库',
        400,
      );
    }
    const target = input.targetVersion.trim();
    if (!STRICT_RELEASE_TAG.test(target) || !input.allowedTags.includes(target)) {
      throw new AppError(
        'INVALID_RELEASE_TAG',
        '目标版本不在已校验的稳定 GitHub Release 列表中，已拒绝执行',
        400,
      );
    }
    if (this.running) {
      throw new AppError('UPDATE_IN_PROGRESS', '已有系统更新或回退任务正在执行，请等待完成', 409);
    }

    const now = this.deps.now ?? (() => new Date());
    const job: SelfUpdateJob = {
      id: randomUUID(),
      action: input.action,
      targetVersion: target,
      phase: 'backup',
      startedAt: now().toISOString(),
      finishedAt: null,
      backupPath: null,
      error: null,
      needRestart: false,
      schemaSummary: null,
      restoreHint: null,
    };
    this.currentJob = job;
    this.running = true;

    // Detach from HTTP request lifecycle so reverse proxy / browser timeouts never abort an active update.
    void this.executeJob(job).finally(() => {
      this.running = false;
    });

    return { ...job };
  }

  requestRestart(): { restarting: true; operationId: string; managedHint: string } {
    if (!this.enabled) {
      throw new AppError(
        'SELF_UPDATE_DISABLED',
        '当前实例未开启在线重启（请设置 SELF_UPDATE_ENABLED=true）',
        403,
      );
    }
    if (this.running) {
      throw new AppError('UPDATE_IN_PROGRESS', '系统更新任务尚未完成，请等待完成后再重启', 409);
    }
    const operationId = randomUUID();
    const timer = setTimeout(() => {
      this.restartHandler?.();
    }, 500);
    timer.unref();
    return {
      restarting: true,
      operationId,
      managedHint:
        '服务正在优雅退出；若由 systemd / Windows 服务 / Docker 守护将自动拉起，请等待倒计时重连。',
    };
  }

  private async performNativeSourceBackup(
    run: CommandRunner,
    now: Date,
    timeoutMs: number,
  ): Promise<string> {
    const databaseUrl = this.deps.databaseUrl ?? process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error('缺少 DATABASE_URL，无法执行升级前数据库备份');
    }
    const { url, pgPassword, username, database } = sanitizeDatabaseUrl(
      databaseUrl,
      this.deps.databasePasswordFile ?? process.env.DATABASE_PASSWORD_FILE,
    );
    const dataRoot = resolve(this.deps.root, this.deps.dataDir ?? '.data');
    const backupDir = join(
      dataRoot,
      'backups',
      `pre-update-${formatBackupStamp(now)}-${randomUUID().slice(0, 8)}`,
    );
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });

    const envFile = join(this.deps.root, '.env');
    if (existsSync(envFile)) {
      const envBackup = join(backupDir, 'platform.env');
      copyFileSync(envFile, envBackup);
      try {
        chmodSync(envBackup, 0o600);
      } catch {
        // Windows NTFS ignores POSIX chmod.
      }
    }

    const secretsPath = join(dataRoot, 'secrets');
    if (existsSync(secretsPath)) {
      const secretsDest = join(backupDir, 'secrets');
      if (statSync(secretsPath).isDirectory()) {
        cpSync(secretsPath, secretsDest, { recursive: true });
      } else {
        copyFileSync(secretsPath, secretsDest);
        try {
          chmodSync(secretsDest, 0o600);
        } catch {
          // Ignore POSIX chmod on Windows.
        }
      }
    }

    const dumpPath = join(backupDir, 'database.dump');
    const container = this.deps.pgContainer?.trim();
    if (container) {
      if (!STRICT_CONTAINER_NAME.test(container)) {
        throw new Error('SELF_UPDATE_PG_CONTAINER 包含非法字符，已拒绝执行备份');
      }
      // Pass `-e PGPASSWORD` without `=value` so Docker forwards it from the child env, never argv.
      const dockerArgs = ['exec'];
      if (pgPassword) dockerArgs.push('-e', 'PGPASSWORD');
      dockerArgs.push(
        container,
        'pg_dump',
        '--format=custom',
        '--username',
        username,
        '--dbname',
        database,
      );
      await run('docker', dockerArgs, {
        cwd: this.deps.root,
        timeoutMs,
        env: pgPassword ? { PGPASSWORD: pgPassword } : undefined,
        outputFile: dumpPath,
      });
    } else {
      await run('pg_dump', ['--format=custom', '--file', dumpPath, '--dbname', url], {
        cwd: this.deps.root,
        timeoutMs,
        env: pgPassword ? { PGPASSWORD: pgPassword } : undefined,
      });
    }
    return backupDir;
  }

  private async executeJob(job: SelfUpdateJob) {
    const run = this.deps.run ?? defaultRunner;
    const now = this.deps.now ?? (() => new Date());
    const platform = this.deps.platform ?? process.platform;
    const deadline = Date.now() + TOTAL_TIMEOUT_MS;
    const stepTimeout = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 1_000) throw new Error('系统更新超过 15 分钟总时长上限');
      return Math.min(STEP_TIMEOUT_MS, remaining);
    };

    try {
      // 1. Pre-upgrade native source backup (PostgreSQL dump + .env + DATA_DIR/secrets)
      job.phase = 'backup';
      const beforeSchema = await this.deps.schemaStatus?.().catch(() => null);
      job.backupPath = this.deps.backup
        ? await this.deps.backup(stepTimeout())
        : await this.performNativeSourceBackup(run, now(), stepTimeout());

      // 2. Fetch signed/verified release tags from origin
      job.phase = 'fetch';
      await run('git', ['fetch', '--tags', '--force', 'origin'], {
        cwd: this.deps.root,
        timeoutMs: stepTimeout(),
      });

      // 3. Checkout target release tag (detached HEAD)
      job.phase = 'checkout';
      await run('git', ['checkout', '--detach', job.targetVersion], {
        cwd: this.deps.root,
        timeoutMs: stepTimeout(),
      });

      // 4. Frozen-lockfile install
      job.phase = 'install';
      const installCmd = pnpmInvocation(['install', '--frozen-lockfile'], platform);
      await run(installCmd.command, installCmd.args, {
        cwd: this.deps.root,
        timeoutMs: stepTimeout(),
      });

      // 5. Production build (stamp exact release tag so .build-info.json records the target version)
      job.phase = 'build';
      const buildCmd = pnpmInvocation(['build'], platform);
      await run(buildCmd.command, buildCmd.args, {
        cwd: this.deps.root,
        timeoutMs: stepTimeout(),
        env: { PLATFORM_RELEASE_TAG: job.targetVersion },
      });

      // 6. Database migrations (idempotent)
      job.phase = 'migrate';
      const migrateCmd = pnpmInvocation(['db:migrate'], platform);
      const migrateOutput = await run(migrateCmd.command, migrateCmd.args, {
        cwd: this.deps.root,
        timeoutMs: stepTimeout(),
      });
      const afterSchema = await this.deps.schemaStatus?.().catch(() => null);
      const parsedApplied = parseAppliedMigrationCount(migrateOutput.stdout);
      if (beforeSchema || afterSchema || parsedApplied !== null) {
        const computedApplied =
          parsedApplied ??
          (beforeSchema && afterSchema
            ? Math.max(0, afterSchema.appliedCount - beforeSchema.appliedCount)
            : 0);
        job.schemaSummary = {
          before: beforeSchema?.current ?? null,
          after: afterSchema?.current ?? beforeSchema?.current ?? null,
          appliedCount: computedApplied,
          schemaAhead: Boolean(afterSchema?.schemaAhead),
        };
      }
      if (job.action === 'rollback' || afterSchema?.schemaAhead) {
        let dbInfo: { username?: string; database?: string } | undefined;
        const rawDbUrl = this.deps.databaseUrl ?? process.env.DATABASE_URL;
        if (rawDbUrl) {
          try {
            const parsed = sanitizeDatabaseUrl(rawDbUrl);
            dbInfo = { username: parsed.username, database: parsed.database };
          } catch {
            // Fall back to default token when DATABASE_URL is absent or malformed.
          }
        }
        job.restoreHint = buildRestoreHint(job.backupPath, this.deps.pgContainer, dbInfo);
      }

      job.phase = 'need_restart';
      job.needRestart = true;
      job.finishedAt = now().toISOString();
    } catch (error) {
      const failedPhase = job.phase;
      job.phase = 'failed';
      job.needRestart = false;
      job.finishedAt = now().toISOString();
      const rawMsg = error instanceof Error ? error.message : String(error);
      job.error = `在 ${failedPhase} 阶段失败：${rawMsg.slice(0, 260)}`;
    }
  }
}
