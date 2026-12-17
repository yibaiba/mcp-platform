export * from './mcpb.js';
import { libraryItem } from './library.js';
export * from './library.js';
export * from './network.js';
export * from './localManagement.js';
import { resultPresentation } from './resultPresentation.js';
import { embeddingConfig, searchOptions, newSearchOptions } from './discovery.js';
export * from './deviceAuth.js';
import { z } from 'zod';
import { catalogOptions } from './catalogOptions.js';
import { DEFAULT_REQUEST_TIMEOUT_MS, requestOptions } from './requestOptions.js';
export * from './requestOptions.js';
export * from './connectionFields.js';
export * from './toolSafety.js';
export * from './keyValueFields.js';
export * from './toolPrefix.js';
import { toolPrefix } from './toolPrefix.js';
export {
  clientPresets,
  clientAuthModes,
  clientPresetInfo,
  featuredClientPresets,
  type ClientPreset,
  type ClientAuthMode,
} from './clientPresets.js';
export {
  connectorPresets,
  matchesConnectorPreset,
  connectorAuthenticationLabels,
  type ConnectorPreset,
  type ConnectorAuthentication,
} from './connectorPresets.js';
export const PROTOCOL_VERSION = 1;
export const CALL_TIMEOUT_MS = DEFAULT_REQUEST_TIMEOUT_MS;
export const HEARTBEAT_MS = 15_000;
export const pairingLifetimeMs = 10 * 60_000;
export const idSchema = z.uuid();
export const httpUrl = z
  .url()
  .refine(
    (v) =>
      URL.canParse(v) &&
      ['http:', 'https:'].includes(new URL(v).protocol) &&
      !new URL(v).username &&
      !new URL(v).password &&
      !new URL(v).hash,
    '必须是 HTTP(S) 地址',
  );
