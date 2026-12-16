import { and, eq, sql } from 'drizzle-orm';
import { connections, tools, mcpEntries, connectionShares, type Database } from '@platform/db';
import type { McpCatalog } from '@platform/mcp';
import { digest } from '../../shared/crypto.js';
import type { DiagnosticLogger } from '../activity/systemLogger.js';
import type { BindingService } from '../authorizations/bindingService.js';
import type { ConnectionContext } from './adapter.js';
import { catalogEntries } from './catalogEntries.js';
import { toolDefinitionHash } from './toolPinning.js';
export const toolId = (connectionId: string, name: string) =>
  `t_${digest(`${connectionId}:${name}`)}`;
export class CatalogRepository {
  constructor(
    private readonly db: Database,
    private readonly bindings: BindingService,
    private readonly logger?: DiagnosticLogger,
  ) {}
  async save(context: ConnectionContext, catalog: McpCatalog) {
    await this.bindings.save(context, catalog);
    if (context.shareId) {
      await this.db
        .update(connectionShares)
        .set({ status: 'connected', error: null })
        .where(
          and(
            eq(connectionShares.id, context.shareId),
            eq(connectionShares.version, context.shareVersion!),
            eq(connectionShares.revoked, false),
          ),
        );
      return;
    }
    let changedTools = 0;
    await this.db.transaction(async (tx) => {
      const BATCH_SIZE = 500;
      const existingById = new Map(
        (
          await tx
            .select({
              id: tools.id,
              definition: tools.definition,
              approvedDefinitionHash: tools.approvedDefinitionHash,
              previousDefinition: tools.previousDefinition,
              definitionChangedAt: tools.definitionChangedAt,
            })
            .from(tools)
            .where(eq(tools.connectionId, context.id))
        ).map((row) => [row.id, row] as const),
      );
      if (context.identity === 'default')
        await tx.update(tools).set({ available: false }).where(eq(tools.connectionId, context.id));
      const now = new Date();
      const toolRows = [
        ...new Map(
          catalog.tools.map((tool) => {
            const id = toolId(context.id, tool.name);
            const nextHash = toolDefinitionHash(tool);
            const existing = existingById.get(id);
            let approvedDefinitionHash = nextHash;
            let previousDefinition: Record<string, unknown> | null = null;
            let definitionChangedAt: Date | null = null;
            if (existing) {
              const baseline =
                existing.approvedDefinitionHash ?? toolDefinitionHash(existing.definition);
              if (nextHash !== baseline) {
                approvedDefinitionHash = baseline;
                previousDefinition = existing.previousDefinition ?? existing.definition;
                definitionChangedAt = existing.definitionChangedAt ?? now;
                if (context.identity === 'default') changedTools += 1;
              } else {
                approvedDefinitionHash = baseline;
              }
            }
            return [
              id,
              {
                id,
                ownerId: context.ownerId,
                connectionId: context.id,
                name: tool.name,
                definition: tool,
                definitionHash: nextHash,
                approvedDefinitionHash,
                previousDefinition,
                definitionChangedAt,
                available: true,
              },
            ] as const;
          }),
        ).values(),
      ];
      for (let offset = 0; offset < toolRows.length; offset += BATCH_SIZE) {
        const batch = toolRows.slice(offset, offset + BATCH_SIZE);
        if (context.identity === 'default') {
          await tx
            .insert(tools)
            .values(batch)
            .onConflictDoUpdate({
              target: tools.id,
              set: {
                definition: sql`excluded.definition`,
                definitionHash: sql`excluded.definition_hash`,
                approvedDefinitionHash: sql`excluded.approved_definition_hash`,
                previousDefinition: sql`excluded.previous_definition`,
                definitionChangedAt: sql`excluded.definition_changed_at`,
                available: true,
              },
            });
        } else {
          await tx.insert(tools).values(batch).onConflictDoNothing({ target: tools.id });
        }
      }
      if (context.identity === 'default')
        await tx
          .update(mcpEntries)
          .set({ available: false })
          .where(eq(mcpEntries.connectionId, context.id));
      const entryRows = [
        ...new Map(catalogEntries(context, catalog).map((row) => [row.id, row] as const)).values(),
      ];
      for (let offset = 0; offset < entryRows.length; offset += BATCH_SIZE) {
        const batch = entryRows.slice(offset, offset + BATCH_SIZE);
        if (context.identity === 'default') {
          await tx
            .insert(mcpEntries)
            .values(batch)
            .onConflictDoUpdate({
              target: mcpEntries.id,
              set: {
                definition: sql`excluded.definition`,
                name: sql`excluded.name`,
                locator: sql`excluded.locator`,
                available: true,
              },
            });
        } else {
          await tx.insert(mcpEntries).values(batch).onConflictDoNothing({ target: mcpEntries.id });
        }
      }
      await tx
        .update(connections)
        .set({
          status: 'connected',
          error: null,
          protocolVersion: catalog.protocolVersion,
          capabilities: catalog.capabilities,
          ...(context.identity === 'default'
            ? { serverInfo: catalog.serverInfo, instructions: catalog.instructions }
            : {}),
        })
        .where(eq(connections.id, context.id));
    });
    if (changedTools > 0) this.logger?.report('TOOL_DEFINITION_CHANGED', context.ownerId);
  }
}
