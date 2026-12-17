import {
  DEFAULT_MARKET_SOURCES,
  marketSelection,
  marketSourceAddInput,
  type ConnectionInput,
  type MarketServerSummary,
  type MarketSource,
  type RegistryServer,
} from '@platform/contracts';
import type { ConnectionService } from '../mcp/connectionService.js';
import { OFFICIAL_REGISTRY, RegistryClient } from './registryClient.js';
import {
  GitHubMarketplaceClient,
  compileGitHubChoice,
  isGitHubMarketplaceInput,
  normalizeGitHubRepoUrl,
  parseGitHubMarketplaceUrl,
} from './githubMarketplaceClient.js';
import type { MarketSourcesService } from './marketSourcesService.js';
import { compileRegistry, distributionFields, packageSupport } from './compiler.js';
import { fingerprint } from '../configuration/values.js';
import { AppError } from '../../shared/errors.js';
import { assertSafeOutboundUrl } from '../../shared/ssrf.js';

export function summarizeRegistryServer(server: RegistryServer): MarketServerSummary {
  let remoteCount = 0;
  let unsupportedCount = 0;
  const packageTypes = new Set<string>();
  for (const remote of server.remotes) {
    if (['streamable-http', 'sse'].includes(remote.type) && remote.url) remoteCount += 1;
    else unsupportedCount += 1;
  }
  for (const pkg of server.packages) {
    if (!packageSupport(pkg)) packageTypes.add(pkg.registryType);
    else unsupportedCount += 1;
  }
  const supportedPackages = packageTypes.size;
  return {
    installable: remoteCount > 0 || supportedPackages > 0,
    remoteCount,
    packageTypes: [...packageTypes],
    unsupportedCount,
    packageOnly: remoteCount === 0 && supportedPackages > 0,
  };
}

export class MarketService {
  private readonly clients = new Map<string, RegistryClient>();
  private readonly githubClients = new Map<string, GitHubMarketplaceClient>();

  constructor(
    private readonly deps: {
      registry: RegistryClient;
      connections: ConnectionService;
      sources?: MarketSourcesService;
      fetch?: typeof fetch;
      registryFetch?: typeof fetch;
      prepare?: (config: ConnectionInput) => Promise<ConnectionInput>;
      source?: (ownerId: string, config: ConnectionInput) => Promise<unknown>;
    },
  ) {}

  private async resolveClient(
    sourceId?: string,
  ): Promise<
    | { kind: 'registry'; client: RegistryClient }
    | { kind: 'github-marketplace'; client: GitHubMarketplaceClient }
  > {
    if (!this.deps.sources) return { kind: 'registry', client: this.deps.registry };
    const source = await this.deps.sources.resolveSearchSource(sourceId);
    if (source.kind === 'github-marketplace') {
      let client = this.githubClients.get(source.url);
      if (!client) {
        client = new GitHubMarketplaceClient({
          fetch: this.deps.fetch ?? fetch,
          repoUrl: source.url,
        });
        this.githubClients.set(source.url, client);
      }
      return { kind: 'github-marketplace', client };
    }
    if (source.url === OFFICIAL_REGISTRY) return { kind: 'registry', client: this.deps.registry };
    let client = this.clients.get(source.url);
    if (!client) {
      client = new RegistryClient({
        fetch: this.deps.registryFetch ?? this.deps.fetch ?? fetch,
        baseUrl: source.url,
        enforceSsrf: true,
      });
      this.clients.set(source.url, client);
    }
    return { kind: 'registry', client };
  }

  async listSources(): Promise<MarketSource[]> {
    if (!this.deps.sources) return DEFAULT_MARKET_SOURCES.map((item) => ({ ...item }));
    return this.deps.sources.list();
  }

  async saveSources(actorId: string, input: unknown): Promise<MarketSource[]> {
    if (!this.deps.sources)
      throw new AppError('MARKET_SOURCES_UNAVAILABLE', '当前环境未启用市场源配置存储', 501);
    return this.deps.sources.save(actorId, input);
  }

