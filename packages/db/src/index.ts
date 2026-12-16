import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema/index.js';
export function createDatabase(url: string) {
  const pool = new Pool({
    connectionString: url,
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  pool.on('error', (error) => {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'db_pool_error',
        code: error instanceof Error ? error.name : 'UnknownError',
      }),
    );
  });
  return { db: drizzle(pool, { schema }), pool };
}
export type Database = ReturnType<typeof createDatabase>['db'];
export * from './schema/index.js';
export * from './firstAdmin.js';
export * from './url.js';
export * from './migrations.js';
