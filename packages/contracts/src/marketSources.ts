import { z } from 'zod';

const marketHttpUrl = z
  .url()
  .refine((v) => {
    try {
      const parsed = new URL(v);
      return (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !parsed.username &&
        !parsed.password
      );
    } catch {
      return false;
    }
  }, '必须是无内嵌凭证的 HTTP(S) 链接');

export const marketSourceKind = z.enum(['registry', 'github-marketplace', 'directory']);
export type MarketSourceKind = z.infer<typeof marketSourceKind>;

export const marketSource = z
  .object({
    id: z
      .string()
      .trim()
      .min(1, '来源标识不能为空')
      .max(64, '来源标识过长')
      .regex(/^[a-z0-9][a-z0-9._-]*$/, '来源标识仅支持小写字母、数字、点、横线和下划线'),
    name: z.string().trim().min(1, '市场名称不能为空').max(80, '市场名称过长'),
    kind: marketSourceKind,
    url: marketHttpUrl,
    description: z.string().trim().max(240).optional(),
    builtin: z.boolean().optional(),
  })
  .strict();

export type MarketSource = z.infer<typeof marketSource>;

export const marketSourcesInput = z
  .object({
    sources: z.array(marketSource).min(1, '至少保留一个市场源').max(30, '最多配置 30 个市场源'),
  })
  .strict()
  .superRefine((val, ctx) => {
    const seen = new Set<string>();
    for (const item of val.sources) {
      if (seen.has(item.id)) {
        ctx.addIssue({ code: 'custom', message: `市场源标识重复：${item.id}` });
        return;
      }
      seen.add(item.id);
    }
    if (!val.sources.some((item) => item.kind === 'registry' || item.kind === 'github-marketplace')) {
      ctx.addIssue({
        code: 'custom',
        message: '至少需要保留一个在线搜索源（Registry API 或 GitHub 插件仓库）',
      });
    }
  });

export const DEFAULT_MARKET_SOURCES: readonly MarketSource[] = [
  {
    id: 'official',
    name: '官方 MCP Registry',
    kind: 'registry',
    url: 'https://registry.modelcontextprotocol.io/v0.1/',
    description: 'Model Context Protocol 官方在线服务目录（v0.1 API）',
    builtin: true,
  },
  {
    id: 'cursor-plugins',
    name: 'Cursor 官方插件市场（GitHub）',
    kind: 'github-marketplace',
    url: 'https://github.com/cursor/plugins',
    description: '直连 github.com/cursor/plugins（340+ 官方与第三方 MCP 插件），支持站内搜索与一键安装。',
    builtin: true,
  },
  {
    id: 'cursor-directory',
    name: 'Cursor MCP 市场（cursor.directory）',
    kind: 'directory',
    url: 'https://cursor.directory/mcp',
    description: 'Cursor 社区 MCP 市场；复制安装链接或配置 JSON 即可在本页一键导入。',
    builtin: true,
  },
  {
    id: 'cursor-docs-mcp',
    name: 'Cursor 官方 MCP 目录',
    kind: 'directory',
    url: 'https://cursor.com/docs/context/mcp/directory',
    description: 'Cursor 官方精选 MCP 工具列表，右键复制「Add to Cursor」链接即可导入。',
    builtin: true,
  },
  {
    id: 'mcp-so',
    name: 'MCP.so 市场',
    kind: 'directory',
    url: 'https://mcp.so',
    description: '社区 MCP 导航市场，支持复制 mcp.json 或 Cursor 链接一键导入。',
    builtin: true,
  },
];

export type ParsedCursorServer = {
  name: string;
  transport: 'http' | 'sse' | 'stdio';
  url?: string;
  command?: string;
  args: string[];
  env: Record<string, string>;
  headers: Record<string, string>;
  cwd?: string;
  warnings: string[];
};

function decodeBase64Utf8(encoded: string): string {
  const normalized = encoded.trim().replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }
  return Buffer.from(padded, 'base64').toString('utf8');
}

function toStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    result[key] = typeof value === 'string' ? value : String(value);
  }
  return result;
}