  async resetSources(actorId: string): Promise<MarketSource[]> {
    if (!this.deps.sources)
      throw new AppError('MARKET_SOURCES_UNAVAILABLE', '当前环境未启用市场源配置存储', 501);
    return this.deps.sources.reset(actorId);
  }

  async addSource(actorId: string, rawInput: unknown) {
    if (!this.deps.sources)
      throw new AppError('MARKET_SOURCES_UNAVAILABLE', '当前环境未启用市场源配置存储', 501);
    await this.deps.sources.assertAdmin(actorId);
    const { input, name } = marketSourceAddInput.parse(rawInput);
    const existing = await this.deps.sources.list();
    const makeId = (seed: string) => {
      const base =
        seed
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 36) || 'market-source';
      if (!existing.some((item) => item.id === base)) return base;
      let idx = 2;
      while (existing.some((item) => item.id === `${base}-${idx}`)) idx += 1;
      return `${base}-${idx}`;
    };

    if (isGitHubMarketplaceInput(input)) {
      const repoUrl = normalizeGitHubRepoUrl(input);
      if (existing.some((item) => item.url.replace(/\/$/, '') === repoUrl.replace(/\/$/, ''))) {
        throw new AppError('MARKET_SOURCE_EXISTS', '该 GitHub 仓库已在市场源列表中', 409);
      }
      const parsedRepo = parseGitHubMarketplaceUrl(repoUrl);
      const client = new GitHubMarketplaceClient({
        fetch: this.deps.fetch ?? fetch,
        repoUrl,
      });
      const meta = await client.probe();
      const source: MarketSource = {
        id: makeId(`${parsedRepo.owner}-${parsedRepo.repo}`),
        name: name?.trim() || meta.name || `${parsedRepo.owner}/${parsedRepo.repo}`,
        kind: 'github-marketplace',
        url: repoUrl,
        ...(meta.description ? { description: meta.description.slice(0, 240) } : {}),
      };
      const sources = await this.deps.sources.save(actorId, { sources: [...existing, source] });
      this.githubClients.set(repoUrl, client);
      return { source, sources, count: meta.count };
    }

