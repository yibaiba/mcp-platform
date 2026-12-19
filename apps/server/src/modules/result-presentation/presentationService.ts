import type { CallToolResult } from '@platform/mcp';
import type { ArtifactService } from '../artifacts/artifactService.js';
import type { ProfileService } from '../agent-profiles/profileService.js';
import { currentExecution } from '../mcp/executionContext.js';
import { AppError } from '../../shared/errors.js';
import { excerpt, textBytes } from './excerpt.js';

const WINDOW_24H_MS = 24 * 3_600_000;
const MAX_TRIM_EVENTS_PER_OWNER = 2_000;
const ESTIMATED_BYTES_PER_TOKEN = 4;

type ResultTrimEvent = {
  at: number;
  profileId?: string;
  callId: string;
  originalBytes: number;
  retainedBytes: number;
  savedBytes: number;
  estimatedSavedTokens: number;
};

export type ResultTrimSummary = {
  trimmedCalls24h: number;
  originalBytes24h: number;
  retainedBytes24h: number;
  savedBytes24h: number;
  estimatedSavedTokens24h: number;
  byProfile: Record<
    string,
    {
      trimmedCalls24h: number;
      savedBytes24h: number;
      estimatedSavedTokens24h: number;
    }
  >;
};

export function estimateTokensFromBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.round(bytes / ESTIMATED_BYTES_PER_TOKEN);
}

/**
 * In-memory 24-hour bounded ring/counter for oversized tool result trimming savings.
 * Wired into OverviewTelemetryService so the dashboard reflects both tool-definition
 * compression and oversized response trimming savings.
 */
export class ResultTrimTelemetry {
  private readonly eventsByOwner = new Map<string, ResultTrimEvent[]>();

  record(input: {
    ownerId: string;
    profileId?: string;
    callId: string;
    originalBytes: number;
    retainedBytes: number;
    at?: number;
  }): ResultTrimEvent {
    const at = input.at ?? Date.now();
    const originalBytes = Math.max(0, Math.round(input.originalBytes));
    const retainedBytes = Math.max(0, Math.round(input.retainedBytes));
    const savedBytes = Math.max(0, originalBytes - retainedBytes);
    const estimatedSavedTokens = estimateTokensFromBytes(savedBytes);
    const event: ResultTrimEvent = {
      at,
      profileId: input.profileId,
      callId: input.callId,
      originalBytes,
      retainedBytes,
      savedBytes,
      estimatedSavedTokens,
    };

    const cutoff = at - WINDOW_24H_MS;
    const existing = this.eventsByOwner.get(input.ownerId) ?? [];
    const pruned = existing.filter((item) => item.at >= cutoff);
    pruned.push(event);
    if (pruned.length > MAX_TRIM_EVENTS_PER_OWNER) {
      pruned.splice(0, pruned.length - MAX_TRIM_EVENTS_PER_OWNER);
    }
    this.eventsByOwner.set(input.ownerId, pruned);
    return event;
  }

  summary24h(ownerId: string, now = Date.now()): ResultTrimSummary {
    const cutoff = now - WINDOW_24H_MS;
    const existing = this.eventsByOwner.get(ownerId);
    if (!existing || existing.length === 0) {
      return {
        trimmedCalls24h: 0,
        originalBytes24h: 0,
        retainedBytes24h: 0,
        savedBytes24h: 0,
        estimatedSavedTokens24h: 0,
        byProfile: {},
      };
    }

    const recent = existing.filter((item) => item.at >= cutoff);
    if (recent.length !== existing.length) {
      if (recent.length === 0) this.eventsByOwner.delete(ownerId);
      else this.eventsByOwner.set(ownerId, recent);
    }

    let originalBytes24h = 0;
    let retainedBytes24h = 0;
    let savedBytes24h = 0;
    let estimatedSavedTokens24h = 0;
    const byProfile: ResultTrimSummary['byProfile'] = {};

    for (const item of recent) {
      originalBytes24h += item.originalBytes;
      retainedBytes24h += item.retainedBytes;
      savedBytes24h += item.savedBytes;
      estimatedSavedTokens24h += item.estimatedSavedTokens;
      if (item.profileId) {
        const entry = byProfile[item.profileId] ?? {
          trimmedCalls24h: 0,
          savedBytes24h: 0,
          estimatedSavedTokens24h: 0,
        };
        entry.trimmedCalls24h += 1;
        entry.savedBytes24h += item.savedBytes;
        entry.estimatedSavedTokens24h += item.estimatedSavedTokens;
        byProfile[item.profileId] = entry;
      }
    }

    return {
      trimmedCalls24h: recent.length,
      originalBytes24h,
      retainedBytes24h,
      savedBytes24h,
      estimatedSavedTokens24h,
      byProfile,
    };
  }

