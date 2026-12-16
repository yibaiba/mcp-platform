import { config as dotenv } from 'dotenv';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { Server } from 'node:http';
import { createAuth } from '../packages/auth/src/index.js';
import { createDatabase, user } from '../packages/db/src/index.js';
import { eq } from 'drizzle-orm';
import { envSchema } from '../apps/server/src/config.js';
import { createApp } from '../apps/server/src/app.js';
import { createRateLimits } from '../apps/server/src/rateLimits.js';
import { createServices } from '../apps/server/src/services.js';
import { attachDeviceSocket } from '../apps/server/src/deviceSocket.js';
import type { ConnectorFiles } from '../apps/server/src/modules/devices/connectorFiles.js';
dotenv({ path: '.env', quiet: true });
export async function harness(
  options: {
    registration?: boolean;
    connectorFiles?: ConnectorFiles;
    webOrigin?: string;
    providers?: import('../packages/auth/src/providers.js').ProviderConfig;
    /** PLATFORM_STDIO_ENABLED; tests opt into platform-host stdio explicitly (still admin-only). */
    hostStdio?: boolean;
    /** Extra env settings; request limits are off unless a test sets RATE_LIMIT_ENABLED. */
    env?: Record<string, string>;
    /** Limiter with an injectable clock for rate-limit tests. */
    rateLimiter?: import('../apps/server/src/shared/rateLimit.js').RateLimiter;
  } = {},
) {
  const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!databaseUrl)
    throw new Error('Tests require a migrated PostgreSQL TEST_DATABASE_URL or DATABASE_URL');
  const directory = await mkdtemp(join(tmpdir(), 'platform-test-'));
  const { db, pool } = createDatabase(databaseUrl);
  const config = envSchema.parse({
    ...process.env,
    DATABASE_URL: databaseUrl,
    DATA_DIR: directory,
    PI_ENABLED: 'false',
    PLATFORM_STDIO_ENABLED: String(options.hostStdio ?? true),
    PI_MODEL_PROVIDER: undefined,
    PI_MODEL_ID: undefined,
    ALLOW_REGISTRATION: String(options.registration ?? true),
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    DEVICE_AUTH_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    PI_MCP_ADAPTER_OAUTH_FILE_KEY: randomBytes(32).toString('base64'),
    PUBLIC_URL: 'http://localhost:4300',
    WEB_ORIGIN: options.webOrigin ?? 'http://localhost:4301',
    AUTH_PROVIDERS: options.providers ? JSON.stringify(options.providers) : undefined,
    RATE_LIMIT_ENABLED: 'false',
    ...options.env,
  });
  const server = serve({ fetch: (request, env) => app.fetch(request, env), port: 0 });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No server address');
  const baseURL = `http://localhost:${address.port}`;
  config.PUBLIC_URL = baseURL;
  const auth = createAuth({
    db,
    baseURL,
    webOrigin: config.WEB_ORIGIN,
    secret: config.BETTER_AUTH_SECRET,
    registration: options.registration ?? true,
    providers: config.AUTH_PROVIDERS,
    rateLimit: {
      enabled: config.RATE_LIMIT_ENABLED === 'true',
      loginPerMinute: config.RATE_LIMIT_LOGIN_PER_IP,
    },
  });
  const services = createServices(db, config);
  const app = createApp({
    db,
    auth,
    config,
    services,
    connectorFiles: options.connectorFiles,
    rateLimits: options.rateLimiter ? createRateLimits(config, options.rateLimiter) : undefined,
  });
  const sockets = attachDeviceSocket(server as Server, services);
  const owners: string[] = [];
  async function signup(options: { role?: 'admin' | 'member' } = {}) {
    const response = await app.request('/api/v1/auth/sign-up/email', {
      method: 'POST',
      headers: { Origin: config.WEB_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Integration',
        email: `${randomUUID()}@example.test`,
        password: randomBytes(16).toString('hex'),
      }),
    });
    const data = (await response.json()) as { user?: { id: string }; message?: string };
    if (!response.ok || !data.user)
      throw new Error(`Sign up failed: ${response.status} ${data.message}`);
    owners.push(data.user.id);
    // Pin the role: on an empty test database the first sign-up is auto-promoted to admin.
    await db
      .update(user)
      .set({ role: options.role ?? 'member' })
      .where(eq(user.id, data.user.id));
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    return {
      ownerId: data.user.id,
      cookie,
      request: (path: string, options: RequestInit = {}) =>
        app.request(`/api/v1${path}`, {
          ...options,
          headers: {
            Cookie: cookie,
            Origin: config.WEB_ORIGIN,
            'Content-Type': 'application/json',
            ...options.headers,
          },
        }),
    };
  }
  return {
    app,
    services,
    db,
    directory,
    baseURL,
    config,
    signup,
    async close() {
      await services.rest.close();
      await services.discovery.close();
      await services.manifests.close();
      services.broker.close();
      await services.local.close();
      sockets.close();
      await services.gateway.close();
      try {
        await services.connections.shutdown();
      } catch (error) {
        if (error instanceof AggregateError)
          for (const cause of error.errors) console.error('Connection cleanup failed', cause);
        throw error;
      }
      await services.pi.close();
      await services.network.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const id of owners) await db.delete(user).where(eq(user.id, id));
      await services.logger.drain();
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
