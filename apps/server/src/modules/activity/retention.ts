import { and, inArray, isNotNull, lt, notInArray } from 'drizzle-orm';
import { calls, cliCodes, oauthCodes, pairings, systemLogs, type Database } from '@platform/db';
import type { SystemLogger } from './systemLogger.js';
const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const DELETE_BATCH_SIZE = 5000;

export function startRetention(deps: {
  db: Database;
  logger: SystemLogger;
  callDays?: number;
  logDays?: number;
}) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let pending = Promise.resolve();
  const run = async () => {
    const now = Date.now();
    if (deps.callDays !== undefined) {
      const cutoff = new Date(now - deps.callDays * DAY_MS);
      while (!stopped) {
        const batch = await deps.db
          .select({ id: calls.id })
          .from(calls)
          .where(
            and(
              notInArray(calls.status, ['running', 'waiting']),
              isNotNull(calls.endedAt),
              lt(calls.endedAt, cutoff),
            ),
          )
          .limit(DELETE_BATCH_SIZE);
        if (!batch.length) break;
        await deps.db.delete(calls).where(
          inArray(
            calls.id,
            batch.map((row) => row.id),
          ),
        );
        if (batch.length < DELETE_BATCH_SIZE) break;
      }
    }
    if (deps.logDays !== undefined) {
      const cutoff = new Date(now - deps.logDays * DAY_MS);
      while (!stopped) {
        const batch = await deps.db
          .select({ id: systemLogs.id })
          .from(systemLogs)
          .where(lt(systemLogs.at, cutoff))
          .limit(DELETE_BATCH_SIZE);
        if (!batch.length) break;
        await deps.db.delete(systemLogs).where(
          inArray(
            systemLogs.id,
            batch.map((row) => row.id),
          ),
        );
        if (batch.length < DELETE_BATCH_SIZE) break;
      }
    }
    const nowDate = new Date(now);
    await deps.db.delete(oauthCodes).where(lt(oauthCodes.expiresAt, nowDate));
    await deps.db.delete(pairings).where(lt(pairings.expiresAt, nowDate));
    await deps.db.delete(cliCodes).where(lt(cliCodes.expiresAt, nowDate));
    await deps.logger.write({ level: 'info', event: 'retention_cleanup' });
  };
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      pending = run()
        .catch((error: unknown) => {
          console.error(
            JSON.stringify({
              level: 'error',
              event: 'retention_failed',
              code: error instanceof Error ? error.name : 'UnknownError',
            }),
          );
        })
        .finally(schedule);
    }, CHECK_INTERVAL_MS);
    timer.unref();
  };
  schedule();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await pending;
  };
}
