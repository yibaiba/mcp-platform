import { eq } from 'drizzle-orm';
import { z } from 'zod';
import semver from 'semver';
import { updateChecks, type Database, type MigrationStatus } from '@platform/db';
import type { NetworkService } from '../network/service.js';
import { adminUser } from '../users/userAccess.js';
import { AppError } from '../../shared/errors.js';
import type { BuildInfo } from './buildInfo.js';
import { queryReleases, ReleaseError, type ReleaseCache, type Release } from './releases.js';
import { UPDATE_INTERVAL_MS } from './packageService.js';
import type { DeployMode, SelfUpdateJob, SelfUpdateService } from './selfUpdateService.js';

export type RollbackVersion = {
  version: string;
  publishedAt: string | null;
  htmlUrl: string;
};

const MAX_ROLLBACK_VERSIONS = 3;

export function releaseState(build: BuildInfo, release: Release | null) {
  if (!release) return 'no_release';
  if (!build.release || !semver.valid(build.version)) return 'development';
  return semver.gt(release.tag_name, build.version) ? 'available' : 'up_to_date';
}

export function selectRollbackVersions(
  build: BuildInfo,
  releases: readonly Release[],
): RollbackVersion[] {
  const candidates = releases.filter((item) => {
    if (!semver.valid(item.tag_name)) return false;
    if (build.release && semver.valid(build.version)) {
      return semver.lt(item.tag_name, build.version);
    }
    return true;
  });
  // When running a dev/unreleased build, skip the very latest tag if multiple exist so the list shows older targets.
  const list =
    !build.release && candidates.length > 1 ? candidates.slice(1) : candidates;
  return list.slice(0, MAX_ROLLBACK_VERSIONS).map((item) => ({
    version: item.tag_name,
    publishedAt: item.published_at,
    htmlUrl: item.html_url,
  }));
}

export class PlatformUpdateService {
  private pending?: Promise<unknown>;
  constructor(
    private readonly deps: {
      db: Database;
      network: NetworkService;
      build: BuildInfo;
      now: () => Date;
      selfUpdate?: SelfUpdateService;
      schemaStatus?: () => Promise<MigrationStatus | null>;
    },
  ) {}

  setRestartHandler(handler: () => void) {
    this.deps.selfUpdate?.setRestartHandler(handler);
  }

  async adminStatus(actor: string) {
    await adminUser(this.deps.db, actor);
    return this.status();
  }

  /** Redacted view for non-admin users and CLI tokens (hides operational paths, DB schema diagnostics, and self-update jobs). */
  async publicStatus(): Promise<{
    build: BuildInfo;
    scheduled: boolean;
    nextCheckAt: Date | null | undefined;
    stale: boolean;
    result: Record<string, unknown> | null;
  }> {
    const full = await this.status();
    const { rollbackVersions: _rb, ...publicResult } = full.result ?? {};
    return {
      build: full.build,
      scheduled: full.scheduled,
      nextCheckAt: full.nextCheckAt,
      stale: full.stale,
      result: full.result ? publicResult : null,
    };
  }

  async status(): Promise<{
    build: BuildInfo;
    scheduled: boolean;
    nextCheckAt: Date | null | undefined;
    stale: boolean;
    result: Record<string, unknown> | null;
    deployMode: DeployMode;
    selfUpdateEnabled: boolean;
    rollbackVersions: RollbackVersion[];
    selfUpdate: SelfUpdateJob | null;
    schema: MigrationStatus | null;
  }> {
    const [row] = await this.deps.db
      .select()
      .from(updateChecks)
      .where(eq(updateChecks.id, 'platform'));
    const revision = (await this.deps.network.snapshot()).revision;
    const { cache: _cache, ...savedResult } = row?.result ?? {};
    const result = ['available', 'up_to_date', 'development', 'no_release'].includes(
      String(savedResult.state),
    )
      ? {
          ...savedResult,
          state: releaseState(this.deps.build, savedResult.release as Release | null),
        }
      : savedResult;
    const rollbackVersions = Array.isArray(savedResult.rollbackVersions)
      ? (savedResult.rollbackVersions as RollbackVersion[])
      : [];
    const schema = (await this.deps.schemaStatus?.().catch(() => null)) ?? null;
    return {
      build: this.deps.build,
      scheduled: row?.scheduled ?? false,
      nextCheckAt: row?.nextCheckAt,
      stale: Boolean(row && row.fingerprint !== String(revision)),
      result: row?.result ? result : null,
      deployMode: this.deps.selfUpdate?.deployMode ?? 'docker',
      selfUpdateEnabled: this.deps.selfUpdate?.enabled ?? false,
      rollbackVersions,
      selfUpdate: this.deps.selfUpdate?.job() ?? null,
      schema,
    };
  }

