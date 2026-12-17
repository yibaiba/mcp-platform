import { and, eq, desc, inArray } from 'drizzle-orm';
import { skillVersions, installations, profiles, type Database } from '@platform/db';
import { validatePackage } from './packageService.js';
import type { DeviceBroker } from '../devices/deviceBroker.js';
import type { DeviceService } from '../devices/deviceService.js';
import type { ProfileService } from '../agent-profiles/profileService.js';
import { AppError, errorMessage, requireValue } from '../../shared/errors.js';
export class SkillService {
  constructor(
    private readonly deps: {
      db: Database;
      broker: DeviceBroker;
      devices: DeviceService;
      profiles: ProfileService;
      changed?: (profileId: string) => Promise<void>;
    },
  ) {}
  async list(ownerId: string) {
    const [rows, ownerProfiles] = await Promise.all([
      this.deps.db
        .select({
          id: skillVersions.id,
          name: skillVersions.name,
          digest: skillVersions.digest,
          source: skillVersions.source,
          revision: skillVersions.revision,
          dependencies: skillVersions.dependencies,
          createdAt: skillVersions.createdAt,
        })
        .from(skillVersions)
        .where(eq(skillVersions.ownerId, ownerId))
        .orderBy(desc(skillVersions.createdAt)),
      this.deps.db
        .select({
          id: profiles.id,
          name: profiles.name,
          skillVersionIds: profiles.skillVersionIds,
        })
        .from(profiles)
        .where(eq(profiles.ownerId, ownerId)),
    ]);

    const usedByMap = new Map<string, { id: string; name: string }[]>();
    for (const p of ownerProfiles) {
      for (const vid of p.skillVersionIds) {
        const list = usedByMap.get(vid) ?? [];
        list.push({ id: p.id, name: p.name });
        usedByMap.set(vid, list);
      }
    }

    return rows.map((row) => ({
      ...row,
      usedByProfiles: usedByMap.get(row.id) ?? [],
    }));
  }
  async activateVersion(ownerId: string, targetVersionId: string) {
    const target = await this.version(ownerId, targetVersionId);
    const siblings = await this.deps.db
      .select({ id: skillVersions.id })
      .from(skillVersions)
      .where(and(eq(skillVersions.ownerId, ownerId), eq(skillVersions.name, target.name)));
    const siblingSet = new Set(siblings.map((s) => s.id));

    const migratedProfiles: { id: string; name: string }[] = [];
    const skippedProfiles: { id: string; name: string; reason: string }[] = [];

    await this.deps.db.transaction(async (tx) => {
      const ownerProfiles = await tx
        .select({
          id: profiles.id,
          name: profiles.name,
          revision: profiles.revision,
          toolIds: profiles.toolIds,
          skillVersionIds: profiles.skillVersionIds,
        })
        .from(profiles)
        .where(eq(profiles.ownerId, ownerId));

      for (const profile of ownerProfiles) {
        const hasSibling = profile.skillVersionIds.some((id) => siblingSet.has(id));
        if (!hasSibling) continue;
        const alreadyOnlyTarget =
          profile.skillVersionIds.includes(target.id) &&
          profile.skillVersionIds.every((id) => !siblingSet.has(id) || id === target.id);
        if (alreadyOnlyTarget) continue;

        if (target.dependencies.some((dep) => !profile.toolIds.includes(dep))) {
          skippedProfiles.push({
            id: profile.id,
            name: profile.name,
            reason: '未授权新版本所需的 MCP 工具依赖',
          });
          continue;
        }

        const nextIds = [
          ...new Set(
            profile.skillVersionIds
              .filter((id) => !siblingSet.has(id))
              .concat(target.id),
          ),
        ];

        await tx
          .update(profiles)
          .set({
            skillVersionIds: nextIds,
            revision: profile.revision + 1,
          })
          .where(and(eq(profiles.id, profile.id), eq(profiles.ownerId, ownerId)));

        migratedProfiles.push({ id: profile.id, name: profile.name });
      }
    });

    if (this.deps.changed) {
      for (const p of migratedProfiles) await this.deps.changed(p.id);
    }

    return {
      versionId: target.id,
      name: target.name,
      migratedProfiles,
      skippedProfiles,
    };
  }
  async version(ownerId: string, id: string) {
    const [row] = await this.deps.db
      .select()
      .from(skillVersions)
      .where(and(eq(skillVersions.id, id), eq(skillVersions.ownerId, ownerId)));
    return requireValue(row);
  }
  async versions(ownerId: string, ids: readonly string[]) {
    if (!ids.length) return [];
    return this.deps.db
      .select()
      .from(skillVersions)
      .where(and(eq(skillVersions.ownerId, ownerId), inArray(skillVersions.id, [...ids])))
      .orderBy(desc(skillVersions.createdAt));
  }
  async import(ownerId: string, input: { package: unknown; source: string; revision?: string }) {
    const value = validatePackage(input.package);
    const catalog = await this.deps.profiles.catalog(ownerId);
    if (value.dependencies.some((id) => !catalog.some((tool) => tool.id === id)))
      throw new AppError('SKILL_DEPENDENCY', 'Skill 关联了不存在的 MCP 工具');
    const [existing] = await this.deps.db
      .select()
      .from(skillVersions)
      .where(
        and(
          eq(skillVersions.ownerId, ownerId),
          eq(skillVersions.name, value.name),
          eq(skillVersions.digest, value.digest),
        ),
      );
    if (existing) {
      if (
        JSON.stringify(existing.dependencies.slice().sort()) !==
        JSON.stringify(value.dependencies.slice().sort())
      )
        throw new AppError('IMMUTABLE_VERSION', '相同内容的版本已存在，不能修改其依赖');
      return existing;
    }
    const [row] = await this.deps.db
      .insert(skillVersions)
      .values({
        ownerId,
        name: value.name,
        files: value.files,
        digest: value.digest,
        dependencies: value.dependencies,
        source: input.source,
        revision: input.revision,
      })
      .returning();
    return row;
  }
  async install(
    ownerId: string,
    input: {
      versionId: string;
      profileId: string;
      deviceId: string;
      target: string;
      signal?: AbortSignal;
    },
  ) {
    const version = await this.version(ownerId, input.versionId);
    await this.deps.devices.owned(ownerId, input.deviceId);
    const profile = await this.deps.profiles.owned(ownerId, input.profileId);
    if (version.dependencies.some((id) => !profile.toolIds.includes(id)))
      throw new AppError('SKILL_DEPENDENCY', 'Agent 配置未授权 Skill 所需工具');
    const [record] = await this.deps.db
      .insert(installations)
      .values({
        ownerId,
        deviceId: input.deviceId,
        profileId: input.profileId,
        versionId: input.versionId,
        target: input.target,
        status: 'installing',
      })
      .returning();
    const id = requireValue(record).id;
    try {
      const result = await this.deps.broker.request(input.deviceId, {
        method: 'skill.install',
        params: {
          name: version.name,
          files: version.files,
          digest: version.digest,
          target: input.target,
        },
        signal: input.signal,
      });
      await this.deps.db
        .update(installations)
        .set({ status: 'installed' })
        .where(eq(installations.id, id));
      return { id, result, reloadRequired: true, loadedVerified: false };
    } catch (error) {
      await this.deps.db
        .update(installations)
        .set({ status: 'failed', error: errorMessage(error) })
        .where(eq(installations.id, id));
      throw error;
    }
  }
  async remove(ownerId: string, id: string) {
    await this.version(ownerId, id);
    const affectedProfileIds: string[] = [];
    await this.deps.db.transaction(async (tx) => {
      const ownerProfiles = await tx
        .select({ id: profiles.id, revision: profiles.revision, skillVersionIds: profiles.skillVersionIds })
        .from(profiles)
        .where(eq(profiles.ownerId, ownerId));
      for (const profile of ownerProfiles) {
        if (!profile.skillVersionIds.includes(id)) continue;
        affectedProfileIds.push(profile.id);
        await tx
          .update(profiles)
          .set({
            skillVersionIds: profile.skillVersionIds.filter((item) => item !== id),
            revision: profile.revision + 1,
          })
          .where(and(eq(profiles.id, profile.id), eq(profiles.ownerId, ownerId)));
      }
      await tx
        .delete(installations)
        .where(and(eq(installations.ownerId, ownerId), eq(installations.versionId, id)));
      await tx
        .delete(skillVersions)
        .where(and(eq(skillVersions.id, id), eq(skillVersions.ownerId, ownerId)));
    });
    if (this.deps.changed) {
      for (const profileId of affectedProfileIds) await this.deps.changed(profileId);
    }
    return { deleted: true };
  }
}
