import { z } from 'zod';
import { connectionInput, type ConnectionInput, type ImportPreview } from '@platform/contracts';
import type { ConnectionService } from './connectionService.js';
import { AppError } from '../../shared/errors.js';

const serverEntry = z
  .object({
    url: z.string().optional(),
    serverUrl: z.string().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    cwd: z.string().optional(),
    type: z.string().optional(),
    disabled: z.boolean().optional(),
    enabled: z.boolean().optional(),
  })
  .passthrough();

const imported = z
  .object({
    mcpServers: z.record(z.string(), serverEntry).optional(),
    servers: z.record(z.string(), serverEntry).optional(),
    deviceId: z.uuid().optional(),
    stdioTarget: z.enum(['device', 'direct']).optional(),
    selectedNames: z.array(z.string().min(1)).optional(),
  })
  .strict();

const mappedFields = new Set([
  'url',
  'serverUrl',
  'command',
  'args',
  'env',
  'headers',
  'cwd',
  'type',
  'disabled',
  'enabled',
]);

const transportTypes = new Map<string, ConnectionInput['transport']>([
  ['stdio', 'stdio'],
  ['sse', 'sse'],
  ['streamable-http', 'http'],
  ['streamablehttp', 'http'],
  ['streamable_http', 'http'],
  ['http', 'http'],
]);

function normalizeImportEnvelope(input: unknown): {
  mcpServers: Record<string, z.infer<typeof serverEntry>>;
  deviceId?: string;
  stdioTarget?: 'device' | 'direct';
  selectedNames?: string[];
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    const parsed = imported.extend({ mcpServers: z.record(z.string(), serverEntry) }).parse(input);
    return {
      mcpServers: parsed.mcpServers,
      deviceId: parsed.deviceId,
      stdioTarget: parsed.stdioTarget,
      selectedNames: parsed.selectedNames,
    };
  }
  const obj = input as Record<string, unknown>;
  if ('mcpServers' in obj || 'servers' in obj) {
    const parsed = imported.parse(obj);
    const entries = parsed.mcpServers ?? parsed.servers;
    if (!entries || Object.keys(entries).length === 0) {
      throw new AppError('IMPORT_EMPTY', '配置中没有可导入的 MCP 服务条目');
    }
    return {
      mcpServers: entries,
      deviceId: parsed.deviceId,
      stdioTarget: parsed.stdioTarget,
      selectedNames: parsed.selectedNames,
    };
  }
  // Support bare `{ "github": { "command": "npx", ... } }` maps as a convenience.
  const { deviceId, stdioTarget, selectedNames, ...rest } = obj;
  const candidateKeys = Object.keys(rest);
  const looksLikeServerMap =
    candidateKeys.length > 0 &&
    candidateKeys.every((k) => {
      const val = rest[k];
      if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
      const rec = val as Record<string, unknown>;
      return (
        typeof rec.url === 'string' ||
        typeof rec.serverUrl === 'string' ||
        typeof rec.command === 'string' ||
        typeof rec.type === 'string'
      );
    });
  if (looksLikeServerMap) {
    const parsed = imported.parse({
      mcpServers: rest,
      ...(deviceId !== undefined ? { deviceId } : {}),
      ...(stdioTarget !== undefined ? { stdioTarget } : {}),
      ...(selectedNames !== undefined ? { selectedNames } : {}),
    });
    return {
      mcpServers: parsed.mcpServers!,
      deviceId: parsed.deviceId,
      stdioTarget: parsed.stdioTarget,
      selectedNames: parsed.selectedNames,
    };
  }
  return {
    mcpServers: imported.extend({ mcpServers: z.record(z.string(), serverEntry) }).parse(obj)
      .mcpServers,
    deviceId: undefined,
    stdioTarget: undefined,
    selectedNames: undefined,
  };
}