export const connectionInput = z
  .object({
    packageSource: httpUrl.optional(),
    registry: z
      .object({
        provider: z.literal('official-registry'),
        serverName: z.string().min(1),
        version: z.string().min(1),
        distribution: z.enum(['package', 'remote']),
        index: z.number().int().nonnegative(),
        identifier: z.string().optional(),
        packageVersion: z.string().optional(),
      })
      .strict()
      .optional(),
    name: z.string().trim().min(1),
    /** Optional English identifier used as the tool-name prefix (`prefix__tool`); empty clears it. */
    toolPrefix: z.preprocess(
      (v) => (typeof v === 'string' && !v.trim() ? undefined : v),
      toolPrefix.optional(),
    ),
    connectTimeoutMs: z.number().int().positive().default(CALL_TIMEOUT_MS),
    requestOptions: requestOptions.default({
      timeoutMs: CALL_TIMEOUT_MS,
      resetTimeoutOnProgress: false,
    }),
    source: z.enum(['mcp', 'openapi', 'library', 'sftp']).default('mcp'),
    library: libraryItem.optional(),
    openapi: z
      .object({
        document: z.record(z.string(), z.unknown()),
        baseUrl: httpUrl,
        operations: z.array(z.string()).min(1),
        securityChoices: z.record(z.string(), z.number().int().nonnegative()).default({}),
        credentials: z
          .record(
            z.string(),
            z
              .object({
                value: z.string().optional(),
                username: z.string().optional(),
                password: z.string().optional(),
                clientId: z.string().optional(),
                clientSecret: z.string().optional(),
                tokenEndpointAuthMethod: z
                  .enum(['none', 'client_secret_post', 'client_secret_basic'])
                  .optional(),
                scopes: z.array(z.string()).default([]),
              })
              .strict(),
          )
          .default({}),
      })
      .strict()
      .optional(),
    adapter: z.enum(['direct', 'device', 'pi']),
    deviceId: idSchema.optional(),
    deviceResourceId: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    deviceResourceDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    transport: z.enum(['http', 'sse', 'stdio', 'ssh-stdio']),
    mode: z.enum(['existing', 'managed']),
    url: httpUrl.optional(),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    sensitiveArguments: z.array(z.number().int().nonnegative()).default([]),
    env: z.record(z.string(), z.string()).default({}),
    headers: z.record(z.string(), z.string()).default({}),
    cwd: z.preprocess(
      (v) => (typeof v === 'string' && !v.trim() ? undefined : v),
      z.string().optional(),
    ),
    ssh: z
      .object({
        host: z
          .string()
          .trim()
          .min(1, 'SSH 主机不能为空')
          .max(255, 'SSH 主机过长')
          .regex(/^[A-Za-z0-9._:\[\]-]+$/, 'SSH 主机格式不合法')
          .refine((host) => !host.startsWith('-'), 'SSH 主机不能以 - 开头'),
        port: z.number().int().min(1).max(65535).default(22),
        username: z
          .string()
          .trim()
          .min(1, 'SSH 用户名不能为空')
          .max(128, 'SSH 用户名过长')
          .regex(/^[A-Za-z0-9._-]+$/, 'SSH 用户名格式不合法')
          .refine((name) => !name.startsWith('-'), 'SSH 用户名不能以 - 开头'),
        privateKey: z
          .string()
          .trim()
          .min(1, 'SSH 私钥不能为空')
          .max(32_768, 'SSH 私钥过长')
          .refine(
            (key) => key.includes('-----BEGIN ') && key.includes('PRIVATE KEY-----'),
            'SSH 私钥必须是 PEM / OpenSSH 私钥格式',
          ),
        knownHost: z
          .string()
          .trim()
          .max(4096, 'known_hosts 条目过长')
          .refine((val) => !/[\r\n]/.test(val), 'known_hosts 条目不能包含换行')
          .optional()
          .transform((val) => (val ? val : undefined)),
        trustFirstUse: z.boolean().default(false),
      })
      .strict()
      .optional(),
    sftp: z
      .object({
        host: z
          .string()
          .trim()
          .min(1, 'SSH 主机不能为空')
          .max(255, 'SSH 主机过长')
          .regex(/^[A-Za-z0-9._:\[\]-]+$/, 'SSH 主机格式不合法')
          .refine((host) => !host.startsWith('-'), 'SSH 主机不能以 - 开头'),
        port: z.number().int().min(1).max(65535).default(22),
        username: z
          .string()
          .trim()
          .min(1, 'SSH 用户名不能为空')
          .max(128, 'SSH 用户名过长')
          .regex(/^[A-Za-z0-9._-]+$/, 'SSH 用户名格式不合法')
          .refine((name) => !name.startsWith('-'), 'SSH 用户名不能以 - 开头'),
        privateKey: z
          .string()
          .trim()
          .min(1, 'SSH 私钥不能为空')
          .max(32_768, 'SSH 私钥过长')
          .refine(
            (key) => key.includes('-----BEGIN ') && key.includes('PRIVATE KEY-----'),
            'SSH 私钥必须是 PEM / OpenSSH 私钥格式',
          ),
        knownHost: z
          .string()
          .trim()
          .max(4096, 'known_hosts 条目过长')
          .refine((val) => !/[\r\n]/.test(val), 'known_hosts 条目不能包含换行')
          .optional()
          .transform((val) => (val ? val : undefined)),
        trustFirstUse: z.boolean().default(false),
        rootDir: z
          .string()
          .trim()
          .min(1, '必须指定允许访问的根目录白名单（rootDir）')
          .max(1024, '根目录路径过长')
          .refine((dir) => dir.startsWith('/'), '根目录白名单必须是绝对 POSIX 路径（以 / 开头）')
          .refine((dir) => !dir.includes('\0') && !/[\r\n]/.test(dir), '根目录路径包含非法字符'),
        readOnly: z.boolean().default(true),
        maxFileBytes: z
          .number()
          .int()
          .min(1024, '单文件上限不能小于 1 KiB')
          .max(500 * 1024 * 1024, '单文件上限不能超过 500 MiB')
          .default(50 * 1024 * 1024),
      })
      .strict()
      .optional(),
    credentialEnv: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
    credentialHeaders: z.array(z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)).default([]),
    identityMode: z.enum(['shared', 'independent']).default('shared'),
    /** When true, tools whose upstream definition changed after approval are blocked until reviewed. */
    pinToolDefinitions: z.boolean().default(false),
    forwardHeaders: z.array(z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)).default([]),
    lifecycle: z
      .object({
        startup: z.enum(['eager', 'on-demand']).default('eager'),
        idleTimeoutMs: z.number().int().positive().optional(),
        shutdownGraceMs: z.number().int().nonnegative().default(5_000),
      })
      .default({ startup: 'eager', shutdownGraceMs: 5_000 }),
    health: z
      .object({
        enabled: z.boolean().default(false),
        intervalMs: z.number().int().positive().default(60_000),
        timeoutMs: z.number().int().positive().default(5_000),
        recover: z.boolean().default(false),
        initialIntervalMs: z.number().int().positive().default(5_000),
        maxIntervalMs: z.number().int().positive().default(300_000),
      })
      .refine(
        (value) => value.maxIntervalMs >= value.initialIntervalMs,
        '恢复最大间隔不能小于初始间隔',
      )
      .default({
        enabled: false,
        intervalMs: 60_000,
        timeoutMs: 5_000,
        recover: false,
        initialIntervalMs: 5_000,
        maxIntervalMs: 300_000,
      }),
    oauth: z
      .object({
        clientId: z.string().optional(),
        clientSecret: z.string().optional(),
        scope: z.string().optional(),
        clientMetadataUrl: httpUrl.optional(),
        tokenEndpointAuthMethod: z
          .enum(['none', 'client_secret_post', 'client_secret_basic'])
          .optional(),
      })
      .optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    for (const header of v.forwardHeaders)
      if (
        /^(authorization|proxy-authorization|cookie|set-cookie|host|origin|connection|content-length|content-type|accept|mcp-.*|last-event-id|transfer-encoding)$/i.test(
          header,
        )
      )
        fail(`请求头 ${header} 不允许动态转发`);
    if (v.source === 'library') {
      if (!v.library || v.adapter !== 'direct' || v.mode !== 'existing' || v.transport !== 'http')
        fail('内容库必须使用平台内置内容来源');
      if (
        v.url ||
        v.command ||
        v.deviceId ||
        v.oauth ||
        v.openapi ||
        v.ssh ||
        v.sftp ||
        v.args.length ||
        Object.keys(v.env).length ||
        Object.keys(v.headers).length ||
        v.health.enabled ||
        v.forwardHeaders.length ||
        v.identityMode !== 'shared'
      )
        fail('内容库不使用外部地址、进程、凭证或健康探测');
      return;
    }
    if (v.library) fail('只有内容库来源可以声明本地内容');
    if (v.source === 'openapi') {
      if (v.adapter !== 'direct' || !v.openapi) fail('OpenAPI 来源必须配置文档并在平台执行');
      if (v.transport !== 'http' || v.mode !== 'existing' || v.ssh || v.sftp)
        fail('OpenAPI 来源不使用 MCP 传输、SSH 密钥或托管进程');
      return;
    }
    if (v.source === 'sftp') {
      if (v.adapter !== 'direct' || !v.sftp) fail('SFTP 文件传输来源必须配置 SSH/SFTP 参数并在平台执行');
      if (v.transport !== 'http' || v.mode !== 'existing')
        fail('内置 SFTP 来源不需要配置外部传输或托管进程');
      if (
        v.url ||
        v.command ||
        v.deviceId ||
        v.oauth ||
        v.openapi ||
        v.library ||
        v.ssh ||
        v.args.length ||
        Object.keys(v.env).length ||
        Object.keys(v.headers).length
      )
        fail('内置 SFTP 来源不使用外部 URL、启动命令、设备连接器或 HTTP 请求头');
      if (v.sftp && !v.sftp.knownHost && !v.sftp.trustFirstUse)
        fail('请提供远端主机公钥指纹（known_hosts），或显式勾选首次连接自动信任（TOFU）');
      return;
    }
    if (v.sftp) fail('只有内置 SFTP 来源可以配置 SFTP 参数');
    if (v.adapter === 'device' && !v.deviceId) fail('设备连接必须选择设备');
    if (v.deviceResourceId) {
      if (v.adapter !== 'device' || v.source !== 'mcp') fail('本地资源引用必须使用设备 MCP 连接');
      if (
        v.command ||
        v.url ||
        v.args.length ||
        Object.keys(v.env).length ||
        Object.keys(v.headers).length ||
        v.oauth ||
        v.ssh
      )
        fail('本地资源由设备解析，平台不得保存其命令或凭证');
      return;
    }
    if (v.adapter !== 'device' && v.deviceId) fail('平台执行的连接不能关联设备');
    if (v.transport === 'ssh-stdio') {
      if (v.adapter !== 'direct') fail('SSH 密钥远端命令模式仅支持在平台侧执行');
      if (v.mode !== 'managed') fail('ssh-stdio 必须托管启动远端进程');
      if (!v.command) fail('ssh-stdio 必须填写远端启动命令');
      if (!v.ssh) fail('ssh-stdio 必须填写 SSH 连接配置');
      if (v.url || v.oauth || v.deviceId)
        fail('ssh-stdio 不使用 HTTP 地址、上游 OAuth 或设备连接器');
      if (v.ssh && !v.ssh.knownHost && !v.ssh.trustFirstUse)
        fail('请提供远端主机公钥指纹（known_hosts），或显式勾选首次连接自动信任（TOFU）');
      return;
    }
    if (v.ssh) fail('只有 ssh-stdio 连接可以配置 SSH 密钥参数');
    if (v.adapter !== 'device' && v.mode === 'managed' && v.transport !== 'stdio')
      fail('HTTP/SSE 托管启动请选择设备连接器；平台支持托管 stdio / ssh-stdio 进程');
    if (v.transport !== 'stdio' && !v.url) fail('HTTP/SSE 必须填写 URL');
    if (v.mode === 'managed' && !v.command) fail('托管启动必须填写命令');
    if (v.transport === 'stdio' && v.mode !== 'managed') fail('stdio 必须托管启动进程');
    if (v.transport === 'stdio' && (v.url || v.oauth))
      fail('stdio 不使用 HTTP 地址或上游 OAuth；凭证请通过 env 配置');
  });
