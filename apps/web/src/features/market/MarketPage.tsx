import { useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  DEFAULT_MARKET_SOURCES,
  connectorAuthenticationLabels,
  connectorPresets,
  type ConnectorAuthentication,
  type ConnectorPreset,
  type MarketSelection,
  type MarketServerSummary,
  type MarketSource,
  type RegistryInputField,
  type RegistryServer,
} from '@platform/contracts';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FolderSync,
  Globe,
  Link2,
  LoaderCircle,
  Package,
  Search,
  Settings2,
  Sparkles,
  Store,
  X,
} from 'lucide-react';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { PageHeader } from '../../components/shared/PageHeader.js';
import { ApiError, api, json, type Connection, type Device } from '../../lib/api.js';
import { useMe } from '../../lib/me.js';
import { toast } from '../../components/shared/Toast.js';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '../../components/ui/sheet.js';
import { Code, Empty, Feedback, Field, ListSkeleton, value } from '../../components/shared/Controls.js';
import { ConnectorIcon } from '../connections/ConnectorIcon.js';
import { ConnectorForm } from '../connections/ConnectorForm.js';
import { authorizeConnection } from '../connections/authorizationFlow.js';
import { authorizationResult } from '../connections/authorizationResult.js';
import { MarketSourcesDrawer } from './MarketSourcesDrawer.js';
import { CursorLinkImportDrawer } from './CursorLinkImportDrawer.js';

type MarketEntry = {
  server: RegistryServer;
  summary?: MarketServerSummary;
};
type Page = {
  servers: MarketEntry[];
  metadata: { nextCursor?: string; count?: number; skipped?: number };
};
type Choice = {
  distribution: 'package' | 'remote';
  index: number;
  label: string;
  unsupported?: string;
  fields: (RegistryInputField & { key: string })[];
};
type Detail = { server: RegistryServer; choices: Choice[] };
type FilterKind = 'all' | 'installable' | 'remote' | 'package';
type PreviewData = {
  config: unknown;
  previewHash: string;
  installationSource?: { package?: { source: string }; reason?: string };
};

const QUICK_SEARCHES = [
  { label: 'GitHub', query: 'github' },
  { label: 'Playwright', query: 'playwright' },
  { label: 'Postgres', query: 'postgres' },
  { label: 'Filesystem', query: 'filesystem' },
  { label: 'Fetch', query: 'fetch' },
  { label: 'Notion', query: 'notion' },
  { label: 'Memory', query: 'memory' },
  { label: 'Slack', query: 'slack' },
  { label: 'SQLite', query: 'sqlite' },
] as const;

const CATEGORY_LABELS: Record<ConnectorPreset['category'], string> = {
  development: '开发与云服务',
  productivity: '效率与文档',
};

function computeFallbackSummary(server: RegistryServer): MarketServerSummary {
  const remoteCount = server.remotes.filter(
    (r) => ['streamable-http', 'sse'].includes(r.type) && Boolean(r.url),
  ).length;
  const packageTypes = [
    ...new Set(
      server.packages
        .filter((p) => ['npm', 'pypi'].includes(p.registryType) && Boolean(p.version))
        .map((p) => p.registryType),
    ),
  ];
  const total = server.remotes.length + server.packages.length;
  const supported = remoteCount + packageTypes.length;
  return {
    installable: supported > 0,
    remoteCount,
    packageTypes,
    unsupportedCount: Math.max(0, total - supported),
    packageOnly: remoteCount === 0 && packageTypes.length > 0,
  };
}

function findPresetMatch(preset: ConnectorPreset, connections: readonly Connection[]) {
  const matches = connections.filter(
    (connection) =>
      connection.presetId === preset.id ||
      connection.url?.replace(/\/$/, '') === preset.url.replace(/\/$/, ''),
  );
  return matches.find((connection) => connection.status === 'connected') ?? matches[0];
}

