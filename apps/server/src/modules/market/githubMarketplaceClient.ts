import { z } from 'zod';
import {
  connectionInput,
  registryServer,
  type ConnectionInput,
  type MarketSelection,
  type MarketServerSummary,
  type RegistryInputField,
  type RegistryServer,
} from '@platform/contracts';
import { AppError } from '../../shared/errors.js';
import { readResponseTextWithLimit } from '../../shared/ssrf.js';

const FETCH_TIMEOUT_MS = 20_000;
const DEFAULT_CACHE_TTL_MS = 300_000;
const PAGE_SIZE = 30;
const MAX_GITHUB_MARKET_BYTES = 10 * 1024 * 1024;

const marketplaceEntrySchema = z
  .object({
    name: z.string().min(1),
    source: z.string().min(1),
    displayName: z.string().optional(),
    description: z.string().optional(),
    version: z.string().optional(),
    category: z.string().optional(),
    keywords: z.array(z.string()).optional(),
    tags: z.array(z.string()).optional(),
  })
  .passthrough();

const marketplaceManifestSchema = z.object({
  name: z.string().optional(),
  metadata: z.object({ description: z.string().optional() }).optional(),
  plugins: z.array(z.unknown()),
});

const pluginJsonSchema = z
  .object({
    name: z.string().optional(),
    displayName: z.string().optional(),
    version: z.string().optional(),
    description: z.string().optional(),
    homepage: z.string().optional(),
    repository: z.union([z.string(), z.object({ url: z.string().optional() })]).optional(),
    mcpServers: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  })
  .passthrough();

export type ParsedGitHubRepo = {
  owner: string;
  repo: string;
  branch?: string;
  manifestPath?: string;
};

const SHORTHAND_REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

export function isGitHubMarketplaceInput(input: string): boolean {
  const trimmed = input.trim();
  if (SHORTHAND_REPO_RE.test(trimmed)) return true;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return host === 'github.com' || host === 'www.github.com' || host === 'raw.githubusercontent.com';
  } catch {
    return false;
  }
}

export function normalizeGitHubRepoUrl(input: string): string {
  const trimmed = input.trim();
  const short = SHORTHAND_REPO_RE.exec(trimmed);
  if (short) return `https://github.com/${short[1]}/${short[2]!.replace(/\.git$/i, '')}`;
  const parsed = parseGitHubMarketplaceUrl(trimmed);
  if (parsed.manifestPath && parsed.branch) {
    return `https://raw.githubusercontent.com/${parsed.owner}/${parsed.repo}/${parsed.branch}/${parsed.manifestPath}`;
  }
  return parsed.branch
    ? `https://github.com/${parsed.owner}/${parsed.repo}/tree/${parsed.branch}`
    : `https://github.com/${parsed.owner}/${parsed.repo}`;
}

export function parseGitHubMarketplaceUrl(input: string): ParsedGitHubRepo {
  const trimmed = input.trim();
  const short = SHORTHAND_REPO_RE.exec(trimmed);
  if (short) {
    return {
      owner: short[1]!,
      repo: short[2]!.replace(/\.git$/i, ''),
    };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new AppError('MARKET_GITHUB_URL', 'GitHub 插件市场地址格式无效');
  }
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split('/').filter(Boolean);
  if (host === 'github.com' || host === 'www.github.com') {
    if (segments.length < 2) {
      throw new AppError('MARKET_GITHUB_URL', '请提供完整的 GitHub 仓库地址（如 https://github.com/cursor/plugins）');
    }
    const owner = segments[0]!;
    const repo = segments[1]!.replace(/\.git$/i, '');
    const branch = segments[2] === 'tree' && segments[3] ? segments[3] : undefined;
    return { owner, repo, branch };
  }
  if (host === 'raw.githubusercontent.com') {
    if (segments.length < 4) {
      throw new AppError('MARKET_GITHUB_URL', 'GitHub Raw marketplace.json 地址不完整');
    }
    return {
      owner: segments[0]!,
      repo: segments[1]!,
      branch: segments[2]!,
      manifestPath: segments.slice(3).join('/'),
    };
  }
  throw new AppError(
    'MARKET_GITHUB_URL',
    'GitHub 插件仓库源仅支持 github.com 或 raw.githubusercontent.com 地址',
  );
}

