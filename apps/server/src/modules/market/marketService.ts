import {
  DEFAULT_MARKET_SOURCES,
  marketSelection,
  type ConnectionInput,
  type MarketServerSummary,
  type MarketSource,
  type RegistryServer,
} from '@platform/contracts';
import type { ConnectionService } from '../mcp/connectionService.js';
import { OFFICIAL_REGISTRY, RegistryClient } from './registryClient.js';
import type { MarketSourcesService } from './marketSourcesService.js';
import { compileRegistry, distributionFields, packageSupport } from './compiler.js';
import { fingerprint } from '../configuration/values.js';
import { AppError } from '../../shared/errors.js';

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

  constructor(
    private readonly deps: {
      registry: RegistryClient;
      connections: ConnectionService;
      sources?: MarketSourcesService;
      fetch?: typeof fetch;
      prepare?: (config: ConnectionInput) => Promise<ConnectionInput>;
      source?: (ownerId: string, config: ConnectionInput) => Promise<unknown>;
    },
  ) {}

  private async registryFor(sourceId?: string): Promise<RegistryClient> {
    if (!this.deps.sources) return this.deps.registry;
    const source = await this.deps.sources.resolveRegistry(sourceId);
    if (source.url === OFFICIAL_REGISTRY) return this.deps.registry;
    let client = this.clients.get(source.url);
    if (!client) {
      client = new RegistryClient({
        fetch: this.deps.fetch ?? fetch,
        baseUrl: source.url,
      });
      this.clients.set(source.url, client);
    }
    return client;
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

  async search(input: { search?: string; cursor?: string; sourceId?: string }) {
    const client = await this.registryFor(input.sourceId);
    const page = await client.search({ search: input.search, cursor: input.cursor });
    return {
      ...page,
      servers: page.servers.map((entry) => ({
        ...entry,
        summary: summarizeRegistryServer(entry.server),
      })),
    };
  }
  async versions(name: string, sourceId?: string) {
    const client = await this.registryFor(sourceId);
    return client.versions(name);
  }
  async detail(name: string, version: string, sourceId?: string) {
    const client = await this.registryFor(sourceId);
    const record = await client.detail(name, version);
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
    const client = await this.registryFor(selected.sourceId);
    const record = await client.detail(selected.serverName, selected.version);
    const original = compileRegistry(record.server, selected);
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