function declaration(
  name: string,
  server: z.infer<typeof serverEntry>,
  options: { deviceId?: string; stdioTarget?: 'device' | 'direct' },
): ImportPreview {
  const normalizedType = server.type?.trim().toLowerCase();
  const resolvedUrl = server.url ?? server.serverUrl;
  const transport =
    normalizedType !== undefined
      ? transportTypes.get(normalizedType)
      : server.command
        ? 'stdio'
        : 'http';
  const isStdio = transport === 'stdio';
  const useDirectStdio = isStdio && !options.deviceId && options.stdioTarget === 'direct';
  const device = isStdio && !useDirectStdio;
  const config = {
    name,
    adapter: device ? 'device' : 'direct',
    deviceId: device ? options.deviceId : undefined,
    transport,
    mode: isStdio ? 'managed' : 'existing',
    url: resolvedUrl,
    command: server.command,
    args: server.args ?? [],
    env: server.env ?? {},
    headers: server.headers ?? {},
    cwd: server.cwd,
  };
  const needsDevice = device && !options.deviceId;
  const checked = connectionInput.safeParse(config);
  const errors = checked.success ? [] : checked.error.issues.map((issue) => issue.message);
  if (!transport) errors.push(`不支持导入传输类型 ${server.type}；OpenAPI 等适配器需单独迁移`);
  const disabled = server.disabled === true || server.enabled === false;
  const warnings = Object.keys(server)
    .filter((field) => !mappedFields.has(field))
    .map((field) => ({
      field,
      message:
        field === 'oauth'
          ? 'OAuth 配置与凭证不会迁移，请在新连接中重新配置并授权'
          : `字段 ${field} 尚未映射，导入后不会生效，请核对原配置`,
    }));
  if (disabled) {
    warnings.push({
      field: 'disabled',
      message: '该服务在原配置中标记为禁用，可取消勾选跳过导入',
    });
  }
  return {
    name,
    config,
    needsDevice,
    disabled,
    warnings,
    errors,
    authorization: '不会迁移 OAuth 凭证，受保护连接需重新授权',
  };
}

export function previewImport(input: unknown) {
  const value = normalizeImportEnvelope(input);
  const selectedSet = value.selectedNames ? new Set(value.selectedNames) : undefined;
  return Object.entries(value.mcpServers)
    .filter(([name]) => !selectedSet || selectedSet.has(name))
    .map(([name, server]) =>
      declaration(name, server, { deviceId: value.deviceId, stdioTarget: value.stdioTarget }),
    );
}

export async function previewOwnedImport(
  service: ConnectionService,
  ownerId: string,
  input: unknown,
) {
  const preview = previewImport(input);
  const existing = await service.list(ownerId);
  const existingNames = new Set(existing.map((item) => item.name.trim().toLowerCase()));
  for (const row of preview) {
    if (existingNames.has(row.name.trim().toLowerCase())) {
      row.conflict = true;
      row.warnings.push({
        field: 'name',
        message: `当前账号下已存在同名连接「${row.name}」，可取消勾选跳过或在导入后区分名称`,
      });
    }
  }
  await Promise.all(
    preview
      .filter((row) => !row.errors.length)
      .map(async (row) => {
        try {
          await service.validate(ownerId, row.config);
        } catch (error) {
          if (error instanceof AppError && ['HOST_STDIO_DISABLED', 'ADMIN_REQUIRED'].includes(error.code)) {
            row.errors.push(error.message);
            return;
          }
          throw error;
        }
      }),
  );
  return preview;
}

export async function applyImport(service: ConnectionService, ownerId: string, input: unknown) {
  const preview = await previewOwnedImport(service, ownerId, input);
  if (!preview.length) throw new AppError('IMPORT_EMPTY', '请至少选择 1 个有效连接进行导入');
  const errors = preview.flatMap((row) => row.errors.map((message) => `${row.name}: ${message}`));
  if (errors.length) throw new AppError('IMPORT_INVALID', errors.join('; '));
  return service.createMany(
    ownerId,
    preview.map((row) => row.config),
  );
}