function isSafeRelativePath(path: string): boolean {
  const clean = path.replace(/^\.\//, '');
  if (!clean || clean.startsWith('/') || clean.includes('://') || clean.includes('\\')) return false;
  return clean.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function safeHttpHref(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

type MarketplaceEntry = z.infer<typeof marketplaceEntrySchema>;

type NormalizedMcpServer = {
  serverKey: string;
  transport: 'http' | 'sse' | 'stdio';
  url?: string;
  command?: string;
  args: string[];
  env: Record<string, string>;
  headers: Record<string, string>;
  cwd?: string;
  fields: (RegistryInputField & { key: string })[];
};

export type GitHubPluginChoice = {
  distribution: 'package' | 'remote';
  index: number;
  label: string;
  unsupported?: string;
  fields: (RegistryInputField & { key: string })[];
  spec?: NormalizedMcpServer;
};

export type GitHubPluginDetail = {
  server: RegistryServer;
  choices: GitHubPluginChoice[];
};

const TEMPLATE_VAR_RE = /\$\{([A-Za-z0-9_.-]+)\}/g;
const SECRET_NAME_RE = /token|key|secret|pass|auth|bearer|credential/i;

function extractTemplateVars(
  texts: readonly string[],
  vars: Map<string, RegistryInputField & { key: string }>,
) {
  for (const text of texts) {
    for (const match of text.matchAll(TEMPLATE_VAR_RE)) {
      const name = match[1]!;
      const key = `var.${name}`;
      if (!vars.has(key)) {
        vars.set(key, {
          key,
          name,
          isRequired: true,
          isSecret: SECRET_NAME_RE.test(name),
          description: `替换配置中的 \${${name}}`,
        });
      }
    }
  }
}

function toStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    out[key] = typeof value === 'string' ? value : String(value);
  }
  return out;
}

function normalizeMcpEntry(serverKey: string, raw: unknown): NormalizedMcpServer | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const url = typeof obj.url === 'string' && obj.url.trim() ? obj.url.trim() : undefined;
  const command =
    typeof obj.command === 'string' && obj.command.trim() ? obj.command.trim() : undefined;
  const args = Array.isArray(obj.args) ? obj.args.map((item) => String(item)) : [];
  const env = toStringRecord(obj.env);
  const headers = toStringRecord(obj.headers);
  const cwd = typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : undefined;
  const rawType = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';

  let transport: 'http' | 'sse' | 'stdio';
  if (rawType === 'sse') transport = 'sse';
  else if (rawType === 'http' || rawType === 'streamable-http' || rawType === 'streamablehttp')
    transport = 'http';
  else if (rawType === 'stdio') transport = 'stdio';
  else if (command) transport = 'stdio';
  else if (url) transport = /\/sse(?:$|\?)/i.test(url) ? 'sse' : 'http';
  else return null;

  if (transport !== 'stdio' && !url) return null;
  if (transport === 'stdio' && !command) return null;

  const vars = new Map<string, RegistryInputField & { key: string }>();
  extractTemplateVars(
    [
      ...(url ? [url] : []),
      ...args,
      ...Object.values(headers),
      ...Object.values(env),
      ...(cwd ? [cwd] : []),
    ],
    vars,
  );

  // Also expose empty env/header keys as input fields so users can provide required credentials.
  for (const [k, v] of Object.entries(env)) {
    if (v === '' && !vars.has(`env.${k}`)) {
      vars.set(`env.${k}`, {
        key: `env.${k}`,
        name: k,
        isRequired: true,
        isSecret: SECRET_NAME_RE.test(k),
        description: `环境变量 ${k}`,
      });
    }
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v === '' && !vars.has(`header.${k}`)) {
      vars.set(`header.${k}`, {
        key: `header.${k}`,
        name: k,
        isRequired: true,
        isSecret: SECRET_NAME_RE.test(k),
        description: `HTTP 请求头 ${k}`,
      });
    }
  }

  return {
    serverKey,
    transport,
    url,
    command,
    args,
    env,
    headers,
    cwd,
    fields: [...vars.values()],
  };
}

