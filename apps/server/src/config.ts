import { z } from 'zod';
import { fileURLToPath } from 'node:url';
import { providerConfig } from '@platform/auth/providers';
export const platformRoot = fileURLToPath(new URL('../../../', import.meta.url));
// Compose represents absent optional settings as empty environment strings.
const optionalSetting = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema.optional());
// A per-minute request limit; empty (Compose) means the default, 0 turns the limit off.
const perMinute = (fallback: number) =>
  z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.coerce.number().int().nonnegative().default(fallback),
  );
const withDefault = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema);
const canonicalKey32 = (name: string) =>
  z.string().refine((value) => {
    const key = Buffer.from(value, 'base64');
    return key.length === 32 && key.toString('base64') === value;
  }, `${name} must be canonical base64 for 32 bytes`);
export const envSchema = z
  .object({
    DATABASE_URL: z.url(),
    PUBLIC_URL: z.url(),
    WEB_ORIGIN: z.url(),
    BETTER_AUTH_SECRET: z.string().min(32),
    ENCRYPTION_KEY: canonicalKey32('ENCRYPTION_KEY'),
    DEVICE_AUTH_ENCRYPTION_KEY: canonicalKey32('DEVICE_AUTH_ENCRYPTION_KEY'),

    PORT: z.coerce.number().int().positive().default(4300),
    DATA_DIR: z.string().default('.data'),
    ALLOW_REGISTRATION: z.enum(['true', 'false']).default('false'),
    METRICS_ENABLED: z.enum(['true', 'false']).default('false'),
    METRICS_TOKEN: optionalSetting(z.string().min(32)),
    CALL_RETENTION_DAYS: optionalSetting(z.coerce.number().int().positive()),
    LOG_RETENTION_DAYS: optionalSetting(z.coerce.number().int().positive()),
    CONFIG_MANIFEST_FILE: optionalSetting(z.string().min(1)),
    CONFIG_MANIFEST_OWNER: optionalSetting(z.email()),
    AUTH_PROVIDERS: optionalSetting(
      z
        .string()
        .transform((value, ctx) => {
          try {
            return JSON.parse(value) as unknown;
          } catch {
            ctx.addIssue({ code: 'custom', message: 'AUTH_PROVIDERS 必须是 JSON' });
            return z.NEVER;
          }
        })
        .pipe(providerConfig),
    ),
    // Platform-host stdio (direct/Pi adapters spawning processes on the server) is admin-only and off by default.
    PLATFORM_STDIO_ENABLED: z.enum(['true', 'false']).default('false'),
    // Optional bubblewrap sandbox for those processes; off keeps the previous behaviour exactly.
    STDIO_SANDBOX: withDefault(z.enum(['off', 'bwrap']).default('off')),
    // Absolute bwrap path; unset looks up `bwrap` on PATH.
    STDIO_SANDBOX_BWRAP: z.string().optional(),
    // Only gates built-in agent tasks; MCP bridging loads independently on demand.
    PI_ENABLED: z.enum(['true', 'false']).default('false'),
    PI_MODEL_PROVIDER: z.string().optional(),
    PI_MODEL_ID: z.string().optional(),
    PI_MCP_ADAPTER_OAUTH_FILE_KEY: z.string().optional(),
    // Request limits, per minute and per process (in-memory); 0 turns one limit off.
    RATE_LIMIT_ENABLED: withDefault(z.enum(['true', 'false']).default('true')),
    RATE_LIMIT_MCP_PER_CREDENTIAL: perMinute(600),
    RATE_LIMIT_MCP_PER_USER: perMinute(1200),
    RATE_LIMIT_MCP_PER_IP: perMinute(2400),
    RATE_LIMIT_AUTH_PER_IP: perMinute(120),
    RATE_LIMIT_LOGIN_PER_IP: perMinute(20),
    // Hops allowed to set X-Forwarded-For: none (safe default), loopback, private, or CIDRs (comma separated).
    TRUSTED_PROXIES: withDefault(z.string().default('none')),
    // In-app source self-update & graceful restart: off by default (admin browser-only when enabled).
    SELF_UPDATE_ENABLED: withDefault(z.enum(['true', 'false']).default('false')),
    // Deployment mode override for update guidance/actions: auto (detect /.dockerenv or .git) | docker | source.
    PLATFORM_DEPLOY_MODE: withDefault(z.enum(['auto', 'docker', 'source']).default('auto')),
    // Optional PostgreSQL Docker container name when running source deployment against a containerized DB.
    SELF_UPDATE_PG_CONTAINER: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
      z
        .string()
        .trim()
        .regex(
          /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/,
          'SELF_UPDATE_PG_CONTAINER 必须是合法的 Docker 容器名称',
        )
        .optional(),
    ),
  })
  .refine(
    (value) => !value.CONFIG_MANIFEST_FILE || Boolean(value.CONFIG_MANIFEST_OWNER),
    '启动模板必须明确设置 CONFIG_MANIFEST_OWNER',
  )
  .refine(
    (value) => value.METRICS_ENABLED !== 'true' || Boolean(value.METRICS_TOKEN),
    '启用 metrics 时必须配置独立 METRICS_TOKEN',
  );
export type Config = z.infer<typeof envSchema>;