export type ConnectionInput = z.infer<typeof connectionInput>;
export type ImportPreview = {
  name: string;
  config: unknown;
  needsDevice: boolean;
  conflict?: boolean;
  disabled?: boolean;
  warnings: { field: string; message: string }[];
  errors: string[];
  authorization: string;
};
export const permissionSet = z
  .object({
    toolIds: z.array(z.string()).default([]),
    contentIds: z.array(z.string()).default([]),
    artifactIds: z.array(idSchema).default([]),
  })
  .strict();
export type PermissionSet = z.infer<typeof permissionSet>;
export const profileInput = z
  .object({
    discoveryMode: z.enum(['direct', 'search', 'code']).default('direct'),
    pinnedTools: z.array(z.string()).default([]),
    embedding: embeddingConfig.nullable().default(null),
    resultPresentation: resultPresentation.default(() => resultPresentation.parse({})),
    searchOptions: searchOptions.default(newSearchOptions),
    catalog: catalogOptions.default(() => catalogOptions.parse({})),
    name: z.string().trim().min(1),
    instructions: z.string().default(''),
    toolIds: z.array(z.string()).default([]),
    contentIds: z.array(z.string()).default([]),
    skillVersionIds: z.array(idSchema).default([]),
    artifactIds: z.array(idSchema).default([]),
    revision: z.number().int().positive().optional(),
    requestable: permissionSet.optional(),
    connectionIdentities: z
      .record(idSchema, z.enum(['inherit', 'profile', 'credential']))
      .optional(),
  })
  .strict();