    let parsedUrl: URL;
    try {
      parsedUrl = await assertSafeOutboundUrl(input, {
        allowPrivate: process.env.ALLOW_PRIVATE_MARKET_SOURCES === 'true',
      });
    } catch (error) {
      throw new AppError(
        'MARKET_SOURCE_INVALID',
        error instanceof Error
          ? `市场源地址被拒绝：${error.message}`
          : '请输入有效的 GitHub 仓库（如 cursor/plugins）或 https:// 开头的 MCP Registry 地址',
      );
    }
    const normalizedUrl = parsedUrl.href.endsWith('/') ? parsedUrl.href : `${parsedUrl.href}/`;
    if (existing.some((item) => item.url.replace(/\/$/, '') === normalizedUrl.replace(/\/$/, ''))) {
      throw new AppError('MARKET_SOURCE_EXISTS', '该 Registry 地址已在市场源列表中', 409);
    }
    const client = new RegistryClient({
      fetch: this.deps.registryFetch ?? this.deps.fetch ?? fetch,
      baseUrl: normalizedUrl,
      enforceSsrf: true,
    });
    const probePage = await client.search({ bypassCache: true });
    const source: MarketSource = {
      id: makeId(parsedUrl.hostname),
      name: name?.trim() || parsedUrl.hostname,
      kind: 'registry',
      url: normalizedUrl,
      description: `自定义 MCP Registry 源（${parsedUrl.hostname}）`,
    };
    const sources = await this.deps.sources.save(actorId, { sources: [...existing, source] });
    this.clients.set(normalizedUrl, client);
    return { source, sources, count: probePage.servers.length };
  }

  async search(input: { search?: string; cursor?: string; sourceId?: string; refresh?: boolean }) {
    const resolved = await this.resolveClient(input.sourceId);
    if (resolved.kind === 'github-marketplace') {
      return resolved.client.search({
        search: input.search,
        cursor: input.cursor,
        bypassCache: input.refresh,
      });
    }
    const page = await resolved.client.search({
      search: input.search,
      cursor: input.cursor,
      bypassCache: input.refresh,
    });
    return {
      ...page,
      servers: page.servers.map((entry) => ({
        ...entry,
        summary: summarizeRegistryServer(entry.server),
      })),
    };
  }
  async versions(name: string, sourceId?: string) {
    const resolved = await this.resolveClient(sourceId);
    return resolved.client.versions(name);
  }
  async detail(name: string, version: string, sourceId?: string) {
    const resolved = await this.resolveClient(sourceId);
    if (resolved.kind === 'github-marketplace') {
      const result = await resolved.client.detail(name);
      return {
        server: result.server,
        choices: result.choices.map(({ spec: _spec, ...choice }) => choice),
      };
    }
    const record = await resolved.client.detail(name, version);
    return {
      ...record,
      choices: [
        ...record.server.packages.map((pkg, index) => ({
          distribution: 'package' as const,
          index,
          label: `${pkg.registryType} · ${pkg.identifier} · ${pkg.version ?? '未固定版本'}`,
          unsupported: packageSupport(pkg),
          fields: distributionFields(record.server, { distribution: 'package', index }),
        })),
        ...record.server.remotes.map((remote, index) => ({
          distribution: 'remote' as const,
          index,
          label: `${remote.type} · ${remote.url}`,
          unsupported: ['streamable-http', 'sse'].includes(remote.type)
            ? undefined
            : '不支持的远程传输',
          fields: distributionFields(record.server, { distribution: 'remote', index }),
        })),
      ],
    };
  }
  private async resolve(ownerId: string, input: unknown) {
    const selected = marketSelection.parse(input);
    const resolved = await this.resolveClient(selected.sourceId);
    if (resolved.kind === 'github-marketplace') {
      const ghDetail = await resolved.client.detail(selected.serverName);
      const original = compileGitHubChoice(ghDetail, selected);
      await this.deps.connections.validate(ownerId, original);
      const config = this.deps.prepare ? await this.deps.prepare(original) : original;
      const installationSource = await this.deps.source?.(ownerId, original);
      return {
        config,
        original,
        selected,
        installationSource,
        hash: fingerprint({ server: ghDetail.server, config, installationSource }),
      };
    }
    const record = await resolved.client.detail(selected.serverName, selected.version);
    const original = compileRegistry(record.server, selected);
    await this.deps.connections.validate(ownerId, original);
    const config = this.deps.prepare ? await this.deps.prepare(original) : original;
    const installationSource = await this.deps.source?.(ownerId, original);
    return {
      config,
      original,
      selected,
      installationSource,
      hash: fingerprint({ server: record.server, config, installationSource }),
    };
  }
  async preview(ownerId: string, input: unknown) {
    const resolved = await this.resolve(ownerId, input);
    await this.deps.connections.validate(ownerId, resolved.config);
    // Never expose credentials loaded from the platform administrator’s package configuration.
    return {
      config: resolved.original,
      installationSource: resolved.installationSource,
      previewHash: resolved.hash,
      status: 'preview',
      note: '保存后才下载或启动；真实发现成功后才标记已连接',
    };
  }
  async install(ownerId: string, input: unknown) {
    const { original: config, selected, hash } = await this.resolve(ownerId, input);
    if (selected.previewHash !== hash)
      throw new AppError(
        'MARKET_PREVIEW_CHANGED',
        '安装参数或 Registry 内容已变化，请重新预览',
        409,
      );
    const connection = await this.deps.connections.create(ownerId, config);
    try {
      const tools = await this.deps.connections.discover(ownerId, connection.id);
      return { connectionId: connection.id, status: 'connected', tools: tools.length };
    } catch (error) {
      return {
        connectionId: connection.id,
        status: 'error',
        error: this.deps.connections.redact(error, config),
      };
    }
  }
}