export default function MarketPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isAdmin = useMe().data?.role === 'admin';

  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const [sourceId, setSourceId] = useState<string>('official');
  const [filter, setFilter] = useState<FilterKind>('all');
  const [showFeatured, setShowFeatured] = useState(true);
  const [selectedServer, setSelectedServer] = useState<string>();
  const [selectedPreset, setSelectedPreset] = useState<ConnectorPreset>();
  const [utilityDrawer, setUtilityDrawer] = useState<'sources' | 'cursor-import'>();
  const [presetNotice, setPresetNotice] = useState<{ message: string; error?: Error | null }>();

  const sourcesQuery = useQuery({
    queryKey: ['market-sources'],
    queryFn: () => api<MarketSource[]>('/market/sources'),
  });
  const allSources = sourcesQuery.data ?? [...DEFAULT_MARKET_SOURCES];
  const directorySources = allSources.filter((item) => item.kind === 'directory');
  const registrySources = allSources.filter(
    (item) => item.kind === 'registry' || item.kind === 'github-marketplace',
  );
  const activeRegistry =
    registrySources.find((item) => item.id === sourceId) ?? registrySources[0];
  const activeSourceId = activeRegistry?.id ?? 'official';
  const isGitHubMarketplace = activeRegistry?.kind === 'github-marketplace';

  const connectionsQuery = useQuery({
    queryKey: ['connections'],
    queryFn: () => api<Connection[]>('/connections'),
    select: (rows) => rows.filter((row) => row.source !== 'library'),
  });
  const connections = connectionsQuery.data ?? [];

  const installedRegistryMap = useMemo(() => {
    const map = new Map<string, Connection>();
    for (const conn of connections) {
      const serverName = conn.registry?.serverName;
      if (!serverName) continue;
      const existing = map.get(serverName);
      if (!existing || (existing.status !== 'connected' && conn.status === 'connected')) {
        map.set(serverName, conn);
      }
    }
    return map;
  }, [connections]);

  const listing = useQuery({
    queryKey: ['market', activeSourceId, search, cursor],
    queryFn: () => {
      const query = new URLSearchParams();
      if (activeSourceId && activeSourceId !== 'official') query.set('sourceId', activeSourceId);
      if (search) query.set('search', search);
      if (cursor) query.set('cursor', cursor);
      return api<Page>(`/market/servers?${query}`);
    },
  });

  const entries = useMemo(() => {
    const raw = listing.data?.servers ?? [];
    return raw.map((entry) => ({
      ...entry,
      summary: entry.summary ?? computeFallbackSummary(entry.server),
    }));
  }, [listing.data]);

  const filterCounts = useMemo(
    () => ({
      all: entries.length,
      installable: entries.filter((e) => e.summary.installable).length,
      remote: entries.filter((e) => e.summary.remoteCount > 0).length,
      package: entries.filter((e) => e.summary.packageTypes.length > 0).length,
    }),
    [entries],
  );

  const visibleEntries = useMemo(() => {
    if (filter === 'installable') return entries.filter((e) => e.summary.installable);
    if (filter === 'remote') return entries.filter((e) => e.summary.remoteCount > 0);
    if (filter === 'package') return entries.filter((e) => e.summary.packageTypes.length > 0);
    return entries;
  }, [entries, filter]);

  const runSearch = (next: string) => {
    const trimmed = next.trim();
    setDraft(trimmed);
    setSearch(trimmed);
    setCursor(undefined);
    if (trimmed) setShowFeatured(false);
  };

  const handleSearchSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!isGitHubMarketplace && trimmed.length > 0 && trimmed.length < 3) {
      toast.error('官方 Registry 搜索关键词至少需要 3 个字符');
      return;
    }
    runSearch(trimmed);
  };

  const handlePresetSaved = async (
    created: { id: string },
    authentication: ConnectorAuthentication,
  ) => {
    const preset = selectedPreset;
    setSelectedPreset(undefined);
    setPresetNotice({
      message: authentication === 'oauth' ? '已保存，正在准备授权…' : '已保存，正在连接并发现工具…',
    });
    try {
      if (authentication === 'oauth' && preset?.oauthRegistration) {
        setPresetNotice({
          message: '连接已保存。请在连接页「授权与账号」登记回调地址并完成 OAuth 授权。',
        });
        toast.success(`已保存「${preset.name}」，请前往连接页完成 OAuth 登记`);
        return;
      }
      const connected =
        authentication === 'oauth'
          ? await authorizeConnection({
              endpoint: `/connections/${created.id}/oauth`,
              request: api,
              navigate: (url) => window.location.assign(url),
            })
          : await api(`/connections/${created.id}/discover`, { method: 'POST' });
      const redirecting = authentication === 'oauth' && Boolean(authorizationResult(connected).url);
      if (redirecting) {
        setPresetNotice({ message: '正在前往供应商授权页…' });
        return;
      }
      setPresetNotice({ message: `「${preset?.name ?? '服务'}」已连接并发现工具。` });
      toast.success(`已连接「${preset?.name ?? '服务'}」`);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      setPresetNotice({
        message: '连接配置已保存，但初始化连接失败，可在连接页查看日志并重试。',
        error: err,
      });
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['connections'] });
    }
  };

  const drawerOpen = Boolean(selectedServer || selectedPreset || utilityDrawer);

  return (
    <>
      <PageHeader
        title="MCP 市场"
        info="精选内置服务开箱即用；支持配置 Cursor 等外部市场链接与自定义 Registry 源，并支持从 Cursor 链接一键导入。"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              onClick={() => {
                setSelectedServer(undefined);
                setSelectedPreset(undefined);
                setUtilityDrawer('cursor-import');
              }}
            >
              <Link2 size={14} aria-hidden="true" />
              从 Cursor 链接导入
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setSelectedServer(undefined);
                setSelectedPreset(undefined);
                setUtilityDrawer('sources');
              }}
            >
              <Settings2 size={14} aria-hidden="true" />
              市场源设置
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void navigate({ to: '/connections' })}>
              管理连接
              <ArrowRight size={14} aria-hidden="true" />
            </Button>
          </div>
        }
      />

      {presetNotice ? (
        <Card className="panel padded mb-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className={presetNotice.error ? 'text-amber-600 dark:text-amber-400' : ''}>
              {presetNotice.message}
              {presetNotice.error ? `（${presetNotice.error.message}）` : ''}
            </span>
            <div className="flex items-center gap-2">
              <Link to="/connections" className="text-xs font-medium text-primary hover:underline">
                查看连接列表
              </Link>
              <Button variant="ghost" size="xs" onClick={() => setPresetNotice(undefined)}>
                关闭
              </Button>
            </div>
          </div>
        </Card>
      ) : null}

      <Card className="panel padded mb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles size={16} className="text-primary" aria-hidden="true" />
            <h2 className="m-0 text-sm font-semibold">精选服务 · 开箱即用</h2>
            <Badge variant="secondary">免查字母表</Badge>
          </div>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setShowFeatured((prev) => !prev)}
            aria-expanded={showFeatured}
          >
            {showFeatured ? (
              <>
                收起
                <ChevronUp size={14} aria-hidden="true" />
              </>
            ) : (
              <>
                展开（{connectorPresets.length + (isAdmin ? 1 : 0)}）
                <ChevronDown size={14} aria-hidden="true" />
              </>
            )}
          </Button>
        </div>

        {showFeatured ? (
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {connectorPresets.map((preset) => {
              const existing = findPresetMatch(preset, connections);
              const connected = existing?.status === 'connected';
              const authSummary = preset.authentication
                .map((auth) => connectorAuthenticationLabels[auth])
                .join(' / ');
              return (
                <div
                  key={preset.id}
                  className="flex flex-col justify-between gap-3 rounded-md border bg-background/60 p-3 transition-colors hover:border-primary/40"
                >
                  <div className="space-y-2">
                    <div className="flex items-start gap-2.5">
                      <ConnectorIcon presetId={preset.id} />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-semibold">{preset.name}</span>
                          {connected ? (
                            <Badge variant="default" className="gap-1">
                              <Check size={11} aria-hidden="true" />
                              已连接
                            </Badge>
                          ) : existing ? (
                            <Badge variant="outline">已添加</Badge>
                          ) : null}
                        </div>
                        <div className="mt-1 flex flex-wrap gap-1">
                          <Badge variant="secondary">{CATEGORY_LABELS[preset.category]}</Badge>
                          <Badge variant="outline">{authSummary}</Badge>
                        </div>
                      </div>
                    </div>
                    <p className="m-0 text-xs leading-relaxed text-muted-foreground">
                      {preset.description}
                    </p>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1">
                    <a
                      href={preset.documentationUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
                    >
                      文档
                      <ExternalLink size={12} aria-hidden="true" />
                    </a>
                    <div className="flex items-center gap-1.5">
                      {existing ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void navigate({ to: '/connections' })}
                        >
                          管理
                        </Button>
                      ) : null}
                      <Button
                        variant={existing ? 'ghost' : 'default'}
                        size="sm"
                        onClick={() => {
                          setUtilityDrawer(undefined);
                          setSelectedServer(undefined);
                          setSelectedPreset(preset);
                        }}
                      >
                        {existing ? '再添加' : '一键添加'}
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}

            {isAdmin ? (
              <div className="flex flex-col justify-between gap-3 rounded-md border border-dashed bg-background/60 p-3 transition-colors hover:border-primary/40">
                <div className="space-y-2">
                  <div className="flex items-start gap-2.5">
                    <div className="flex size-9 shrink-0 items-center justify-center rounded-sm border bg-muted/50 text-foreground">
                      <FolderSync size={20} aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-semibold">内置 SSH / SFTP 文件传输</span>
                        <Badge variant="secondary">平台原生</Badge>
                      </div>
                      <div className="mt-1 flex flex-wrap gap-1">
                        <Badge variant="outline">根目录白名单 · 默认只读</Badge>
                      </div>
                    </div>
                  </div>
                  <p className="m-0 text-xs leading-relaxed text-muted-foreground">
                    免装远端插件，通过 SSH 私钥安全读写服务器目录并联动平台 Artifact 流式传输。
                  </p>
                </div>
                <div className="flex items-center justify-end pt-1">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void navigate({ to: '/connections', hash: 'sftp' })}
                  >
                    配置 SFTP 连接
                    <ArrowRight size={13} aria-hidden="true" />
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </Card>

      <Card className="panel padded mb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Globe size={16} className="text-primary" aria-hidden="true" />
            <h2 className="m-0 text-sm font-semibold">外部 MCP 市场目录（Cursor 等）</h2>
            <span className="text-xs text-muted-foreground">
              逛完复制「Add to Cursor」链接或 mcp.json 即可导入
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                setSelectedServer(undefined);
                setSelectedPreset(undefined);
                setUtilityDrawer('cursor-import');
              }}
            >
              <Link2 size={12} aria-hidden="true" />
              粘贴链接导入
            </Button>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                setSelectedServer(undefined);
                setSelectedPreset(undefined);
                setUtilityDrawer('sources');
              }}
            >
              <Settings2 size={12} aria-hidden="true" />
              管理链接
            </Button>
          </div>
        </div>
        {directorySources.length > 0 ? (
          <div className="mt-3 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {directorySources.map((dir) => (
              <a
                key={dir.id}
                href={dir.url}
                target="_blank"
                rel="noopener noreferrer"
                className="group flex flex-col justify-between gap-1.5 rounded-md border bg-background/50 p-3 no-underline transition-colors hover:border-primary/40"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-semibold text-foreground group-hover:underline">
                    {dir.name}
                  </span>
                  <ExternalLink
                    size={12}
                    className="shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </div>
                <p className="m-0 line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                  {dir.description || dir.url}
                </p>
              </a>
            ))}
          </div>
        ) : (
          <p className="mt-2 mb-0 text-xs text-muted-foreground">
            暂未配置外部市场链接；点击右上角「市场源设置」可随时添加 Cursor 等第三方 MCP 市场。
          </p>
        )}
      </Card>

      <Card className="panel padded">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Store size={16} className="text-muted-foreground" aria-hidden="true" />
            <h2 className="m-0 text-sm font-semibold">在线市场浏览与搜索</h2>
            {listing.data ? (
              <span className="text-xs text-muted-foreground">
                {typeof listing.data.metadata.count === 'number'
                  ? `共 ${listing.data.metadata.count} 项 · 当前页 ${visibleEntries.length} 项`
                  : `当前页 ${visibleEntries.length} / ${entries.length} 项`}
              </span>
            ) : null}
          </div>
          {search ? (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                setDraft('');
                setSearch('');
                setCursor(undefined);
                setShowFeatured(true);
              }}
            >
              <X size={13} aria-hidden="true" />
              清除「{search}」
            </Button>
          ) : null}
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-1.5" role="group" aria-label="切换在线市场源">
          {registrySources.map((src) => {
            const active = src.id === activeSourceId;
            return (
              <Button
                key={src.id}
                type="button"
                variant={active ? 'default' : 'outline'}
                size="sm"
                onClick={() => {
                  setSourceId(src.id);
                  setCursor(undefined);
                  setFilter('all');
                }}
              >
                {src.name}
              </Button>
            );
          })}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setSelectedServer(undefined);
              setSelectedPreset(undefined);
              setUtilityDrawer('sources');
            }}
          >
            <Settings2 size={13} aria-hidden="true" />
            添加更多仓库/源
          </Button>
        </div>

        <form onSubmit={handleSearchSubmit} className="mt-3 flex flex-wrap items-center gap-2">
          <div className="relative min-w-60 flex-1">
            <Search
              size={14}
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              name="search"
              aria-label="搜索在线 MCP 市场"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={
                isGitHubMarketplace
                  ? '输入任意关键词实时搜索 GitHub 插件仓库（如 gmail、github、playwright、slack）'
                  : '输入关键词搜索（至少 3 个字符，如 github、playwright、postgres）'
              }
              className="pr-8 pl-9"
            />
            {draft ? (
              <button
                type="button"
                aria-label="清空输入"
                onClick={() => {
                  setDraft('');
                  if (search) {
                    setSearch('');
                    setCursor(undefined);
                  }
                }}
                className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X size={14} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          <Button type="submit" disabled={listing.isFetching}>
            {listing.isFetching ? (
              <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
            ) : (
              <Search size={14} aria-hidden="true" />
            )}
            搜索
          </Button>
        </form>

        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-muted-foreground">热门搜索：</span>
          {QUICK_SEARCHES.map((item) => {
            const active = search.toLowerCase() === item.query;
            return (
              <Button
                key={item.query}
                type="button"
                variant={active ? 'default' : 'outline'}
                size="xs"
                onClick={() => runSearch(item.query)}
              >
                {item.label}
              </Button>
            );
          })}
        </div>

        {!isGitHubMarketplace ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="安装类型筛选">
              {(
                [
                  { id: 'all', label: `全部 (${filterCounts.all})` },
                  { id: 'installable', label: `可直接安装 (${filterCounts.installable})` },
                  { id: 'remote', label: `远程直连 (${filterCounts.remote})` },
                  { id: 'package', label: `本地包 (${filterCounts.package})` },
                ] as const
              ).map((tab) => (
                <Button
                  key={tab.id}
                  type="button"
                  variant={filter === tab.id ? 'secondary' : 'ghost'}
                  size="xs"
                  onClick={() => setFilter(tab.id)}
                >
                  {tab.label}
                </Button>
              ))}
            </div>
            {!search ? (
              <span className="text-xs text-muted-foreground">
                默认按官方 Registry 字母序展示，建议点击上方热门搜索或精选服务。
              </span>
            ) : null}
          </div>
        ) : (
          <div className="mt-3 border-t pt-2.5 text-xs text-muted-foreground">
            当前直连 GitHub 仓库{' '}
            <a
              href={activeRegistry?.url}
              target="_blank"
              rel="noopener noreferrer"
              className="font-mono text-primary hover:underline"
            >
              {activeRegistry?.url}
            </a>
            （优先展示第三方 MCP 集成；点「安装配置」实时读取该插件的 mcp.json）。
          </div>
        )}

        <div className="mt-3">
          <Feedback error={listing.error} />
        </div>

        {listing.isPending ? (
          <div className="mt-3">
            <ListSkeleton rows={6} />
          </div>
        ) : visibleEntries.length === 0 ? (
          <Empty
            variant={search || filter !== 'all' ? 'filtered' : 'default'}
            icon={Store}
            title={entries.length > 0 ? '当前筛选条件下无匹配服务' : '没有匹配的服务'}
            action={
              filter !== 'all' ? (
                <Button variant="outline" size="sm" onClick={() => setFilter('all')}>
                  查看全部 ({entries.length})
                </Button>
              ) : search ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setDraft('');
                    setSearch('');
                    setCursor(undefined);
                  }}
                >
                  重置搜索
                </Button>
              ) : undefined
            }
          >
            {entries.length > 0
              ? '可以切换为「全部」查看本页其余条目，或换个关键词重新搜索。'
              : '试试点击上方的热门关键词，或使用英文服务名搜索。'}
          </Empty>
        ) : (
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            {visibleEntries.map(({ server, summary }) => {
              const installed = installedRegistryMap.get(server.name);
              const repoUrl = server.repository?.url;
              return (
                <div
                  key={`${server.name}:${server.version}`}
                  className="flex flex-col justify-between gap-3 rounded-md border bg-background/50 p-3.5 transition-colors hover:border-primary/40"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h3 className="m-0 truncate text-sm font-semibold" title={server.title ?? server.name}>
                          {server.title ?? server.name}
                        </h3>
                        <p
                          className="m-0 mt-0.5 truncate font-mono text-[11px] text-muted-foreground"
                          title={`${server.name} · v${server.version}`}
                        >
                          {server.name} · v{server.version}
                        </p>
                      </div>
                      {installed ? (
                        <Badge variant="default" className="shrink-0 gap-1">
                          <Check size={11} aria-hidden="true" />
                          {installed.status === 'connected' ? '已连接' : '已安装'}
                        </Badge>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap gap-1">
                      {summary.githubPlugin ? (
                        <Badge variant="secondary" className="gap-1">
                          <Globe size={11} aria-hidden="true" />
                          GitHub 插件（点详情拉取 mcp.json）
                        </Badge>
                      ) : null}
                      {summary.remoteCount > 0 ? (
                        <Badge variant="secondary" className="gap-1">
                          <Globe size={11} aria-hidden="true" />
                          远程直连
                        </Badge>
                      ) : null}
                      {summary.packageTypes.map((pkgType) => (
                        <Badge key={pkgType} variant="outline" className="gap-1">
                          <Package size={11} aria-hidden="true" />
                          {pkgType}
                        </Badge>
                      ))}
                      {!summary.installable ? (
                        <Badge variant="outline" className="text-muted-foreground">
                          暂不支持直接安装
                        </Badge>
                      ) : null}
                    </div>

                    <p
                      className="m-0 line-clamp-2 text-xs leading-relaxed text-muted-foreground"
                      title={server.description}
                    >
                      {server.description || '该服务未在官方 Registry 中提供说明。'}
                    </p>
                  </div>

                  <div className="flex items-center justify-between gap-2 border-t pt-2.5">
                    <div className="flex items-center gap-3 text-xs">
                      {server.websiteUrl ? (
                        <a
                          href={server.websiteUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
                        >
                          官网
                          <ExternalLink size={11} aria-hidden="true" />
                        </a>
                      ) : null}
                      {repoUrl ? (
                        <a
                          href={repoUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
                        >
                          仓库
                          <ExternalLink size={11} aria-hidden="true" />
                        </a>
                      ) : null}
                    </div>
                    <Button
                      variant={summary.installable ? 'default' : 'outline'}
                      size="sm"
                      onClick={() => {
                        setUtilityDrawer(undefined);
                        setSelectedPreset(undefined);
                        setSelectedServer(server.name);
                      }}
                    >
                      {summary.installable ? '安装配置' : '查看详情'}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {listing.data?.metadata.skipped ? (
          <p className="mt-3 text-xs text-muted-foreground">
            已自动跳过 {listing.data.metadata.skipped} 条上游字段格式异常的条目。
          </p>
        ) : null}

        {listing.data?.metadata.nextCursor || cursor ? (
          <div className="mt-4 flex flex-wrap items-center gap-2 border-t pt-3">
            {listing.data?.metadata.nextCursor ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setCursor(listing.data!.metadata.nextCursor)}
              >
                下一页
              </Button>
            ) : null}
            {cursor ? (
              <Button variant="ghost" size="sm" onClick={() => setCursor(undefined)}>
                返回第一页
              </Button>
            ) : null}
          </div>
        ) : null}
      </Card>

      <Sheet
        open={drawerOpen}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedServer(undefined);
            setSelectedPreset(undefined);
            setUtilityDrawer(undefined);
          }
        }}
      >
        <SheetContent size="wide">
          {utilityDrawer === 'sources' ? (
            <MarketSourcesDrawer sources={allSources} />
          ) : utilityDrawer === 'cursor-import' ? (
            <CursorLinkImportDrawer />
          ) : selectedPreset ? (
            <>
              <SheetHeader>
                <SheetTitle>添加 {selectedPreset.name}</SheetTitle>
                <SheetDescription>{selectedPreset.description}</SheetDescription>
              </SheetHeader>
              <ConnectorForm
                key={selectedPreset.id}
                preset={selectedPreset}
                onSaved={handlePresetSaved}
              />
            </>
          ) : selectedServer ? (
            <MarketDetail
              key={`${activeSourceId}:${selectedServer}`}
              name={selectedServer}
              sourceId={activeSourceId}
            />
          ) : null}
        </SheetContent>
      </Sheet>
    </>
  );
}

function MarketDetail({ name, sourceId }: { name: string; sourceId: string }) {
  const [version, setVersion] = useState('latest');
  const sourceParam: Record<string, string> = sourceId !== 'official' ? { sourceId } : {};
  const detail = useQuery({
    queryKey: ['market-detail', sourceId, name, version],
    queryFn: () =>
      api<Detail>(`/market/server?${new URLSearchParams({ name, version, ...sourceParam })}`),
  });
  const versions = useQuery({
    queryKey: ['market-versions', sourceId, name],
    queryFn: () =>
      api<Page>(`/market/versions?${new URLSearchParams({ name, ...sourceParam })}`),
  });
  const repoUrl = detail.data?.server.repository?.url;
  return (
    <>
      <SheetHeader>
        <SheetTitle>{detail.data?.server.title ?? name}</SheetTitle>
        <SheetDescription>
          选择版本与运行方式后即可一键安装并连接；也可以先展开查看编译后的配置明细。
        </SheetDescription>
      </SheetHeader>
      {detail.isPending ? <p role="status">正在加载服务详情…</p> : null}
      <Feedback error={detail.error ?? versions.error} />
      <Field label="服务版本">
        <SelectControl value={version} onValueChange={setVersion}>
          <SelectItem value="latest">
            最新版本（{detail.data?.server.version ?? '加载中'}）
          </SelectItem>
          {versions.data?.servers.map(({ server }) => (
            <SelectItem key={server.version} value={server.version}>
              {server.version}
            </SelectItem>
          ))}
        </SelectControl>
      </Field>
      {detail.data?.server.description ? (
        <p className="text-sm text-muted-foreground">{detail.data.server.description}</p>
      ) : null}
      {detail.data?.server.websiteUrl || repoUrl ? (
        <div className="mb-3 flex flex-wrap gap-3 text-xs">
          {detail.data?.server.websiteUrl ? (
            <a
              href={detail.data.server.websiteUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-primary hover:underline"
            >
              服务官网
              <ExternalLink size={12} aria-hidden="true" />
            </a>
          ) : null}
          {repoUrl ? (
            <a
              href={repoUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-primary hover:underline"
            >
              源码仓库
              <ExternalLink size={12} aria-hidden="true" />
            </a>
          ) : null}
        </div>
      ) : null}
      {detail.data ? (
        <Installation
          key={`${sourceId}:${name}:${detail.data.server.version}`}
          detail={detail.data}
          sourceId={sourceId}
        />
      ) : null}
    </>
  );
}

function Installation({ detail, sourceId }: { detail: Detail; sourceId: string }) {
  const queryClient = useQueryClient();
  const formRef = useRef<HTMLFormElement>(null);
  const firstSupportedIndex = Math.max(
    0,
    detail.choices.findIndex((item) => !item.unsupported),
  );
  const [choiceIndex, setChoiceIndex] = useState(firstSupportedIndex);
  const [adapter, setAdapter] = useState<MarketSelection['adapter']>('direct');
  const [deviceId, setDeviceId] = useState<string>();
  const [preview, setPreview] = useState<PreviewData>();
  const [showPreviewJson, setShowPreviewJson] = useState(false);
  const [busyMode, setBusyMode] = useState<'preview' | 'install' | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [installed, setInstalled] = useState<{
    status: 'connected' | 'saved_error';
    tools?: number;
    message?: string;
  }>();

  const devices = useQuery({ queryKey: ['devices'], queryFn: () => api<Device[]>('/devices') });
  const hostStdio = Boolean(useMe().data?.hostStdio);
  const activeDevices = (devices.data ?? []).filter((device) => !device.revoked);
  const choice = detail.choices[choiceIndex];

  if (!choice) {
    return (
      <p className="text-sm text-muted-foreground">
        此版本/插件未声明 MCP 服务配置（可能仅包含规则或 Skill）；请点击上方官网/仓库查看说明。
      </p>
    );
  }

  const isGitHubSource = choice.label.startsWith('stdio · ');
  const hostAllowed = choice.distribution !== 'package' || hostStdio;
  const effectiveAdapter: MarketSelection['adapter'] = hostAllowed ? adapter : 'device';
  const effectiveDeviceId =
    activeDevices.find((device) => device.id === deviceId)?.id ?? activeDevices[0]?.id ?? '';
  const missingDevice = effectiveAdapter === 'device' && !effectiveDeviceId;

  const buildSelection = (): MarketSelection | null => {
    const form = formRef.current;
    if (!form) return null;
    if (!form.reportValidity()) return null;
    const data = new FormData(form);
    const values = Object.fromEntries(
      choice.fields.flatMap((field) => {
        const text = value(data, field.key);
        if (text === '' && !field.isRequired) return [];
        return [
          [
            field.key,
            field.isRepeated ? text.split('\n').filter((line) => line !== '') : text,
          ],
        ];
      }),
    );
    return {
      ...(sourceId !== 'official' ? { sourceId } : {}),
      serverName: detail.server.name,
      version: detail.server.version,
      distribution: choice.distribution,
      index: choice.index,
      adapter: effectiveAdapter,
      name: value(data, 'connectionName'),
      deviceId: effectiveAdapter === 'device' ? value(data, 'deviceId') : undefined,
      executable: value(data, 'executable') || undefined,
      values,
    };
  };

  const handlePreviewOnly = async () => {
    const input = buildSelection();
    if (!input) return;
    setError(null);
    setInstalled(undefined);
    setBusyMode('preview');
    try {
      const nextPreview = await api<PreviewData>('/market/preview', {
        method: 'POST',
        body: json(input),
      });
      setPreview(nextPreview);
      setShowPreviewJson(true);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setBusyMode(null);
    }
  };

  const handleInstallSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const input = buildSelection();
    if (!input) return;
    setError(null);
    setInstalled(undefined);
    setBusyMode('install');
    try {
      const activePreview =
        preview ??
        (await api<PreviewData>('/market/preview', {
          method: 'POST',
          body: json(input),
        }));
      setPreview(activePreview);
      const res = await api<{ connectionId: string; status: string; tools?: number }>(
        '/market/install',
        {
          method: 'POST',
          body: json({ ...input, previewHash: activePreview.previewHash }),
        },
      );
      await queryClient.invalidateQueries({ queryKey: ['connections'] });
      setInstalled({ status: 'connected', tools: res.tools });
      toast.success(`已安装并连接「${input.name}」`);
    } catch (err) {
      await queryClient.invalidateQueries({ queryKey: ['connections'] });
      if (err instanceof ApiError && err.status === 502) {
        setInstalled({ status: 'saved_error', message: err.message });
      } else {
        setError(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      setBusyMode(null);
    }
  };

  return (
    <div className="space-y-3">
      <Feedback error={devices.error ?? error} />
      <Field label="连接方式">
        <SelectControl
          value={String(choiceIndex)}
          onValueChange={(nextValue) => {
            setChoiceIndex(Number(nextValue));
            setPreview(undefined);
            setError(null);
            setInstalled(undefined);
          }}
        >
          {detail.choices.map((item, index) => (
            <SelectItem key={index} value={String(index)}>
              {item.unsupported ? `${item.label}（暂不支持）` : item.label}
            </SelectItem>
          ))}
        </SelectControl>
      </Field>

      {choice.unsupported ? (
        <div
          role="status"
          className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-muted-foreground"
        >
          <AlertTriangle size={15} className="mt-0.5 shrink-0 text-amber-500" aria-hidden="true" />
          <div>
            <p className="m-0 font-medium text-foreground">当前方式暂不支持直接安装</p>
            <p className="m-0 mt-1">{choice.unsupported}</p>
          </div>
        </div>
      ) : (
        <form
          ref={formRef}
          key={choiceIndex}
          onSubmit={handleInstallSubmit}
          onChange={() => setPreview(undefined)}
          className="space-y-3"
        >
          <Field label="连接名称">
            <Input
              name="connectionName"
              required
              defaultValue={detail.server.title ?? detail.server.name}
            />
          </Field>

          <Field
            label="运行位置"
            hint={
              hostAllowed
                ? undefined
                : '本地包需在已配对设备上运行（管理员启用 PLATFORM_STDIO_ENABLED 后可直接运行在平台）。'
            }
          >
            <SelectControl
              value={effectiveAdapter}
              onValueChange={(nextValue) => {
                setAdapter(nextValue as MarketSelection['adapter']);
                setPreview(undefined);
              }}
            >
              {hostAllowed ? <SelectItem value="direct">平台服务器（推荐）</SelectItem> : null}
              {hostAllowed ? <SelectItem value="pi">平台 · Pi 桥接（高级）</SelectItem> : null}
              <SelectItem value="device">我的本地设备</SelectItem>
            </SelectControl>
          </Field>

          {effectiveAdapter === 'device' ? (
            activeDevices.length ? (
              <Field label="目标设备">
                <SelectControl
                  name="deviceId"
                  required
                  value={effectiveDeviceId}
                  onValueChange={(nextValue) => {
                    setDeviceId(nextValue);
                    setPreview(undefined);
                  }}
                >
                  {activeDevices.map((device) => (
                    <SelectItem key={device.id} value={device.id}>
                      {device.name} · {device.online ? '在线' : '离线'}
                    </SelectItem>
                  ))}
                </SelectControl>
              </Field>
            ) : (
              <p role="status" className="attention text-sm">
                还没有可用设备 ·{' '}
                <Link to="/devices" hash="download-client" className="underline">
                  下载客户端并配对设备
                </Link>
              </p>
            )
          ) : null}

          {choice.distribution === 'package' && !isGitHubSource ? (
            <Field
              label="包内可执行程序（可选）"
              hint="通常留空即可；仅当命令入口名与包名不同时填写。"
            >
              <Input name="executable" placeholder="留空使用默认入口" />
            </Field>
          ) : null}

          {choice.fields.map((field) => (
            <Field
              key={field.key}
              label={`${field.name ?? field.valueHint ?? field.key}${field.isRequired ? ' *' : ''}`}
              hint={`${field.description ?? ''}${field.isRepeated ? ' 每行一个值。' : ''}`.trim() || undefined}
            >
              {field.choices ? (
                <SelectControl
                  name={field.key}
                  defaultValue={field.default ?? ''}
                  required={field.isRequired}
                >
                  <SelectItem value="">请选择</SelectItem>
                  {field.choices.map((option) => (
                    <SelectItem key={option} value={option}>
                      {option}
                    </SelectItem>
                  ))}
                </SelectControl>
              ) : field.isRepeated ? (
                <Textarea
                  name={field.key}
                  required={field.isRequired}
                  defaultValue={field.default}
                />
              ) : (
                <Input
                  name={field.key}
                  type={field.isSecret ? 'password' : 'text'}
                  autoComplete="off"
                  required={field.isRequired}
                  defaultValue={field.isSecret ? undefined : field.default}
                />
              )}
            </Field>
          ))}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button type="submit" disabled={busyMode !== null || missingDevice}>
              {busyMode === 'install' ? (
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
              ) : null}
              {busyMode === 'install' ? '正在安装并连接…' : '安装并连接'}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busyMode !== null || missingDevice}
              onClick={handlePreviewOnly}
            >
              {busyMode === 'preview' ? '正在生成预览…' : '预览配置 JSON'}
            </Button>
          </div>
        </form>
      )}

      {preview ? (
        <div className="rounded-md border bg-muted/20 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium">
              配置预览（版本 {detail.server.version}）
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setShowPreviewJson((prev) => !prev)}
            >
              {showPreviewJson ? '收起 JSON' : '展开 JSON'}
            </Button>
          </div>
          {preview.installationSource ? (
            <p className="mt-1 mb-0 text-xs text-muted-foreground" style={{ overflowWrap: 'anywhere' }}>
              最终安装源：
              {preview.installationSource.package?.source ??
                preview.installationSource.reason ??
                '无法识别唯一来源'}
            </p>
          ) : null}
          {showPreviewJson ? (
            <div className="mt-2">
              <Code value={preview.config} />
            </div>
          ) : null}
        </div>
      ) : null}

      {installed?.status === 'connected' ? (
        <div
          role="status"
          className="space-y-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs"
        >
          <p className="m-0 font-medium text-emerald-700 dark:text-emerald-300">
            已安装并连接成功
            {typeof installed.tools === 'number' ? `，发现 ${installed.tools} 个工具` : ''}。
          </p>
          <div className="flex flex-wrap gap-3">
            <Link to="/connections" className="font-medium text-primary hover:underline">
              查看连接和工具 →
            </Link>
            <Link to="/profiles" className="font-medium text-primary hover:underline">
              去分配给 Agent →
            </Link>
          </div>
        </div>
      ) : null}

      {installed?.status === 'saved_error' ? (
        <div
          role="status"
          className="space-y-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs"
        >
          <p className="m-0 font-medium text-amber-700 dark:text-amber-300">
            连接配置已保存，但初始化连接探测失败
          </p>
          {installed.message ? (
            <p className="m-0 text-muted-foreground">{installed.message}</p>
          ) : null}
          <Link to="/connections" className="inline-block font-medium text-primary hover:underline">
            前往连接页查看日志并重试 →
          </Link>
        </div>
      ) : null}
    </div>
  );
}
