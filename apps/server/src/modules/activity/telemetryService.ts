import { and, eq, gte } from 'drizzle-orm';
import { calls, accessKeys, type Database } from '@platform/db';
import type { ConnectionService } from '../mcp/connectionService.js';
import type { ProfileService } from '../agent-profiles/profileService.js';
import type { DeviceService } from '../devices/deviceService.js';
import type { ShareService } from '../shares/shareService.js';
import type { GuardrailsService } from '../guardrails/guardrailsService.js';
import { discoveryTools } from '../discovery/tools.js';
import { codeModeTool } from '../discovery/codeMode.js';
import {
  resultTrimTelemetry,
  type ResultTrimTelemetry,
} from '../result-presentation/presentationService.js';

const REFERENCE_USD_PER_MILLION_TOKENS = 3.0;
const RECENT_ACTIVE_WINDOW_MS = 5 * 60_000;
const WINDOW_HOURS = 24;

export type OverviewTelemetry = {
  generatedAt: string;
  windowHours: number;
  summary: {
    agentsCount: number;
    optimizedAgentsCount: number;
    connectionsCount: number;
    connectedCount: number;
    devicesOnline: number;
    devicesTotal: number;
    toolsTotal: number;
    toolsPinnedCount: number;
    pendingDriftCount: number;
    calls24h: number;
    callsSucceeded24h: number;
    callsFailed24h: number;
    meanDurationMs24h: number | null;
    p95DurationMs24h: number | null;
    activeCallsNow: number;
  };
  guardrails?: {
    approvalEnabled: boolean;
    dlpEnabled: boolean;
    activeChannels: number;
    pendingApprovals: number;
    blockedCalls24h: number;
    dlpRedactions24h: number;
  };
  tokens: {
    encoding: 'o200k_base';
    referenceUsdPerMillion: number;
    totalFullTokensPerTurn: number;
    totalExposedTokensPerTurn: number;
    savedTokensPerTurn: number;
    savedPercent: number;
    potentialCodeModeTokensPerTurn: number;
    potentialSavedPercent: number;
    estimatedSavedTokens24h: number;
    estimatedSavedUsd24h: number;
    toolDefinitionSavedTokens24h: number;
    resultTrimming: {
      trimmedCalls24h: number;
      originalBytes24h: number;
      retainedBytes24h: number;
      savedBytes24h: number;
      estimatedSavedTokens24h: number;
      estimatedSavedUsd24h: number;
    };
    byAgent: {
      id: string;
      name: string;
      mode: 'direct' | 'search' | 'code';
      toolCount: number;
      fullTokens: number;
      exposedTokens: number;
      savedTokens: number;
      savedPercent: number;
      calls24h: number;
      resultTrimSavedBytes24h: number;
      resultTrimSavedTokens24h: number;
    }[];
  };
  topology: {
    agents: {
      id: string;
      name: string;
      mode: 'direct' | 'search' | 'code';
      toolCount: number;
      skillCount: number;
      activeKeys: number;
      calls24h: number;
      recentActive: boolean;
      connectionIds: string[];
    }[];
    upstreams: {
      id: string;
      name: string;
      kind: 'remote' | 'stdio' | 'sftp' | 'openapi' | 'ssh-stdio' | 'shared';
      status: 'connected' | 'error' | 'disconnected' | 'pending';
      deviceId: string | null;
      deviceName: string | null;
      deviceOnline: boolean | null;
      pinned: boolean;
      toolCount: number;
      calls24h: number;
      errorCalls24h: number;
      meanDurationMs: number | null;
      recentActive: boolean;
    }[];
    edges: {
      agentId: string;
      upstreamId: string;
      toolCount: number;
      calls24h: number;
      recentActive: boolean;
    }[];
  };
};

function percentile95(sorted: number[]): number | null {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Math.round(sorted[Math.max(0, idx)]!);
}

