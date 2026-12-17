import { z } from 'zod';
import { registryRecord } from '@platform/contracts';
import { AppError } from '../../shared/errors.js';
import { assertSafeOutboundUrl, readResponseTextWithLimit } from '../../shared/ssrf.js';
export const OFFICIAL_REGISTRY = 'https://registry.modelcontextprotocol.io/v0.1/';
const REGISTRY_TIMEOUT_MS = 30_000;
const DEFAULT_CACHE_TTL_MS = 180_000;
const MAX_CACHE_ENTRIES = 100;
const MAX_REGISTRY_RESPONSE_BYTES = 10 * 1024 * 1024;

const rawRegistryPage = z.object({
  servers: z.array(z.unknown()),
  metadata: z
    .object({ nextCursor: z.string().optional(), count: z.number().optional() })
    .optional()
    .default({}),
});

type RegistryPageResult = {
  servers: z.infer<typeof registryRecord>[];
  metadata: { nextCursor?: string; count?: number; skipped?: number };
};

type CacheEntry<T> = { value: T; expiresAt: number };

export class RegistryClient {
  private readonly cache = new Map<string, CacheEntry<RegistryPageResult>>();
  private readonly cacheTtlMs: number;
  constructor(
    private readonly deps: {
      fetch: typeof fetch;
      baseUrl: string;
      cacheTtlMs?: number;
      enforceSsrf?: boolean;
    },
  ) {
    this.cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  }
  private getCached(key: string): RegistryPageResult | undefined {
    if (this.cacheTtlMs <= 0) return undefined;
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (Date.now() > hit.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    return hit.value;
  }
  private setCached(key: string, value: RegistryPageResult) {
    if (this.cacheTtlMs <= 0) return;
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { value, expiresAt: Date.now() + this.cacheTtlMs });
  }
  private async read(path: string, query: Record<string, string | undefined> = {}) {
    const url = new URL(path, this.deps.baseUrl);
    for (const [key, value] of Object.entries(query))
      if (value !== undefined) url.searchParams.set(key, value);
    if (this.deps.enforceSsrf) {
      try {
        await assertSafeOutboundUrl(url.href, {
          allowPrivate: process.env.ALLOW_PRIVATE_MARKET_SOURCES === 'true',
        });
      } catch (error) {
        throw new AppError(
          'OUTBOUND_URL_BLOCKED',
          error instanceof Error ? error.message : '安全策略拒绝访问目标市场地址',
          403,
        );
      }
    }
    let response: Response;
    try {
      response = await this.deps.fetch(url, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
      });
    } catch {
      throw new AppError(
        'REGISTRY_UNAVAILABLE',
        '官方 Registry 连接失败或超时；请检查网络后重试',
        502,
      );
    }
    if (!response.ok)
      throw new AppError(
        'REGISTRY_HTTP_ERROR',
        `官方 Registry 请求失败（HTTP ${response.status}）`,
        502,
      );
    try {
      const text = await readResponseTextWithLimit(
        response,
        MAX_REGISTRY_RESPONSE_BYTES,
        'Registry 响应超过 10 MiB 限制',
      );
      return JSON.parse(text) as unknown;
    } catch {
      throw new AppError('REGISTRY_RESPONSE', '官方 Registry 未返回完整 JSON', 502);
    }
  }
  async search(input: { search?: string; cursor?: string; bypassCache?: boolean }) {
    const cacheKey = `search:${input.search ?? ''}:${input.cursor ?? ''}`;
    if (!input.bypassCache) {
      const cached = this.getCached(cacheKey);
      if (cached) return cached;
    }
    const page = parseRegistryPage(
      await this.read('servers', { search: input.search, cursor: input.cursor, version: 'latest' }),
    );
    this.setCached(cacheKey, page);
    return page;
  }
  async versions(name: string) {
    const cacheKey = `versions:${name}`;
    const cached = this.getCached(cacheKey);
    if (cached) return cached;
    const page = parseRegistryPage(await this.read(`servers/${encodeURIComponent(name)}/versions`));
    this.setCached(cacheKey, page);
    return page;
  }
  // Never cache detail(): preview() and install() rely on live upstream verification.
  async detail(name: string, version: string) {
    return parseRegistry(
      registryRecord,
      await this.read(
        `servers/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`,
      ),
    );
  }
}

export function parseRegistryPage(value: unknown): RegistryPageResult {
  const envelope = rawRegistryPage.safeParse(value);
  if (!envelope.success)
    throw new AppError(
      'REGISTRY_RESPONSE',
      `官方 Registry 字段格式无效：${envelope.error.issues.map((issue) => issue.path.join('.')).join(', ')}`,
      502,
    );
  const servers: z.infer<typeof registryRecord>[] = [];
  let skipped = 0;
  for (const item of envelope.data.servers) {
    const parsed = registryRecord.safeParse(item);
    if (parsed.success) servers.push(parsed.data);
    else skipped += 1;
  }
  return {
    servers,
    metadata: {
      ...envelope.data.metadata,
      ...(skipped > 0 ? { skipped } : {}),
    },
  };
}

function parseRegistry<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new AppError(
      'REGISTRY_RESPONSE',
      `官方 Registry 字段格式无效：${result.error.issues.map((issue) => issue.path.join('.')).join(', ')}`,
      502,
    );
  return result.data;
}