function interpolateTemplate(text: string, values: MarketSelection['values']): string {
  return text.replace(TEMPLATE_VAR_RE, (_, name: string) => {
    const raw = values[`var.${name}`];
    const resolved = Array.isArray(raw) ? raw[0] : raw;
    if (!resolved) {
      throw new AppError('MARKET_PARAMETER_REQUIRED', `请填写参数 ${name}`);
    }
    return resolved;
  });
}

export function compileGitHubChoice(
  detail: GitHubPluginDetail,
  selection: MarketSelection,
): ConnectionInput {
  const choice = detail.choices.find(
    (item) => item.distribution === selection.distribution && item.index === selection.index,
  );
  if (!choice || !choice.spec) {
    throw new AppError('MARKET_DISTRIBUTION', '所选 GitHub 插件运行方式不存在或不可安装');
  }
  const spec = choice.spec;
  const secrets = choice.fields
    .filter((field) => field.isSecret)
    .flatMap((field) => {
      const value = selection.values[field.key];
      return value === undefined ? [] : Array.isArray(value) ? value : [value];
    })
    .filter(Boolean);

  if (spec.transport === 'stdio') {
    const args = spec.args.map((arg) => interpolateTemplate(arg, selection.values));
    const env = Object.fromEntries(
      Object.entries(spec.env).map(([k, v]) => {
        const direct = selection.values[`env.${k}`];
        const directStr = Array.isArray(direct) ? direct[0] : direct;
        return [k, directStr !== undefined ? directStr : interpolateTemplate(v, selection.values)];
      }),
    );
    const sensitiveArguments = args.flatMap((arg, index) =>
      secrets.some((secret) => arg.includes(secret)) ? [index] : [],
    );
    return connectionInput.parse({
      name: selection.name,
      adapter: selection.adapter,
      deviceId: selection.deviceId,
      transport: 'stdio',
      mode: 'managed',
      command: spec.command,
      args,
      sensitiveArguments,
      env,
      ...(spec.cwd ? { cwd: interpolateTemplate(spec.cwd, selection.values) } : {}),
    });
  }

  const url = interpolateTemplate(spec.url!, selection.values);
  const headers = Object.fromEntries(
    Object.entries(spec.headers).map(([k, v]) => {
      const direct = selection.values[`header.${k}`];
      const directStr = Array.isArray(direct) ? direct[0] : direct;
      return [k, directStr !== undefined ? directStr : interpolateTemplate(v, selection.values)];
    }),
  );
  return connectionInput.parse({
    name: selection.name,
    adapter: selection.adapter,
    deviceId: selection.deviceId,
    transport: spec.transport,
    mode: 'existing',
    url,
    headers,
  });
}

export class GitHubMarketplaceClient {
  private readonly repo: ParsedGitHubRepo;
  private readonly cacheTtlMs: number;
  private cachedManifest?: {
    branch: string;
    name?: string;
    description?: string;
    entries: MarketplaceEntry[];
    expiresAt: number;
  };