  reset(ownerId?: string) {
    if (ownerId) this.eventsByOwner.delete(ownerId);
    else this.eventsByOwner.clear();
  }
}

export const resultTrimTelemetry = new ResultTrimTelemetry();

export class PresentationService {
  private readonly telemetry: ResultTrimTelemetry;

  constructor(
    private readonly deps: {
      artifacts: ArtifactService;
      profiles: ProfileService;
      telemetry?: ResultTrimTelemetry;
    },
  ) {
    this.telemetry = deps.telemetry ?? resultTrimTelemetry;
  }

  async prepare(input: {
    ownerId: string;
    profileId?: string;
    connectionId: string;
    toolId: string;
    callId: string;
    definition: Record<string, unknown>;
  }) {
    const raw = async (result: CallToolResult) => result;
    if (!input.profileId || currentExecution()?.appId) return raw;
    const profile = await this.deps.profiles.owned(input.ownerId, input.profileId);
    const options = profile.resultPresentation;
    const meta = input.definition._meta as { ui?: { resourceUri?: string } } | undefined;
    if (!options.enabled || meta?.ui?.resourceUri) return raw;
    const write = await this.deps.artifacts.originalWriter(input.ownerId, input);
    return async (result: CallToolResult) => {
      const originalTextBytes = textBytes(result);
      if (result.isError || originalTextBytes <= options.thresholdBytes) return result;
      try {
        const body = Buffer.from(JSON.stringify(result), 'utf8');
        const artifact = await write({
          name: `call-${input.callId}-original.json`,
          body: new Blob([body]).stream(),
        });
        const path = `/mcp/${input.profileId}/artifacts/${artifact.id}`;
        const marker = `完整原文产物 ${artifact.id}，${artifact.size} 字节，SHA-256 ${artifact.sha256}；使用 platform_artifacts_read 按字节读取 JSON 或凭原调用身份下载 ${path}`;
        const presentation = excerpt(result, {
          retainBytes: options.retainBytes,
          marker,
          strategy: options.strategy,
        });
        this.telemetry.record({
          ownerId: input.ownerId,
          profileId: input.profileId,
          callId: input.callId,
          originalBytes: originalTextBytes,
          retainedBytes: presentation.retainedBytes,
        });
        return {
          ...presentation.result,
          _meta: {
            ...result._meta,
            'platform/resultExcerpt': {
              artifactId: artifact.id,
              size: artifact.size,
              sha256: artifact.sha256,
              callId: input.callId,
              format: 'application/json',
              downloadPath: path,
              readTool: 'platform_artifacts_read',
              textBytes: originalTextBytes,
              retainedTextBytes: presentation.retainedBytes,
              strategies: presentation.strategies,
            },
          },
        };
      } catch (cause) {
        const failure = new AppError(
          'RESULT_ORIGINAL_SAVE_FAILED',
          `上游可能已完成、原文保存失败；调用 ID ${input.callId}。请检查数据卷、数据库及当前权限；不会重放上游调用`,
          500,
        );
        failure.cause = cause;
        throw failure;
      }
    };
  }
}