export type McpJsonExportResult = {
  mcpServers: Record<string, Record<string, unknown>>;
  exportedCount: number;
  skipped: { name: string; reason: string }[];
  notes: string[];
};

const REDACTED_PLACEHOLDER = '<REDACTED>';

export async function exportMcpJson(
  service: ConnectionService,
  ownerId: string,
): Promise<McpJsonExportResult> {
  const items = await service.listForMcpExport(ownerId);
  const mcpServers: Record<string, Record<string, unknown>> = {};
  const skipped: { name: string; reason: string }[] = [];
  const notes: string[] = [];
  const usedNames = new Set<string>();

  const uniqueKey = (raw: string) => {
    const base = raw.trim() || 'mcp-server';
    if (!usedNames.has(base)) {
      usedNames.add(base);
      return base;
    }
    let idx = 2;
    while (usedNames.has(`${base} (${idx})`)) idx += 1;
    const candidate = `${base} (${idx})`;
    usedNames.add(candidate);
    return candidate;
  };

  let hadRedactedSecrets = false;
  let hadStrippedQuery = false;

  for (const item of items) {
    if (item.source === 'library') {
      skipped.push({ name: item.name, reason: '平台内置提示词/资源库，不属于外部 MCP 服务' });
      continue;
    }
    if (item.source === 'openapi') {
      skipped.push({ name: item.name, reason: 'OpenAPI 转 MCP 仅由平台运行时提供，无法直接导出为标准 mcp.json' });
      continue;
    }
    if (item.source === 'sftp') {
      skipped.push({ name: item.name, reason: '内置 SFTP MCP 仅由平台运行时提供，无法直接导出为标准 mcp.json' });
      continue;
    }
    if (item.transport === 'ssh-stdio') {
      skipped.push({ name: item.name, reason: 'SSH Stdio 依赖平台 SSH 隧道，无法直接导出为标准 mcp.json' });
      continue;
    }

    if (item.transport === 'http' || item.transport === 'sse') {
      if (!item.url) {
        skipped.push({ name: item.name, reason: '缺少远程 URL（可能是仅绑定本机设备的资源）' });
        continue;
      }
      const entry: Record<string, unknown> = {
        url: item.url,
        type: item.transport === 'sse' ? 'sse' : 'streamable-http',
      };
      if (item.headerKeys.length > 0) {
        entry.headers = Object.fromEntries(item.headerKeys.map((k) => [k, REDACTED_PLACEHOLDER]));
        hadRedactedSecrets = true;
      }
      if (item.urlHasQuery) hadStrippedQuery = true;
      mcpServers[uniqueKey(item.name)] = entry;
      continue;
    }

    if (item.transport === 'stdio') {
      if (!item.command) {
        skipped.push({ name: item.name, reason: '缺少本地启动命令（设备本机托管资源请通过连接器配置同步）' });
        continue;
      }
      const entry: Record<string, unknown> = { command: item.command };
      if (item.args.length > 0) entry.args = item.args;
      if (item.cwd) entry.cwd = item.cwd;
      if (item.envKeys.length > 0) {
        entry.env = Object.fromEntries(item.envKeys.map((k) => [k, REDACTED_PLACEHOLDER]));
        hadRedactedSecrets = true;
      }
      mcpServers[uniqueKey(item.name)] = entry;
      continue;
    }

    skipped.push({ name: item.name, reason: `暂不支持导出传输类型 ${item.transport}` });
  }

  if (hadRedactedSecrets) {
    notes.push('出于安全要求，所有环境变量与请求头值均已替换为 <REDACTED> 占位符，导入目标客户端前请重新填入密钥。');
  }
  if (hadStrippedQuery) {
    notes.push('部分连接 URL 含查询参数（可能带 Token），导出时已自动剥离查询串。');
  }
  notes.push('OAuth 凭证与平台权限配置不会随 mcp.json 导出。');

  return {
    mcpServers,
    exportedCount: Object.keys(mcpServers).length,
    skipped,
    notes,
  };
}