function normalizeServerBlock(name: string, raw: unknown): ParsedCursorServer {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`服务「${name}」的配置不是合法 JSON 对象`);
  }
  const obj = raw as Record<string, unknown>;
  const url = typeof obj.url === 'string' && obj.url.trim() ? obj.url.trim() : undefined;
  const command =
    typeof obj.command === 'string' && obj.command.trim() ? obj.command.trim() : undefined;
  const args = Array.isArray(obj.args) ? obj.args.map((item) => String(item)) : [];
  const env = toStringRecord(obj.env);
  const headers = toStringRecord(obj.headers);
  const cwd = typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : undefined;
  const declaredType = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';
  const warnings: string[] = [];

  let transport: 'http' | 'sse' | 'stdio';
  if (declaredType === 'sse') {
    transport = 'sse';
  } else if (declaredType === 'http' || declaredType === 'streamable-http' || declaredType === 'streamablehttp') {
    transport = 'http';
  } else if (declaredType === 'stdio') {
    transport = 'stdio';
  } else if (command) {
    transport = 'stdio';
  } else if (url) {
    transport = /\/sse(?:$|\?)/i.test(url) ? 'sse' : 'http';
  } else {
    throw new Error(`服务「${name}」缺少 url 或 command 字段`);
  }

  if (transport !== 'stdio' && !url) {
    throw new Error(`远程服务「${name}」缺少 url 地址`);
  }
  if (transport === 'stdio' && !command) {
    throw new Error(`本地 stdio 服务「${name}」缺少 command 命令`);
  }

  const placeholderRe = /(?:YOUR_|<[^>]+>|\$\{[^}]+\}|REPLACE_ME|TODO)/i;
  for (const [k, v] of Object.entries(env)) {
    if (placeholderRe.test(v)) warnings.push(`环境变量 ${k} 疑似占位符，请替换为真实值`);
  }
  for (const [k, v] of Object.entries(headers)) {
    if (placeholderRe.test(v)) warnings.push(`请求头 ${k} 疑似占位符，请替换为真实值`);
  }
  if (url && placeholderRe.test(url)) {
    warnings.push('服务地址中包含占位符，请替换为真实地址');
  }

  return {
    name: name.trim() || 'Cursor MCP 服务',
    transport,
    url,
    command,
    args,
    env,
    headers,
    cwd,
    warnings,
  };
}

/**
 * Parses a Cursor MCP deeplink (`cursor://anysphere.cursor-deeplink/mcp/install?...`),
 * a Cursor web install link (`https://cursor.com/.../install-mcp?...`),
 * or a standard `mcp.json` / single-server JSON configuration snippet.
 */
export function parseCursorMcpInput(rawInput: string): ParsedCursorServer[] {
  const trimmed = rawInput.trim();
  if (!trimmed) throw new Error('请粘贴 Cursor 安装链接或 mcp.json 配置');

  if (/^cursor:\/\//i.test(trimmed) || /^https?:\/\/[^/\s]*cursor\.com\/.*install-mcp/i.test(trimmed)) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new Error('Cursor 链接格式无效，请检查是否复制完整');
    }
    const configParam = parsedUrl.searchParams.get('config');
    if (!configParam) {
      throw new Error('该 Cursor 链接缺少 config 参数，请右键复制「Add to Cursor」安装按钮链接');
    }
    const serverName = parsedUrl.searchParams.get('name')?.trim() || 'Cursor MCP 服务';
    let decodedJson: string;
    try {
      decodedJson = decodeBase64Utf8(configParam);
    } catch {
      throw new Error('Cursor 链接中的 config Base64 解码失败，请确认链接完整未被截断');
    }
    let configObj: unknown;
    try {
      configObj = JSON.parse(decodedJson);
    } catch {
      throw new Error('Cursor 链接解码后的配置不是合法 JSON');
    }
    return [normalizeServerBlock(serverName, configObj)];
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch {
    throw new Error(
      '无法识别该输入：请粘贴 cursor:// 安装链接、cursor.com/install-mcp 链接，或合法的 mcp.json 配置',
    );
  }

  if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    throw new Error('配置 JSON 必须是对象');
  }
  const obj = parsedJson as Record<string, unknown>;
  if (obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)) {
    const entries = Object.entries(obj.mcpServers as Record<string, unknown>);
    if (!entries.length) throw new Error('mcpServers 中没有定义任何服务');
    return entries.map(([name, cfg]) => normalizeServerBlock(name, cfg));
  }
  if (obj.url || obj.command) {
    const inferredName =
      typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : 'Cursor MCP 服务';
    return [normalizeServerBlock(inferredName, obj)];
  }
  throw new Error('JSON 中未找到 mcpServers、url 或 command 字段');
}