  async check(actor?: string, options?: { force?: boolean }) {
    if (actor) await adminUser(this.deps.db, actor);
    this.pending ??= this.perform(Boolean(options?.force)).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  async schedule(actor: string, value: unknown) {
    await adminUser(this.deps.db, actor);
    const { scheduled } = z.object({ scheduled: z.boolean() }).strict().parse(value);
    const fingerprint = String((await this.deps.network.snapshot()).revision);
    const nextCheckAt = scheduled ? new Date(this.deps.now().getTime() + UPDATE_INTERVAL_MS) : null;
    await this.deps.db
      .insert(updateChecks)
      .values({ id: 'platform', fingerprint, scheduled, nextCheckAt })
      .onConflictDoUpdate({ target: updateChecks.id, set: { scheduled, nextCheckAt } });
    return this.status();
  }

  async jobStatus(actor: string) {
    await adminUser(this.deps.db, actor);
    return {
      deployMode: this.deps.selfUpdate?.deployMode ?? 'docker',
      selfUpdateEnabled: this.deps.selfUpdate?.enabled ?? false,
      job: this.deps.selfUpdate?.job() ?? null,
    };
  }

  async applyUpdate(actor: string) {
    await adminUser(this.deps.db, actor);
    if (!this.deps.selfUpdate)
      throw new AppError('SELF_UPDATE_UNAVAILABLE', '当前运行模式未挂载自更新服务', 501);
    const refreshed = (await this.check(undefined, { force: true })) as Awaited<
      ReturnType<PlatformUpdateService['status']>
    >;
    const release = refreshed.result?.release as Release | null | undefined;
    if (!release) {
      throw new AppError('NO_RELEASE_AVAILABLE', '未查询到可用的稳定 GitHub Release', 404);
    }
    if (refreshed.result?.state === 'up_to_date') {
      throw new AppError('ALREADY_UP_TO_DATE', `当前已是最新稳定版本 ${release.tag_name}`, 409);
    }
    return this.deps.selfUpdate.start({
      action: 'update',
      targetVersion: release.tag_name,
      allowedTags: [release.tag_name],
    });
  }

  async rollbackUpdate(actor: string, rawInput: unknown) {
    await adminUser(this.deps.db, actor);
    if (!this.deps.selfUpdate)
      throw new AppError('SELF_UPDATE_UNAVAILABLE', '当前运行模式未挂载自更新服务', 501);
    const input = z
      .object({
        version: z.string().min(1),
        acknowledgeBackup: z.literal(true, {
          error: '回退历史版本前请先确认已完成数据库、持久目录与加密密钥备份',
        }),
      })
      .strict()
      .parse(rawInput);

    const refreshed = (await this.check(undefined, { force: true })) as Awaited<
      ReturnType<PlatformUpdateService['status']>
    >;
    const allowedTags = refreshed.rollbackVersions.map((item) => item.version);
    const normalized = input.version.trim().startsWith('v')
      ? input.version.trim()
      : `v${input.version.trim()}`;
    if (!allowedTags.includes(normalized)) {
      throw new AppError(
        'ROLLBACK_VERSION_NOT_ALLOWED',
        `目标版本 ${normalized} 不在允许回退的历史稳定版本列表中`,
        400,
      );
    }
    return this.deps.selfUpdate.start({
      action: 'rollback',
      targetVersion: normalized,
      allowedTags,
    });
  }

  async restart(actor: string) {
    await adminUser(this.deps.db, actor);
    if (!this.deps.selfUpdate)
      throw new AppError('SELF_UPDATE_UNAVAILABLE', '当前运行模式未挂载重启服务', 501);
    return this.deps.selfUpdate.requestRestart();
  }

  private async perform(force = false) {
    const fingerprint = String((await this.deps.network.snapshot()).revision);
    const [previous] = await this.deps.db
      .select()
      .from(updateChecks)
      .where(eq(updateChecks.id, 'platform'));
    let result: Record<string, unknown>;
    try {
      const previousCache =
        !force && previous?.fingerprint === fingerprint
          ? (previous.result?.cache as ReleaseCache | undefined)
          : undefined;
      const { release, stableReleases, cache } = await queryReleases(
        this.deps.network.fetch,
        previousCache ?? {},
      );
      result = {
        state: releaseState(this.deps.build, release),
        release,
        rollbackVersions: selectRollbackVersions(this.deps.build, stableReleases),
        cache,
        checkedAt: this.deps.now().toISOString(),
      };
    } catch (error) {
      result = failedResult({ error, previous, fingerprint, now: this.deps.now() });
    }
    if (String((await this.deps.network.snapshot()).revision) !== fingerprint)
      throw new AppError('CHECK_SUPERSEDED', '网络配置已变化，请重新检查平台更新', 409);
    await this.deps.db
      .insert(updateChecks)
      .values({ id: 'platform', fingerprint, result })
      .onConflictDoUpdate({ target: updateChecks.id, set: { fingerprint, result } });
    return this.status();
  }
}

function failedResult({
  error,
  previous,
  fingerprint,
  now,
}: {
  error: unknown;
  previous?: { fingerprint: string; result: Record<string, unknown> | null };
  fingerprint: string;
  now: Date;
}) {
  return {
    state: error instanceof ReleaseError ? error.state : 'failed',
    error:
      error instanceof ReleaseError
        ? error.message
        : 'Release 查询失败，请检查网络、端点、凭证和响应格式',
    checkedAt: now.toISOString(),
    release: previous?.result?.release,
    rollbackVersions: previous?.result?.rollbackVersions,
    cache: previous?.fingerprint === fingerprint ? previous.result?.cache : undefined,
    previousStale: true,
  };
}