export const callInput = z
  .object({
    arguments: z.record(z.string(), z.unknown()).default({}),
    interactionDeadline: z.iso.datetime().optional(),
  })
  .strict();
export const deviceResponse = z.discriminatedUnion('type', [
  z.object({ v: z.literal(1), type: z.literal('local.changed') }).strict(),
  z
    .object({
      v: z.literal(1),
      type: z.literal('notification'),
      connectionId: idSchema,
      method: z.enum([
        'notifications/tools/list_changed',
        'notifications/prompts/list_changed',
        'notifications/resources/list_changed',
        'notifications/resources/updated',
        'notifications/progress',
      ]),
      params: z.record(z.string(), z.unknown()).optional(),
      requestId: idSchema.optional(),
      sessionId: z.string().optional(),
    })
    .strict(),
  z
    .object({
      v: z.literal(1),
      type: z.literal('hello'),
      os: z.string(),
      version: z.string(),
      hostname: z.string(),
      capabilities: z.array(z.string()).optional(),
    })
    .strict(),
  z
    .object({
      v: z.literal(1),
      type: z.literal('heartbeat'),
      services: z.array(
        z.object({ id: idSchema, status: z.string(), error: z.string().optional() }),
      ),
    })
    .strict(),
  z
    .object({
      v: z.literal(1),
      type: z.literal('result'),
      id: idSchema,
      result: z.unknown().optional(),
      error: z.object({ code: z.string(), message: z.string() }).optional(),
    })
    .strict(),
]);
export type DeviceResponse = z.infer<typeof deviceResponse>;
export type DeviceRequest = {
  v: 1;
  type: 'request';
  id: string;
  method:
    | 'discover'
    | 'catalog'
    | 'mcp.request'
    | 'interaction.cancel'
    | 'check'
    | 'package.preview'
    | 'package.check'
    | 'mcpb.environment'
    | 'mcpb.install'
    | 'oauth.request'
    | 'call'
    | 'close'
    | 'skill.install'
    | 'artifact.receive'
    | 'artifact.send'
    | 'local.request';
  deadline: string;
  params: Record<string, unknown>;
};
export const skillPackage = z
  .object({
    name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    files: z.record(z.string(), z.string()),
    dependencies: z.array(z.string()).default([]),
  })
  .strict();
export type SkillPackage = z.infer<typeof skillPackage>;
export { connectorTargets, desktopConnectorTargets } from './connectorDistribution.js';
export { catalogOptions, type CatalogOptions } from './catalogOptions.js';

export * from './manifest.js';

export * from './registry.js';
export * from './marketSources.js';

export * from './discovery.js';
export * from './managementAuth.js';

export * from './resultPresentation.js';

export * from './sshAccess.js';
export * from './guardrails.js';