function classifyUpstreamKind(conn: {
  source?: string;
  transport: string;
}): OverviewTelemetry['topology']['upstreams'][number]['kind'] {
  if (conn.source === 'sftp') return 'sftp';
  if (conn.source === 'openapi') return 'openapi';
  if (conn.transport === 'ssh-stdio') return 'ssh-stdio';
  if (conn.transport === 'stdio') return 'stdio';
  return 'remote';
}

function normalizeStatus(status: string, deviceOffline?: boolean): 'connected' | 'error' | 'disconnected' | 'pending' {
  if (deviceOffline || status === 'error') return 'error';
  if (status === 'connected') return 'connected';
  if (status === 'pending') return 'pending';
  return 'disconnected';
}

export class OverviewTelemetryService {
  constructor(
    private readonly deps: {
      db: Database;
      connections: ConnectionService;
      profiles: ProfileService;
      devices: DeviceService;
      shares: ShareService;
      guardrails?: GuardrailsService;
      resultTrimTelemetry?: ResultTrimTelemetry;
    },
  ) {}

  async snapshot(ownerId: string): Promise<OverviewTelemetry> {
    const now = Date.now();
    const since24h = new Date(now - WINDOW_HOURS * 3_600_000);
    const sinceRecent = now - RECENT_ACTIVE_WINDOW_MS;

    const [{ encode }, rawConnections, rawProfiles, rawDevices, rawTools, rawShares, keyRows, recentCalls] =
      await Promise.all([
        import('gpt-tokenizer/encoding/o200k_base'),
        this.deps.connections.list(ownerId),
        this.deps.profiles.list(ownerId),
        this.deps.devices.list(ownerId),
        this.deps.profiles.catalog(ownerId),
        this.deps.shares.incoming(ownerId),
        this.deps.db
          .select({ profileId: accessKeys.profileId, revoked: accessKeys.revoked })
          .from(accessKeys)
          .where(eq(accessKeys.ownerId, ownerId)),
        this.deps.db
          .select({
            profileId: calls.profileId,
            connectionId: calls.connectionId,
            status: calls.status,
            startedAt: calls.startedAt,
            endedAt: calls.endedAt,
          })
          .from(calls)
          .where(and(eq(calls.ownerId, ownerId), gte(calls.startedAt, since24h))),
      ]);

    const userConnections = rawConnections.filter((conn) => conn.source !== 'library');
    const activeDevices = rawDevices.filter((d) => !d.revoked);
    const deviceById = new Map(activeDevices.map((d) => [d.id, d]));

    // Pre-compute token cost of each individual tool once (fast & exact o200k_base).
    const toolById = new Map(rawTools.map((t) => [t.id, t]));
    const toolTokensById = new Map<string, number>();
    const toolCountByConnection = new Map<string, number>();
    let pendingDriftCount = 0;

    for (const tool of rawTools) {
      toolCountByConnection.set(
        tool.connectionId,
        (toolCountByConnection.get(tool.connectionId) ?? 0) + 1,
      );
      if (tool.definitionChangedAt) pendingDriftCount += 1;
      const def = {
        name: tool.exposedName ?? tool.name,
        description: tool.definition.description,
        inputSchema: tool.definition.inputSchema,
      };
      toolTokensById.set(tool.id, encode(JSON.stringify(def)).length);
    }

    const searchMetaTokens = encode(JSON.stringify(discoveryTools)).length;
    const codeModeMetaTokens = encode(JSON.stringify([...discoveryTools, codeModeTool])).length;

    const activeKeysByProfile = new Map<string, number>();
    for (const row of keyRows) {
      if (row.revoked) continue;
      activeKeysByProfile.set(row.profileId, (activeKeysByProfile.get(row.profileId) ?? 0) + 1);
    }

    // Aggregate 24h call stats per profile, per connection, and per (profile, connection) edge.
    const callsByProfile = new Map<string, { total: number; recentActive: boolean }>();
    const callsByConnection = new Map<
      string,
      { total: number; errors: number; durations: number[]; recentActive: boolean }
    >();
    const callsByEdge = new Map<string, { total: number; recentActive: boolean }>();

    let callsSucceeded24h = 0;
    let callsFailed24h = 0;
    let activeCallsNow = 0;
    const allDurations: number[] = [];

    for (const call of recentCalls) {
      const startedMs = call.startedAt.getTime();
      const isRecent = startedMs >= sinceRecent || call.status === 'running' || call.status === 'waiting';
      if (call.status === 'running' || call.status === 'waiting') activeCallsNow += 1;
      else if (call.status === 'succeeded') callsSucceeded24h += 1;
      else callsFailed24h += 1;

      const dur = call.endedAt ? Math.max(0, call.endedAt.getTime() - startedMs) : null;
      if (dur !== null) allDurations.push(dur);

      if (call.profileId) {
        const entry = callsByProfile.get(call.profileId) ?? { total: 0, recentActive: false };
        entry.total += 1;
        if (isRecent) entry.recentActive = true;
        callsByProfile.set(call.profileId, entry);
      }

      if (call.connectionId) {
        const entry = callsByConnection.get(call.connectionId) ?? {
          total: 0,
          errors: 0,
          durations: [],
          recentActive: false,
        };
        entry.total += 1;
        if (!['succeeded', 'running', 'waiting'].includes(call.status)) entry.errors += 1;
        if (dur !== null) entry.durations.push(dur);
        if (isRecent) entry.recentActive = true;
        callsByConnection.set(call.connectionId, entry);
      }

      if (call.profileId && call.connectionId) {
        const edgeKey = `${call.profileId}:${call.connectionId}`;
        const entry = callsByEdge.get(edgeKey) ?? { total: 0, recentActive: false };
        entry.total += 1;
        if (isRecent) entry.recentActive = true;
        callsByEdge.set(edgeKey, entry);
      }
    }

    allDurations.sort((a, b) => a - b);
    const meanDurationMs24h = allDurations.length
      ? Math.round(allDurations.reduce((sum, n) => sum + n, 0) / allDurations.length)
      : null;
    const p95DurationMs24h = percentile95(allDurations);

    // Build upstream nodes (own connections + incoming shares).
    const upstreams: OverviewTelemetry['topology']['upstreams'] = [];
    const upstreamIds = new Set<string>();
    let toolsPinnedCount = 0;

    for (const conn of userConnections) {
      const stats = callsByConnection.get(conn.id);
      const meanDur = stats?.durations.length
        ? Math.round(stats.durations.reduce((s, n) => s + n, 0) / stats.durations.length)
        : null;
      const dev = conn.deviceId ? deviceById.get(conn.deviceId) : undefined;
      const tCount = toolCountByConnection.get(conn.id) ?? 0;
      const pinned = Boolean(conn.pinToolDefinitions);
      if (pinned) toolsPinnedCount += tCount;
      upstreamIds.add(conn.id);
      upstreams.push({
        id: conn.id,
        name: conn.name,
        kind: classifyUpstreamKind(conn),
        status: normalizeStatus(conn.status, conn.deviceOffline),
        deviceId: conn.deviceId ?? null,
        deviceName: dev?.name ?? null,
        deviceOnline: dev ? dev.online : null,
        pinned,
        toolCount: tCount,
        calls24h: stats?.total ?? 0,
        errorCalls24h: stats?.errors ?? 0,
        meanDurationMs: meanDur,
        recentActive: stats?.recentActive ?? false,
      });
    }

    for (const share of rawShares) {
      if (upstreamIds.has(share.connectionId)) continue;
      upstreamIds.add(share.connectionId);
      const stats = callsByConnection.get(share.connectionId);
      const meanDur = stats?.durations.length
        ? Math.round(stats.durations.reduce((s, n) => s + n, 0) / stats.durations.length)
        : null;
      upstreams.push({
        id: share.connectionId,
        name: share.name,
        kind: 'shared',
        status: normalizeStatus(share.status),
        deviceId: null,
        deviceName: null,
        deviceOnline: null,
        pinned: false,
        toolCount: toolCountByConnection.get(share.connectionId) ?? 0,
        calls24h: stats?.total ?? 0,
        errorCalls24h: stats?.errors ?? 0,
        meanDurationMs: meanDur,
        recentActive: stats?.recentActive ?? false,
      });
    }

    // Build agent nodes, edges, and exact Token savings breakdown.
    const agents: OverviewTelemetry['topology']['agents'] = [];
    const edges: OverviewTelemetry['topology']['edges'] = [];
    const byAgentTokens: OverviewTelemetry['tokens']['byAgent'] = [];

    const trimStats = (this.deps.resultTrimTelemetry ?? resultTrimTelemetry).summary24h(
      ownerId,
      now,
    );
    let totalFullTokensPerTurn = 0;
    let totalExposedTokensPerTurn = 0;
    let potentialCodeModeTokensPerTurn = 0;
    let toolDefinitionSavedTokens24h = 0;
    let optimizedAgentsCount = 0;

    for (const profile of rawProfiles) {
      const mode = profile.discoveryMode as 'direct' | 'search' | 'code';
      if (mode === 'search' || mode === 'code') optimizedAgentsCount += 1;

      const connToolCounts = new Map<string, number>();
      let fullTokens = 0;
      let pinnedTokens = 0;
      const pinnedSet = new Set(profile.pinnedTools ?? []);

      for (const toolId of profile.toolIds) {
        const tool = toolById.get(toolId);
        if (!tool) continue;
        const tok = toolTokensById.get(toolId) ?? 0;
        fullTokens += tok;
        if (pinnedSet.has(toolId)) pinnedTokens += tok;
        connToolCounts.set(tool.connectionId, (connToolCounts.get(tool.connectionId) ?? 0) + 1);
      }

      const exposedTokens =
        mode === 'direct'
          ? fullTokens
          : mode === 'code'
            ? codeModeMetaTokens + pinnedTokens
            : searchMetaTokens + pinnedTokens;

      const savedTokens = Math.max(0, fullTokens - exposedTokens);
      const savedPercent =
        fullTokens > 0 ? Number(((savedTokens / fullTokens) * 100).toFixed(1)) : 0;

      // Potential if every agent whose full tool list exceeds Code Mode overhead used Code Mode.
      const potentialForAgent =
        fullTokens > codeModeMetaTokens ? codeModeMetaTokens + pinnedTokens : fullTokens;

      const pCalls = callsByProfile.get(profile.id);
      const calls24h = pCalls?.total ?? 0;

      totalFullTokensPerTurn += fullTokens;
      totalExposedTokensPerTurn += exposedTokens;
      potentialCodeModeTokensPerTurn += Math.min(exposedTokens, potentialForAgent);
      toolDefinitionSavedTokens24h += savedTokens * calls24h;

      const agentTrim = trimStats.byProfile[profile.id];
      byAgentTokens.push({
        id: profile.id,
        name: profile.name,
        mode,
        toolCount: profile.toolIds.length,
        fullTokens,
        exposedTokens,
        savedTokens,
        savedPercent,
        calls24h,
        resultTrimSavedBytes24h: agentTrim?.savedBytes24h ?? 0,
        resultTrimSavedTokens24h: agentTrim?.estimatedSavedTokens24h ?? 0,
      });

      const connectionIds = [...connToolCounts.keys()].filter((cid) => upstreamIds.has(cid));
      agents.push({
        id: profile.id,
        name: profile.name,
        mode,
        toolCount: profile.toolIds.length,
        skillCount: profile.skillVersionIds.length,
        activeKeys: activeKeysByProfile.get(profile.id) ?? 0,
        calls24h,
        recentActive: pCalls?.recentActive ?? false,
        connectionIds,
      });

      for (const cid of connectionIds) {
        const edgeStats = callsByEdge.get(`${profile.id}:${cid}`);
        edges.push({
          agentId: profile.id,
          upstreamId: cid,
          toolCount: connToolCounts.get(cid) ?? 0,
          calls24h: edgeStats?.total ?? 0,
          recentActive: edgeStats?.recentActive ?? false,
        });
      }
    }

    // If user has tools connected but no Agent yet, also compute platform-level potential savings
    // across all connected tools so the Token Savings panel is informative on Day 1!
    if (rawProfiles.length === 0 && rawTools.length > 0) {
      let catalogTokens = 0;
      for (const tok of toolTokensById.values()) catalogTokens += tok;
      totalFullTokensPerTurn = catalogTokens;
      totalExposedTokensPerTurn = catalogTokens;
      potentialCodeModeTokensPerTurn =
        catalogTokens > codeModeMetaTokens ? codeModeMetaTokens : catalogTokens;
    }

    const savedTokensPerTurn = Math.max(0, totalFullTokensPerTurn - totalExposedTokensPerTurn);
    const savedPercent =
      totalFullTokensPerTurn > 0
        ? Number(((savedTokensPerTurn / totalFullTokensPerTurn) * 100).toFixed(1))
        : 0;
    const potentialSaved = Math.max(0, totalFullTokensPerTurn - potentialCodeModeTokensPerTurn);
    const potentialSavedPercent =
      totalFullTokensPerTurn > 0
        ? Number(((potentialSaved / totalFullTokensPerTurn) * 100).toFixed(1))
        : 0;
    const estimatedSavedTokens24h =
      toolDefinitionSavedTokens24h + trimStats.estimatedSavedTokens24h;
    const estimatedSavedUsd24h = Number(
      ((estimatedSavedTokens24h / 1_000_000) * REFERENCE_USD_PER_MILLION_TOKENS).toFixed(4),
    );
    const resultTrimSavedUsd24h = Number(
      ((trimStats.estimatedSavedTokens24h / 1_000_000) * REFERENCE_USD_PER_MILLION_TOKENS).toFixed(4),
    );

    const connectedCount = upstreams.filter((u) => u.status === 'connected').length;
    const guardrailsSummary = this.deps.guardrails
      ? await this.deps.guardrails.metricsSummary(ownerId)
      : undefined;

    return {
      generatedAt: new Date(now).toISOString(),
      windowHours: WINDOW_HOURS,
      ...(guardrailsSummary ? { guardrails: guardrailsSummary } : {}),
      summary: {
        agentsCount: rawProfiles.length,
        optimizedAgentsCount,
        connectionsCount: upstreams.length,
        connectedCount,
        devicesOnline: activeDevices.filter((d) => d.online).length,
        devicesTotal: activeDevices.length,
        toolsTotal: rawTools.length,
        toolsPinnedCount,
        pendingDriftCount,
        calls24h: recentCalls.length,
        callsSucceeded24h,
        callsFailed24h,
        meanDurationMs24h,
        p95DurationMs24h,
        activeCallsNow,
      },
      tokens: {
        encoding: 'o200k_base',
        referenceUsdPerMillion: REFERENCE_USD_PER_MILLION_TOKENS,
        totalFullTokensPerTurn,
        totalExposedTokensPerTurn,
        savedTokensPerTurn,
        savedPercent,
        potentialCodeModeTokensPerTurn,
        potentialSavedPercent,
        estimatedSavedTokens24h,
        estimatedSavedUsd24h,
        toolDefinitionSavedTokens24h,
        resultTrimming: {
          trimmedCalls24h: trimStats.trimmedCalls24h,
          originalBytes24h: trimStats.originalBytes24h,
          retainedBytes24h: trimStats.retainedBytes24h,
          savedBytes24h: trimStats.savedBytes24h,
          estimatedSavedTokens24h: trimStats.estimatedSavedTokens24h,
          estimatedSavedUsd24h: resultTrimSavedUsd24h,
        },
        byAgent: byAgentTokens.sort((a, b) => b.fullTokens - a.fullTokens),
      },
      topology: {
        agents,
        upstreams,
        edges,
      },
    };
  }
}
