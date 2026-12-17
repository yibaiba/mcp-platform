import type { RuntimeMetrics } from './runtimeMetrics.js';
import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { count, sql } from 'drizzle-orm';
import { calls, connections, devices, profiles, tools, type Database } from '@platform/db';
import type { Config } from '../../config.js';
import { digest } from '../../shared/crypto.js';
import { durationMs } from './query.js';
import type { GuardrailsService } from '../guardrails/guardrailsService.js';
import type { ProfileService } from '../agent-profiles/profileService.js';

export function metricsRoutes(deps: {
  db: Database;
  runtime: RuntimeMetrics;
  config: Config;
  online: (id: string) => boolean;
  guardrails?: GuardrailsService;
  profiles?: ProfileService;
}) {
  const app = new Hono();
  app.get('/metrics', async (c) => {
    if (deps.config.METRICS_ENABLED !== 'true') return c.notFound();
    const received = c.req.header('authorization') ?? '';
    if (
      !timingSafeEqual(
        Buffer.from(digest(received)),
        Buffer.from(digest(`Bearer ${deps.config.METRICS_TOKEN}`)),
      )
    )
      return c.json({ error: 'Invalid metrics credential' }, 401);
    const [counts, states, deviceRows, toolRows, profileRows] = await Promise.all([
      deps.db
        .select({
          adapter: calls.adapter,
          status: calls.status,
          count: count(),
          duration: sql<number | null>`avg(${durationMs})::float8 / 1000`,
        })
        .from(calls)
        .groupBy(calls.adapter, calls.status),
      deps.db
        .select({ adapter: connections.adapter, status: connections.status, count: count() })
        .from(connections)
        .groupBy(connections.adapter, connections.status),
      deps.db.select({ id: devices.id, revoked: devices.revoked }).from(devices),
      deps.db
        .select({
          approvedDefinitionHash: tools.approvedDefinitionHash,
          definitionChangedAt: tools.definitionChangedAt,
        })
        .from(tools),
      deps.db
        .select({
          id: profiles.id,
          ownerId: profiles.ownerId,
          discoveryMode: profiles.discoveryMode,
        })
        .from(profiles),
    ]);
    const labels = (row: { adapter: string; status: string }) =>
      `{adapter=${JSON.stringify(row.adapter)},status=${JSON.stringify(row.status)}}`;
    const lines = [
      '# HELP platform_retained_calls Calls currently retained in history, including active calls.',
      '# TYPE platform_retained_calls gauge',
    ];
    for (const row of counts) lines.push(`platform_retained_calls${labels(row)} ${row.count}`);
    lines.push(
      '# HELP platform_call_duration_seconds Mean elapsed duration of retained completed calls.',
      '# TYPE platform_call_duration_seconds gauge',
    );
    for (const row of counts)
      if (row.duration !== null)
        lines.push(`platform_call_duration_seconds${labels(row)} ${row.duration}`);
    lines.push(
      '# HELP platform_connections Current connection state counts.',
      '# TYPE platform_connections gauge',
    );
    for (const row of states) lines.push(`platform_connections${labels(row)} ${row.count}`);
    const statesByDevice = { online: 0, offline: 0, revoked: 0 };
    for (const row of deviceRows)
      statesByDevice[row.revoked ? 'revoked' : deps.online(row.id) ? 'online' : 'offline']++;
    lines.push(
      '# HELP platform_devices Current device state counts.',
      '# TYPE platform_devices gauge',
    );
    for (const [status, count] of Object.entries(statesByDevice))
      lines.push(`platform_devices{status="${status}"} ${count}`);

    // Rug-Pull tool definition pinning & pending drift reviews
    let pinnedTools = 0;
    let pendingReviews = 0;
    for (const row of toolRows) {
      if (row.approvedDefinitionHash) pinnedTools++;
      if (row.definitionChangedAt) pendingReviews++;
    }
    lines.push(
      '# HELP platform_tools_total Total discovered MCP tools across connections.',
      '# TYPE platform_tools_total gauge',
      `platform_tools_total ${toolRows.length}`,
      '# HELP platform_tools_pinned Tools protected by Rug-Pull definition fingerprint pinning.',
      '# TYPE platform_tools_pinned gauge',
      `platform_tools_pinned ${pinnedTools}`,
      '# HELP platform_tools_pending_reviews Tools with unreviewed upstream definition changes.',
      '# TYPE platform_tools_pending_reviews gauge',
      `platform_tools_pending_reviews ${pendingReviews}`,
    );

    // Guardrails security firewall & DLP metrics
    if (deps.guardrails) {
      const snap = deps.guardrails.metricsSnapshot();
      lines.push(
        '# HELP platform_guardrails_pending_approvals High-risk tool calls currently waiting for human approval.',
        '# TYPE platform_guardrails_pending_approvals gauge',
        `platform_guardrails_pending_approvals ${snap.pendingApprovals}`,
        '# HELP platform_guardrails_open_circuits Tools currently in open or half-open circuit breaker state.',
        '# TYPE platform_guardrails_open_circuits gauge',
        `platform_guardrails_open_circuits ${snap.openCircuits}`,
        '# HELP platform_guardrails_dlp_redactions_24h Sensitive secrets redacted by response DLP in the last 24 hours.',
        '# TYPE platform_guardrails_dlp_redactions_24h gauge',
        `platform_guardrails_dlp_redactions_24h ${snap.dlpRedactions24h}`,
        '# HELP platform_guardrails_events_24h Guardrail audit events in the last 24 hours by kind.',
        '# TYPE platform_guardrails_events_24h gauge',
      );
      for (const [kind, total] of Object.entries(snap.eventsByKind)) {
        lines.push(`platform_guardrails_events_24h{kind=${JSON.stringify(kind)}} ${total}`);
      }
    }

    // Agent discovery mode distribution & o200k_base Token compression footprint
    const modes: Record<string, number> = { direct: 0, search: 0, code: 0 };
    for (const p of profileRows) {
      modes[p.discoveryMode] = (modes[p.discoveryMode] ?? 0) + 1;
    }
    lines.push(
      '# HELP platform_agents_by_mode Configured Agent profiles grouped by discovery mode.',
      '# TYPE platform_agents_by_mode gauge',
    );
    for (const [mode, total] of Object.entries(modes)) {
      lines.push(`platform_agents_by_mode{mode=${JSON.stringify(mode)}} ${total}`);
    }

    if (deps.profiles && profileRows.length <= 200) {
      let fullTokens = 0;
      let exposedTokens = 0;
      const footprints = await Promise.all(
        profileRows.map((p) =>
          deps.profiles!.discovery
            .footprint(p.ownerId, { profileId: p.id, extra: [] })
            .catch(() => null),
        ),
      );
      for (const fp of footprints) {
        if (!fp) continue;
        fullTokens += fp.full.tokens;
        exposedTokens += fp.exposed.tokens;
      }
      const savedTokens = Math.max(0, fullTokens - exposedTokens);
      lines.push(
        '# HELP platform_tokens_per_turn_full Full o200k_base tool schema tokens per turn across all Agents.',
        '# TYPE platform_tokens_per_turn_full gauge',
        `platform_tokens_per_turn_full ${fullTokens}`,
        '# HELP platform_tokens_per_turn_exposed Exposed o200k_base tool schema tokens per turn across all Agents.',
        '# TYPE platform_tokens_per_turn_exposed gauge',
        `platform_tokens_per_turn_exposed ${exposedTokens}`,
        '# HELP platform_tokens_saved_per_turn Estimated o200k_base tokens saved per turn via Smart Discovery / Code Mode.',
        '# TYPE platform_tokens_saved_per_turn gauge',
        `platform_tokens_saved_per_turn ${savedTokens}`,
      );
    }

    lines.push(...deps.runtime.render());
    c.header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    return c.body(`${lines.join('\n')}\n`);
  });
  return app;
}