  constructor(
    private readonly deps: { fetch: typeof fetch; repoUrl: string; cacheTtlMs?: number },
  ) {
    this.repo = parseGitHubMarketplaceUrl(deps.repoUrl);
    this.cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  private rawUrl(branch: string, filePath: string): string {
    const cleanPath = filePath.replace(/^\/+/, '');
    return `https://raw.githubusercontent.com/${this.repo.owner}/${this.repo.repo}/${branch}/${cleanPath}`;
  }

  private async fetchJson(url: string): Promise<unknown | null> {
    let response: Response;
    try {
      response = await this.deps.fetch(url, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      throw new AppError(
        'MARKET_GITHUB_UNAVAILABLE',
        'GitHub 插件市场连接失败或超时；请检查网络后重试',
        502,
      );
    }
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new AppError(
        'MARKET_GITHUB_HTTP_ERROR',
        `GitHub 插件市场请求失败（HTTP ${response.status}）`,
        502,
      );
    }
    try {
      const text = await readResponseTextWithLimit(
        response,
        MAX_GITHUB_MARKET_BYTES,
        'GitHub 插件市场响应超过 10 MiB 限制',
      );
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }

  private async loadManifest(bypassCache = false): Promise<{
    branch: string;
    name?: string;
    description?: string;
    entries: MarketplaceEntry[];
  }> {
    if (
      !bypassCache &&
      this.cacheTtlMs > 0 &&
      this.cachedManifest &&
      Date.now() < this.cachedManifest.expiresAt
    ) {
      return {
        branch: this.cachedManifest.branch,
        name: this.cachedManifest.name,
        description: this.cachedManifest.description,
        entries: this.cachedManifest.entries,
      };
    }

    const candidates: { branch: string; path: string }[] = [];
    if (this.repo.branch && this.repo.manifestPath) {
      candidates.push({ branch: this.repo.branch, path: this.repo.manifestPath });
    } else {
      const branches = this.repo.branch ? [this.repo.branch] : ['main', 'master'];
      for (const branch of branches) {
        candidates.push({ branch, path: '.cursor-plugin/marketplace.json' });
        candidates.push({ branch, path: '.claude-plugin/marketplace.json' });
      }
    }

    let resolved: { branch: string; raw: unknown } | undefined;
    for (const candidate of candidates) {
      const data = await this.fetchJson(this.rawUrl(candidate.branch, candidate.path));
      if (data !== null) {
        resolved = { branch: candidate.branch, raw: data };
        break;
      }
    }
    if (!resolved) {
      throw new AppError(
        'MARKET_GITHUB_MANIFEST_NOT_FOUND',
        `未在仓库 ${this.repo.owner}/${this.repo.repo} 中找到 .cursor-plugin/marketplace.json 或 .claude-plugin/marketplace.json`,
        502,
      );
    }

    const parsed = marketplaceManifestSchema.safeParse(resolved.raw);
    if (!parsed.success) {
      throw new AppError('MARKET_GITHUB_MANIFEST_INVALID', 'GitHub marketplace.json 格式无效', 502);
    }

    const entries: MarketplaceEntry[] = [];
    for (const rawItem of parsed.data.plugins) {
      const item = marketplaceEntrySchema.safeParse(rawItem);
      if (item.success && isSafeRelativePath(item.data.source)) {
        entries.push(item.data);
      }
    }

    // Prioritize third-party MCP integrations first when browsing without a query.
    entries.sort((a, b) => {
      const aThird = a.source.startsWith('third_party/') ? 0 : 1;
      const bThird = b.source.startsWith('third_party/') ? 0 : 1;
      return aThird - bThird;
    });

    if (this.cacheTtlMs > 0) {
      this.cachedManifest = {
        branch: resolved.branch,
        name: parsed.data.name,
        description: parsed.data.metadata?.description,
        entries,
        expiresAt: Date.now() + this.cacheTtlMs,
      };
    }
    return {
      branch: resolved.branch,
      name: parsed.data.name,
      description: parsed.data.metadata?.description,
      entries,
    };
  }

  async probe() {
    const manifest = await this.loadManifest(true);
    return {
      name: manifest.name || `${this.repo.owner}/${this.repo.repo}`,
      description: manifest.description,
      count: manifest.entries.length,
      branch: manifest.branch,
    };
  }

  async search(input: { search?: string; cursor?: string; bypassCache?: boolean }) {
    const { branch, entries } = await this.loadManifest(Boolean(input.bypassCache));
    const query = (input.search ?? '').trim().toLowerCase();
    const matched = query
      ? entries.filter((entry) =>
          [
            entry.name,
            entry.displayName,
            entry.description,
            entry.source,
            entry.category,
            ...(entry.keywords ?? []),
            ...(entry.tags ?? []),
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
            .includes(query),
        )
      : entries;

    const offset = Math.max(0, Number.parseInt(input.cursor ?? '0', 10) || 0);
    const slice = matched.slice(offset, offset + PAGE_SIZE);
    const nextCursor = offset + PAGE_SIZE < matched.length ? String(offset + PAGE_SIZE) : undefined;

    return {
      servers: slice.map((entry) => {
        const cleanSource = entry.source.replace(/^\.\//, '');
        const server = registryServer.parse({
          name: entry.name,
          title: entry.displayName ?? entry.name,
          version: entry.version ?? branch,
          description: entry.description ?? '',
          repository: {
            url: `https://github.com/${this.repo.owner}/${this.repo.repo}/tree/${branch}/${cleanSource}`,
            source: 'github',
          },
        });
        const summary: MarketServerSummary = {
          installable: true,
          remoteCount: 0,
          packageTypes: [],
          unsupportedCount: 0,
          packageOnly: false,
          githubPlugin: true,
        };
        return { server, summary };
      }),
      metadata: {
        count: matched.length,
        ...(nextCursor ? { nextCursor } : {}),
      },
    };
  }

  async versions(name: string) {
    const { branch, entries } = await this.loadManifest();
    const entry = entries.find((item) => item.name === name);
    if (!entry) throw new AppError('MARKET_NOT_FOUND', `未在 GitHub 市场找到插件：${name}`, 404);
    const server = registryServer.parse({
      name: entry.name,
      title: entry.displayName ?? entry.name,
      version: entry.version ?? branch,
      description: entry.description ?? '',
    });
    return { servers: [{ server }], metadata: {} };
  }

  // Always fetch live plugin.json / mcp.json so previewHash verifies current upstream content.
  async detail(name: string): Promise<GitHubPluginDetail> {
    const { branch, entries } = await this.loadManifest(true);
    const entry = entries.find((item) => item.name === name);
    if (!entry) throw new AppError('MARKET_NOT_FOUND', `未在 GitHub 市场找到插件：${name}`, 404);
    const cleanSource = entry.source.replace(/^\.\//, '');

    const [cursorPluginRaw, claudePluginRaw, mcpRaw, dotMcpRaw] = await Promise.all([
      this.fetchJson(this.rawUrl(branch, `${cleanSource}/.cursor-plugin/plugin.json`)),
      this.fetchJson(this.rawUrl(branch, `${cleanSource}/.claude-plugin/plugin.json`)),
      this.fetchJson(this.rawUrl(branch, `${cleanSource}/mcp.json`)),
      this.fetchJson(this.rawUrl(branch, `${cleanSource}/.mcp.json`)),
    ]);

    const pluginMeta = pluginJsonSchema.safeParse(cursorPluginRaw ?? claudePluginRaw);
    const meta = pluginMeta.success ? pluginMeta.data : undefined;

    let mcpServersObj: Record<string, unknown> | undefined;
    if (meta?.mcpServers && typeof meta.mcpServers === 'object' && !Array.isArray(meta.mcpServers)) {
      mcpServersObj = meta.mcpServers;
    } else {
      let rawMcpDoc = mcpRaw ?? dotMcpRaw;
      if (!rawMcpDoc && typeof meta?.mcpServers === 'string' && isSafeRelativePath(meta.mcpServers)) {
        const rel = meta.mcpServers.replace(/^\.\//, '');
        rawMcpDoc = await this.fetchJson(this.rawUrl(branch, `${cleanSource}/${rel}`));
      }
      if (rawMcpDoc && typeof rawMcpDoc === 'object' && !Array.isArray(rawMcpDoc)) {
        const doc = rawMcpDoc as Record<string, unknown>;
        if (doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)) {
          mcpServersObj = doc.mcpServers as Record<string, unknown>;
        } else if (doc.url || doc.command) {
          mcpServersObj = { [entry.name]: doc };
        }
      }
    }

    const choices: GitHubPluginChoice[] = [];
    let packageIndex = 0;
    let remoteIndex = 0;
    if (mcpServersObj) {
      for (const [serverKey, rawCfg] of Object.entries(mcpServersObj)) {
        const spec = normalizeMcpEntry(serverKey, rawCfg);
        if (!spec) continue;
        if (spec.transport === 'stdio') {
          choices.push({
            distribution: 'package',
            index: packageIndex++,
            label: `stdio · ${[spec.command, ...spec.args].filter(Boolean).join(' ')}`,
            fields: spec.fields,
            spec,
          });
        } else {
          choices.push({
            distribution: 'remote',
            index: remoteIndex++,
            label: `${spec.transport} · ${spec.url}`,
            fields: spec.fields,
            spec,
          });
        }
      }
    }

    const repoHref = `https://github.com/${this.repo.owner}/${this.repo.repo}/tree/${branch}/${cleanSource}`;
    const server = registryServer.parse({
      name: entry.name,
      title: meta?.displayName ?? entry.displayName ?? entry.name,
      version: meta?.version ?? entry.version ?? branch,
      description: meta?.description ?? entry.description ?? '',
      websiteUrl: safeHttpHref(meta?.homepage),
      repository: {
        url: repoHref,
        source: 'github',
      },
    });

    return { server, choices };
  }
}
