import { eq } from 'drizzle-orm';
import { networkConfiguration, type Database } from '@platform/db';
import {
  DEFAULT_MARKET_SOURCES,
  marketSourcesInput,
  type MarketSource,
} from '@platform/contracts';
import type { Vault } from '../../shared/crypto.js';
import { AppError } from '../../shared/errors.js';
import { adminUser } from '../users/userAccess.js';
import { assertSafeOutboundUrl } from '../../shared/ssrf.js';
import { parseGitHubMarketplaceUrl } from './githubMarketplaceClient.js';

const ROW_ID = 'market-sources';
const VAULT_AAD = 'market-sources';

function normalizeSourceUrl(source: MarketSource): MarketSource {
  if (source.kind === 'registry') {
    return {
      ...source,
      url: source.url.endsWith('/') ? source.url : `${source.url}/`,
    };
  }
  return source;
}

export class MarketSourcesService {
  private cached?: { revision: number; sources: MarketSource[] };

  constructor(
    private readonly deps: {
      db: Database;
      vault: Vault;
    },
  ) {}

  async list(): Promise<MarketSource[]> {
    const [meta] = await this.deps.db
      .select({ revision: networkConfiguration.revision })
      .from(networkConfiguration)
      .where(eq(networkConfiguration.id, ROW_ID));
    const revision = meta?.revision ?? 0;
    if (this.cached && this.cached.revision === revision) return this.cached.sources;
    if (!meta) {
      const defaults = DEFAULT_MARKET_SOURCES.map((item) => ({ ...item }));
      this.cached = { revision: 0, sources: defaults };
      return defaults;
    }
    const [row] = await this.deps.db
      .select()
      .from(networkConfiguration)
      .where(eq(networkConfiguration.id, ROW_ID));
    if (!row) {
      const defaults = DEFAULT_MARKET_SOURCES.map((item) => ({ ...item }));
      this.cached = { revision: 0, sources: defaults };
      return defaults;
    }
    const opened = this.deps.vault.open<{ sources: MarketSource[] }>(row.encrypted, VAULT_AAD);
    const parsed = marketSourcesInput.safeParse(opened);
    const sources = parsed.success
      ? parsed.data.sources.map(normalizeSourceUrl)
      : DEFAULT_MARKET_SOURCES.map((item) => ({ ...item }));
    this.cached = { revision: row.revision, sources };
    return sources;
  }

  async assertAdmin(actorId: string) {
    await adminUser(this.deps.db, actorId);
  }

  async save(actorId: string, input: unknown): Promise<MarketSource[]> {
    await adminUser(this.deps.db, actorId);
    const parsed = marketSourcesInput.parse(input);
    for (const item of parsed.sources) {
      if (item.kind === 'github-marketplace') {
        parseGitHubMarketplaceUrl(item.url);
      } else {
        try {
          await assertSafeOutboundUrl(item.url, {
            allowPrivate: process.env.ALLOW_PRIVATE_MARKET_SOURCES === 'true',
          });
        } catch (error) {
          throw new AppError(
            'MARKET_SOURCE_INVALID',
            error instanceof Error ? `市场源地址被拒绝：${error.message}` : '市场源地址不合法',
            400,
          );
        }
      }
    }
    const sources = parsed.sources.map(normalizeSourceUrl);
    const encrypted = this.deps.vault.seal({ sources }, VAULT_AAD);
    const [existing] = await this.deps.db
      .select({ revision: networkConfiguration.revision })
      .from(networkConfiguration)
      .where(eq(networkConfiguration.id, ROW_ID));
    const nextRevision = (existing?.revision ?? 0) + 1;
    if (existing) {
      await this.deps.db
        .update(networkConfiguration)
        .set({ revision: nextRevision, encrypted })
        .where(eq(networkConfiguration.id, ROW_ID));
    } else {
      await this.deps.db
        .insert(networkConfiguration)
        .values({ id: ROW_ID, revision: nextRevision, encrypted });
    }
    this.cached = { revision: nextRevision, sources };
    return sources;
  }

  async reset(actorId: string): Promise<MarketSource[]> {
    return this.save(actorId, {
      sources: DEFAULT_MARKET_SOURCES.map((item) => ({ ...item })),
    });
  }

  async resolveSearchSource(sourceId?: string): Promise<MarketSource> {
    const sources = await this.list();
    const searchable = sources.filter(
      (item) => item.kind === 'registry' || item.kind === 'github-marketplace',
    );
    if (!sourceId) {
      const fallback = searchable.find((item) => item.id === 'official') ?? searchable[0];
      if (!fallback) throw new AppError('MARKET_SOURCE_NOT_FOUND', '未配置可用的在线市场源', 404);
      return fallback;
    }
    const matched = searchable.find((item) => item.id === sourceId);
    if (!matched) {
      throw new AppError('MARKET_SOURCE_NOT_FOUND', `未找到在线市场源：${sourceId}`, 404);
    }
    return matched;
  }
}
