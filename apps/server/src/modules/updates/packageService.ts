import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { updateChecks, connections, type Database } from '@platform/db';
import { connectionInput, maskArguments, type ConnectionInput } from '@platform/contracts';
import {
  identifyPackage,
  publicSource,
  rewritePackageVersion,
  type PackageSpec,
} from '@platform/network';
import type { NetworkService } from '../network/service.js';
import type { DeviceService } from '../devices/deviceService.js';
import type { DeviceBroker } from '../devices/deviceBroker.js';
import type { ConnectionService } from '../mcp/connectionService.js';
import { activeUser } from '../users/userAccess.js';
import { digest, type Vault } from '../../shared/crypto.js';
import { AppError } from '../../shared/errors.js';
import { latestStable, newerThanConfigured, queryPackage } from './packageVersions.js';
export const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;

type RollbackSnapshot = {
  args: string[];
  registry?: ConnectionInput['registry'];
  version: string;
  upgradedTo: string;
  upgradedAt: string;
};

export type ConnectionPackageSummary = {
  connectionId: string;
  name: string;
  manageable: boolean;
  canUpgrade: boolean;
  state: string | null;
  packageName: string | null;
  configured: string | null;
  latest: string | null;
  updateAvailable: boolean;
  stale: boolean;
  checkedAt: string | null;
  rollbackVersion: string | null;
};
const deviceResult = z.object({
  package: z.object({
    ecosystem: z.enum(['npm', 'pypi']),
    name: z.string(),
    configured: z.string(),
    source: z.string(),
  }),
  versions: z.array(z.string()),
  networkRevision: z.number().int(),
  resourceDigest: z.string().optional(),
});
export class PackageUpdateService {
  private readonly pending = new Map<string, Promise<unknown>>();
  constructor(
    private readonly deps: {
      db: Database;
      vault: Vault;
      network: NetworkService;
      devices: DeviceService;
      broker: DeviceBroker;
      connections?: ConnectionService;
      accessChanged?: () => Promise<void>;
      now: () => Date;
    },
  ) {}
  private async context(ownerId: string, id: string) {
    await activeUser(this.deps.db, ownerId);
    const [row] = await this.deps.db
      .select()
      .from(connections)
      .where(and(eq(connections.id, id), eq(connections.ownerId, ownerId)));
    if (!row) throw new AppError('NOT_FOUND', '只有连接所有者可以检查包更新', 404);
    const config = connectionInput.parse(this.deps.vault.open(row.config, `${ownerId}:${id}`));
    const network =
      config.adapter === 'device'
        ? this.deps.broker.generation(config.deviceId!)
        : (await this.deps.network.snapshot()).revision;
    const source =
      config.adapter === 'device' ? undefined : await this.deps.network.package(config);
    return {
      row,
      config,
      fingerprint: digest(JSON.stringify([ownerId, id, row.revision, row.config, network, source])),
    };
  }
  private key(ownerId: string, id: string) {
    return `package:${ownerId}:${id}`;
  }
  async status(ownerId: string, id: string) {
    const context = await this.context(ownerId, id);
    const [saved] = await this.deps.db
      .select()
      .from(updateChecks)
      .where(eq(updateChecks.id, this.key(ownerId, id)));
    const stale = Boolean(saved && saved.fingerprint !== context.fingerprint);
    const externalLocal = Boolean(context.config.deviceResourceId);
    const identifiable = Boolean(identifyPackage(context.config));
    const canUpgrade = Boolean(this.deps.connections) && !externalLocal && identifiable;
    const upgradeBlockReason = externalLocal
      ? '此连接同步自设备本机配置文件，请在客户端本机管理页升级'
      : !identifiable
        ? '当前命令不是唯一的静态 npx / uvx 包声明，请手动编辑连接参数'
        : undefined;
    const rawRollback = saved?.result?.rollbackSnapshot as RollbackSnapshot | undefined;
    return {
      scheduled: saved?.scheduled ?? false,
      nextCheckAt: saved?.nextCheckAt,
      result: saved?.result ?? null,
      stale,
      canUpgrade,
      upgradeBlockReason,
      rollbackAvailable: rawRollback
        ? {
            version: rawRollback.version,
            upgradedTo: rawRollback.upgradedTo,
            upgradedAt: rawRollback.upgradedAt,
          }
        : null,
      declaration:
        context.config.adapter === 'device'
          ? null
          : (await this.preview(ownerId, context.config)).package,
      runtimeVersion: null,
      runtimeVersionReason: '没有可验证的运行包版本证据；配置版本、缓存和 MCP 自报版本均不作为证明',
    };
  }
  async listStatuses(ownerId: string): Promise<Record<string, ConnectionPackageSummary>> {
    await activeUser(this.deps.db, ownerId);
    const [connRows, checkRows] = await Promise.all([
      this.deps.db.select().from(connections).where(eq(connections.ownerId, ownerId)),
      this.deps.db.select().from(updateChecks).where(eq(updateChecks.ownerId, ownerId)),
    ]);
    const checksByConn = new Map(
      checkRows.filter((r) => r.connectionId).map((r) => [r.connectionId!, r]),
    );
    const out: Record<string, ConnectionPackageSummary> = {};
    for (const row of connRows) {
      let config: ConnectionInput;
      try {
        config = connectionInput.parse(this.deps.vault.open(row.config, `${ownerId}:${row.id}`));
      } catch {
        continue;
      }
      if (config.source !== 'mcp') continue;
      const identifiable = Boolean(identifyPackage(config));
      const manageable = Boolean(config.command || config.deviceResourceId);
      const canUpgrade =
        Boolean(this.deps.connections) && !config.deviceResourceId && identifiable;
      const saved = checksByConn.get(row.id);
      const res = (saved?.result ?? null) as Record<string, unknown> | null;
      const pkg = (res?.package ?? null) as
        | { name?: string; configured?: string }
        | null;
      const rollback = res?.rollbackSnapshot as RollbackSnapshot | undefined;
      out[row.id] = {
        connectionId: row.id,
        name: row.name,
        manageable,
        canUpgrade,
        state: typeof res?.state === 'string' ? res.state : null,
        packageName: pkg?.name ?? identifyPackage(config)?.name ?? null,
        configured: pkg?.configured ?? identifyPackage(config)?.configured ?? null,
        latest: typeof res?.latest === 'string' ? res.latest : null,
        updateAvailable: res?.state === 'checked' && res?.updateAvailable === true,
        stale: false,
        checkedAt: typeof res?.checkedAt === 'string' ? res.checkedAt : null,
        rollbackVersion: rollback?.version ?? null,
      };
    }
    return out;
  }
  async checkAll(ownerId: string) {
    const before = await this.listStatuses(ownerId);
    const targets = Object.values(before).filter((item) => item.manageable);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(4, targets.length) }, async () => {
      while (cursor < targets.length) {
        const item = targets[cursor++]!;
        await this.check(ownerId, item.connectionId).catch(() => undefined);
      }
    });
    await Promise.all(workers);
    const statuses = await this.listStatuses(ownerId);
    const updatesAvailable = Object.values(statuses).filter((s) => s.updateAvailable).length;
    return {
      checkedAt: this.deps.now().toISOString(),
      total: targets.length,
      updatesAvailable,
      statuses,
    };
  }
  async upgrade(ownerId: string, id: string, rawInput?: unknown) {
    if (!this.deps.connections) {
      throw new AppError('UPGRADE_UNAVAILABLE', '当前环境未启用一键包升级服务', 503);
    }
    const input = z
      .object({
        targetVersion: z.string().trim().min(1).max(64).optional(),
        rediscover: z.boolean().default(true),
      })
      .strict()
      .parse(rawInput ?? {});

    const context = await this.context(ownerId, id);
    if (context.config.deviceResourceId) {
      throw new AppError(
        'UPGRADE_EXTERNAL_RESOURCE',
        '该连接同步自设备本机配置文件，请在客户端本机管理页修改版本',
        400,
      );
    }
    let targetVersion = input.targetVersion;
    if (!targetVersion) {
      const checked = await this.check(ownerId, id);
      const res = (checked as { result?: { state?: string; latest?: string | null; error?: string } })
        .result;
      if (res?.state !== 'checked' || !res.latest) {
        throw new AppError(
          'NO_STABLE_VERSION',
          res?.error ?? '未找到可升级的稳定版本，请先检查包源连通性',
          400,
        );
      }
      targetVersion = res.latest;
    }

    let rewritten: ReturnType<typeof rewritePackageVersion>;
    try {
      rewritten = rewritePackageVersion(context.config, targetVersion);
    } catch (error) {
      throw new AppError(
        'UPGRADE_REWRITE_FAILED',
        error instanceof Error ? error.message : '无法改写包版本参数',
        400,
      );
    }

    // Mask any sensitive arg positions before storing rollbackSnapshot in update_checks JSON!
    const safePreviousArgs = maskArguments(
      context.config.args ?? [],
      context.config.sensitiveArguments,
    );
    const rollbackSnapshot: RollbackSnapshot = {
      args: safePreviousArgs,
      registry: context.config.registry,
      version: rewritten.previousVersion,
      upgradedTo: rewritten.nextVersion,
      upgradedAt: this.deps.now().toISOString(),
    };

    const wasConnected = context.row.status === 'connected';
    await this.deps.connections.update(ownerId, id, {
      revision: context.row.revision,
      args: rewritten.args,
      ...(rewritten.registry ? { registry: rewritten.registry } : {}),
    });
    await this.deps.accessChanged?.();

    const updatedContext = await this.context(ownerId, id);
    const key = this.key(ownerId, id);
    const [existingCheck] = await this.deps.db
      .select()
      .from(updateChecks)
      .where(eq(updateChecks.id, key));
    const nextResult = {
      ...(existingCheck?.result ?? {}),
      state: 'checked',
      package: {
        ecosystem: rewritten.ecosystem,
        name: rewritten.packageName,
        configured: rewritten.nextVersion,
        source:
          ((existingCheck?.result as { package?: { source?: string } } | undefined)?.package
            ?.source) ?? '',
      },
      latest: rewritten.nextVersion,
      updateAvailable: false,
      checkedAt: this.deps.now().toISOString(),
      rollbackSnapshot,
    };
    await this.deps.db
      .insert(updateChecks)
      .values({
        id: key,
        ownerId,
        connectionId: id,
        fingerprint: updatedContext.fingerprint,
        scheduled: existingCheck?.scheduled ?? false,
        nextCheckAt: existingCheck?.nextCheckAt ?? null,
        result: nextResult,
      })
      .onConflictDoUpdate({
        target: updateChecks.id,
        set: { fingerprint: updatedContext.fingerprint, result: nextResult },
      });

    let discoveredTools: number | null = null;
    let discoverError: string | null = null;
    let pendingReviewsCount = 0;
    if (input.rediscover && wasConnected) {
      try {
        const tools = await this.deps.connections.discover(ownerId, id);
        discoveredTools = tools.length;
        const reviews = await this.deps.connections.pendingToolReviews(ownerId);
        pendingReviewsCount = reviews.filter((r) => r.connectionId === id).length;
      } catch (error) {
        discoverError = error instanceof Error ? error.message : '重新连接发现工具失败';
      }
    }

    return {
      connectionId: id,
      packageName: rewritten.packageName,
      upgradedFrom: rewritten.previousVersion,
      upgradedTo: rewritten.nextVersion,
      discoveredTools,
      pendingReviewsCount,
      discoverError,
      rollbackAvailable: {
        version: rollbackSnapshot.version,
        upgradedTo: rollbackSnapshot.upgradedTo,
        upgradedAt: rollbackSnapshot.upgradedAt,
      },
    };
  }
  async rollback(ownerId: string, id: string) {
    if (!this.deps.connections) {
      throw new AppError('UPGRADE_UNAVAILABLE', '当前环境未启用包回滚服务', 503);
    }
    const context = await this.context(ownerId, id);
    const key = this.key(ownerId, id);
    const [saved] = await this.deps.db
      .select()
      .from(updateChecks)
      .where(eq(updateChecks.id, key));
    const snapshot = saved?.result?.rollbackSnapshot as RollbackSnapshot | undefined;
    if (!snapshot) {
      throw new AppError('ROLLBACK_NOT_AVAILABLE', '没有可回滚的上次升级快照', 404);
    }

    const wasConnected = context.row.status === 'connected';
    await this.deps.connections.update(ownerId, id, {
      revision: context.row.revision,
      args: snapshot.args,
      ...(snapshot.registry ? { registry: snapshot.registry } : {}),
    });
    await this.deps.accessChanged?.();

    const updatedContext = await this.context(ownerId, id);
    const nextResult = { ...(saved?.result ?? {}) };
    delete nextResult.rollbackSnapshot;
    if (nextResult.package && typeof nextResult.package === 'object') {
      nextResult.package = {
        ...(nextResult.package as Record<string, unknown>),
        configured: snapshot.version,
      };
    }
    nextResult.updateAvailable =
      typeof nextResult.latest === 'string' && nextResult.latest !== snapshot.version;

    await this.deps.db
      .update(updateChecks)
      .set({ fingerprint: updatedContext.fingerprint, result: nextResult })
      .where(eq(updateChecks.id, key));

    let discoveredTools: number | null = null;
    let discoverError: string | null = null;
    if (wasConnected) {
      try {
        const tools = await this.deps.connections.discover(ownerId, id);
        discoveredTools = tools.length;
      } catch (error) {
        discoverError = error instanceof Error ? error.message : '回滚后重连发现工具失败';
      }
    }

    return {
      connectionId: id,
      rolledBackTo: snapshot.version,
      discoveredTools,
      discoverError,
    };
  }
  async schedule(ownerId: string, id: string, value: unknown) {
    const { scheduled } = z.object({ scheduled: z.boolean() }).strict().parse(value);
    const { fingerprint } = await this.context(ownerId, id);
    const nextCheckAt = scheduled ? new Date(this.deps.now().getTime() + UPDATE_INTERVAL_MS) : null;
    await this.deps.db
      .insert(updateChecks)
      .values({
        id: this.key(ownerId, id),
        ownerId,
        connectionId: id,
        fingerprint,
        scheduled,
        nextCheckAt,
      })
      .onConflictDoUpdate({ target: updateChecks.id, set: { scheduled, nextCheckAt } });
    return this.status(ownerId, id);
  }
  async check(ownerId: string, id: string) {
    const context = await this.context(ownerId, id);
    const key = `${this.key(ownerId, id)}:${context.fingerprint}`;
    const existing = this.pending.get(key);
    if (existing) return existing;
    const pending = this.perform({ ownerId, id, context }).finally(() => this.pending.delete(key));
    this.pending.set(key, pending);
    return pending;
  }
  async preview(ownerId: string, config: ConnectionInput) {
    if (config.adapter !== 'device') {
      const { spec } = await this.deps.network.package(config);
      return { package: spec ? { ...spec, source: publicSource(spec.source) } : null };
    }
    await this.deps.devices.owned(ownerId, config.deviceId!);
    if (!this.deps.broker.online(config.deviceId!))
      return { package: null, reason: '设备离线，无法确认本机来源' };
    if (!this.deps.broker.hasCapability(config.deviceId!, 'package-updates'))
      return { package: null, reason: '设备连接器需要升级才能预览本机来源' };
    const result = deviceResult.parse(
      await this.deps.broker.request(config.deviceId!, {
        method: 'package.preview',
        params: { config: { ...config, localIdentity: 'default' } },
      }),
    );
    return { package: result.package, revision: result.networkRevision };
  }
  private async inspect(ownerId: string, config: ConnectionInput) {
    if (config.source !== 'mcp' || (!config.command && !config.deviceResourceId))
      throw new Error('此连接没有可识别的托管 npm/Python 包');
    if (config.adapter === 'device') {
      const device = await this.deps.devices.owned(ownerId, config.deviceId!);
      if (device.revoked) throw new Error('设备授权已撤销');
      if (!this.deps.broker.online(config.deviceId!)) throw new Error('设备离线，未执行包检查');
      this.deps.broker.requireCapability(config.deviceId!, 'package-updates');
      const result = deviceResult.parse(
        await this.deps.broker.request(config.deviceId!, {
          method: 'package.check',
          params: { config: { ...config, localIdentity: 'default' } },
          executionTimeoutMs: 20_000,
        }),
      );
      return {
        spec: result.package,
        versions: result.versions,
        deviceNetworkRevision: result.networkRevision,
      };
    }
    const { spec, headers } = await this.deps.network.package(config);
    if (!spec)
      throw new Error(
        '无法识别唯一的静态包声明；请使用明确的 npx、npm exec、uvx 或 uv tool run 参数',
      );
    return { spec, versions: await queryPackage(spec, this.deps.network.userFetch, headers) };
  }
  private async perform(input: {
    ownerId: string;
    id: string;
    context: Awaited<ReturnType<PackageUpdateService['context']>>;
  }) {
    const { ownerId, id, context } = input;
    const key = this.key(ownerId, id);
    const [previous] = await this.deps.db
      .select()
      .from(updateChecks)
      .where(eq(updateChecks.id, key));
    const previousRollback = previous?.result?.rollbackSnapshot;
    let result: Record<string, unknown>;
    try {
      const { spec, versions, ...extra } = await this.inspect(ownerId, context.config);
      const latest = latestStable(spec.ecosystem, versions);
      result = {
        state: 'checked',
        package: { ...spec, source: publicSource(spec.source) },
        latest,
        updateAvailable: newerThanConfigured(spec as PackageSpec, latest),
        checkedAt: this.deps.now().toISOString(),
        runtimeVersion: null,
        ...(previousRollback ? { rollbackSnapshot: previousRollback } : {}),
        ...extra,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : '包更新检查失败';
      // Source URLs and credentials never enter persisted error messages.
      const safe = message
        .replace(/https?:\/\/\S+/g, '[来源地址]')
        .replace(/(?:Bearer|Basic)\s+\S+/gi, '[凭证]');
      result = {
        state: 'failed',
        error: safe,
        checkedAt: this.deps.now().toISOString(),
        ...(previousRollback ? { rollbackSnapshot: previousRollback } : {}),
        lastSuccess:
          previous?.result?.state === 'checked'
            ? { ...previous.result, stale: true }
            : previous?.result?.lastSuccess,
      };
    }
    const current = await this.context(ownerId, id);
    if (current.fingerprint !== context.fingerprint)
      throw new AppError('CHECK_SUPERSEDED', '连接或网络配置已变化，请重新检查', 409);
    await this.deps.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(connections)
        .where(and(eq(connections.id, id), eq(connections.ownerId, ownerId)))
        .for('share');
      if (!row || row.revision !== context.row.revision)
        throw new AppError('CHECK_SUPERSEDED', '连接配置已变化', 409);
      await tx
        .insert(updateChecks)
        .values({ id: key, ownerId, connectionId: id, fingerprint: context.fingerprint, result })
        .onConflictDoUpdate({
          target: updateChecks.id,
          set: { fingerprint: context.fingerprint, result },
        });
    });
    return this.status(ownerId, id);
  }
}
