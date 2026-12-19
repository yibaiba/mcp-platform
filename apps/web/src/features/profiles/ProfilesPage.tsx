import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpRight,
  Bot,
  ChevronRight,
  LoaderCircle,
  MoreHorizontal,
  Play,
  Plus,
  Scissors,
  Search,
  ShieldAlert,
  ShieldCheck,
  Wrench,
} from 'lucide-react';
import { PageHeader } from '../../components/shared/PageHeader.js';
import { DiscoveryEditor } from './DiscoveryEditor.js';
import { CatalogEditor } from './CatalogEditor.js';
import { WorkspacePage } from './WorkspacePage.js';
import { Badge } from '../../components/ui/badge.js';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { ConfirmDialog } from '../../components/shared/ConfirmDialog.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { toast } from '../../components/shared/Toast.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '../../components/ui/sheet.js';
import {
  api,
  json,
  profileUpdate,
  type Connection,
  type ContentEntry,
  type Device,
  type Profile,
  type Tool,
} from '../../lib/api.js';
import { ProfilePermissionsEditor } from './ProfilePermissionsEditor.js';
import { ClientExportBody } from './ClientExport.js';
import { ProfileAccess, type AccessKey, type IssuedAccess } from './ProfileAccess.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { Code, Empty, Feedback, Field, ListSkeleton } from '../../components/shared/Controls.js';
import { ToolRunner } from '../tools/ToolRunner.js';
import { executionLocation, identityLabel } from '../tools/toolCatalog.js';

type Drawer =
  | { kind: 'create' }
  | { kind: 'edit'; profile: Profile }
  | { kind: 'access'; profile: Profile; permissionsSaved?: boolean }
  | { kind: 'catalog'; profile: Profile }
  | { kind: 'discovery'; profile: Profile }
  | { kind: 'quick-test'; profile: Profile };

type GuardrailsSummary = {
  approvalEnabled: boolean;
  dlpEnabled: boolean;
  dlpMode: 'mask' | 'block';
  quotasEnabled: boolean;
  activeQuotaRules: number;
  circuitBreakerEnabled: boolean;
  openCircuits: number;
  activeChannels: number;
  pendingApprovals: number;
  approvedCalls24h: number;
  blockedCalls24h: number;
  dlpRedactions24h: number;
};

const RECOMMENDED_TRIM_THRESHOLD = 16384;
const RECOMMENDED_TRIM_RETAIN = 4096;

function formatKb(bytes: number): string {
  return bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`;
}

export default function ProfilesPage() {
  const profiles = useQuery({ queryKey: ['profiles'], queryFn: () => api<Profile[]>('/profiles') });
  const tools = useQuery({ queryKey: ['tools'], queryFn: () => api<Tool[]>('/tools') });
  const catalog = useQuery({
    queryKey: ['catalog'],
    queryFn: () => api<ContentEntry[]>('/catalog'),
  });
  const connections = useQuery({
    queryKey: ['connections'],
    queryFn: () => api<Connection[]>('/connections'),
  });
  // Shared connections are valid sources too (「共享给我」 → 新建 / 加到已有 Agent).
  const shares = useQuery({
    queryKey: ['incoming-shares'],
    queryFn: () => api<{ connectionId: string; name: string }[]>('/shares'),
  });
  const keys = useQuery({
    queryKey: ['keys'],
    queryFn: () => api<AccessKey[]>('/profiles/keys/all'),
  });
  const { workspace, connectionId } = useSearch({ from: '/profiles' });
  const hash = useLocation({ select: (location) => location.hash });
  const navigate = useNavigate({ from: '/profiles' });
  const [drawer, setDrawer] = useState<Drawer>();
  const [key, setKey] = useState<IssuedAccess>();
  const [search, setSearch] = useState('');
  const [deleting, setDeleting] = useState<Profile>();
  const [deleteError, setDeleteError] = useState<Error | null>(null);
  const queryClient = useQueryClient();

  const workspaceProfile = workspace
    ? profiles.data?.find((item) => item.id === workspace)
    : undefined;

  const handleDeleteProfile = async () => {
    if (!deleting) return;
    const target = deleting;
    setDeleting(undefined);
    setDeleteError(null);
    try {
      await api(`/profiles/${target.id}`, { method: 'DELETE' });
      await queryClient.invalidateQueries();
      toast.success(`已删除 Agent「${target.name}」`);
    } catch (error) {
      setDeleteError(error instanceof Error ? error : new Error(String(error)));
    }
  };

  const drawerProfile =
    drawer && 'profile' in drawer
      ? (profiles.data?.find((item) => item.id === drawer.profile.id) ?? drawer.profile)
      : undefined;
  const editing = drawer?.kind === 'edit' ? drawerProfile : undefined;
  const close = () => setDrawer(undefined);

  useEffect(() => {
    // Onboarding links to #create-profile; open the drawer instead of scrolling to a form.
    if (hash !== 'create-profile') return;
    setDrawer({ kind: 'create' });
    void navigate({ hash: '', replace: true, search: (previous) => previous });
  }, [hash, navigate]);

  const source =
    connections.data?.find((connection) => connection.id === connectionId) ??
    shares.data?.find((share) => share.connectionId === connectionId);
  const toolIdsKnown = new Set(tools.data?.map((tool) => tool.id));

  // Agent 详情 shares this page's drawers so 编辑权限 / 接入客户端 open in place.
  const list = workspace ? (
    <div className="space-y-5">
      <WorkspacePage
        profileId={workspace}
        onBack={() => void navigate({ search: {} })}
        onEdit={(profile) => setDrawer({ kind: 'edit', profile })}
        onAccess={(profile) => setDrawer({ kind: 'access', profile })}
        onDiscovery={(profile) => setDrawer({ kind: 'discovery', profile })}
      />
      {workspaceProfile ? (
        <AgentQuickControls
          profile={workspaceProfile}
          tools={tools.data ?? []}
          connections={connections.data ?? []}
          onOpenDiscovery={() => setDrawer({ kind: 'discovery', profile: workspaceProfile })}
          onOpenQuickTest={() => setDrawer({ kind: 'quick-test', profile: workspaceProfile })}
        />
      ) : null}
    </div>
  ) : (
    <>
      <PageHeader
        title="Agent"
        actions={
          <Button onClick={() => setDrawer({ kind: 'create' })}>
            <Plus aria-hidden="true" />
            新建 Agent
          </Button>
        }
      />
      <Feedback
        error={
          deleteError ??
          profiles.error ??
          tools.error ??
          keys.error ??
          connections.error ??
          catalog.error
        }
      />
      {connectionId ? (
        <section className="mb-4 rounded-lg border bg-muted/30 p-4" aria-label="连接授权引导">
          <h2 className="text-sm font-medium">为「{source?.name ?? '所选连接'}」分配权限</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            选择下方已有 Agent 分配权限，或新建 Agent。保存后可直接获取客户端接入配置。
          </p>
          {connections.isSuccess && shares.isSuccess && !source ? (
            <p role="alert" className="mt-2 text-sm text-destructive">
              来源连接已不可用，请确认连接是否仍存在或仍获共享授权。
            </p>
          ) : null}
        </section>
      ) : null}
      {profiles.data?.length ? (
        <div className="connection-filters" role="search" aria-label="搜索 Agent">
          <div className="search-field">
            <Search size={14} aria-hidden="true" />
            <Input
              type="search"
              aria-label="搜索 Agent"
              value={search}
              placeholder="搜索 Agent 名称或指令"
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        </div>
      ) : null}
      <Card id="agent-configurations" className="panel scroll-mt-6">
        {profiles.isPending ? <ListSkeleton /> : null}
        {(() => {
          const query = search.trim().toLocaleLowerCase();
          const filteredProfiles =
            profiles.data?.filter((profile) =>
              query
                ? `${profile.name} ${profile.instructions}`.toLocaleLowerCase().includes(query)
                : true,
            ) ?? [];
          if (!profiles.data?.length) {
            return profiles.isSuccess ? (
              <Empty
                icon={Bot}
                title="还没有 Agent"
                action={
                  <Button variant="outline" onClick={() => setDrawer({ kind: 'create' })}>
                    新建 Agent
                  </Button>
                }
              >
                选择允许使用的工具，再生成客户端接入配置。
              </Empty>
            ) : null;
          }
          if (!filteredProfiles.length) {
            return (
              <Empty
                variant="filtered"
                icon={Bot}
                title="没有匹配的 Agent"
                action={
                  <Button variant="outline" size="sm" onClick={() => setSearch('')}>
                    清除搜索
                  </Button>
                }
              />
            );
          }
          return filteredProfiles.map((profile) => {
            const activeKeys =
              keys.data?.filter((k) => k.profileId === profile.id && !k.revoked).length ?? 0;
            return (
              <div className="profile-row" key={profile.id}>
                <button
                  type="button"
                  className="profile-open"
                  onClick={() => void navigate({ search: { workspace: profile.id } })}
                >
                  <strong>{profile.name}</strong>
                  <small>
                    {profile.toolIds.length} 工具 · {profile.skillVersionIds.length} Skills ·{' '}
                    {keys.isPending
                      ? '密钥加载中'
                      : keys.isError
                        ? '密钥读取失败'
                        : activeKeys
                          ? `${activeKeys} 个密钥`
                          : '未生成密钥'}
                    {profile.deploymentState !== 'ready' ? ' · 批量配置待处理' : ''}
                    {profile.resultPresentation?.enabled ? ' · 大结果省 Token 已开' : ''}
                    {profile.discoveryMode === 'code'
                      ? ` · Code Mode（${
                          profile.searchOptions.strategy === 'lexical'
                            ? '本地词法'
                            : profile.searchOptions.strategy === 'hnsw'
                              ? 'HNSW'
                              : '精确向量'
                        }）`
                      : profile.discoveryMode === 'search'
                        ? ` · 智能发现（${
                            profile.searchOptions.strategy === 'lexical'
                              ? '本地词法'
                              : profile.searchOptions.strategy === 'hnsw'
                                ? 'HNSW'
                                : '精确向量'
                          }）`
                        : ''}
                    {tools.isSuccess && profile.toolIds.some((id) => !toolIdsKnown.has(id)) ? (
                      <span className="text-destructive">
                        {' '}
                        · {profile.toolIds.filter((id) => !toolIdsKnown.has(id)).length}{' '}
                        个工具已失效（共享已取消或工具已移除）
                      </span>
                    ) : null}
                  </small>
                  <ChevronRight size={16} aria-hidden="true" className="profile-chevron" />
                </button>
                <div className="profile-actions">
                  <Button
                    variant={connectionId ? 'default' : 'outline'}
                    onClick={() => setDrawer({ kind: 'edit', profile })}
                  >
                    {connectionId ? '分配权限' : '编辑权限'}
                  </Button>
                  <Button variant="outline" onClick={() => setDrawer({ kind: 'access', profile })}>
                    接入客户端
                  </Button>
                </div>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={<Button variant="ghost" size="icon" />}
                    aria-label={`${profile.name} 更多操作`}
                  >
                    <MoreHorizontal aria-hidden="true" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-44">
                    <DropdownMenuItem onClick={() => setDrawer({ kind: 'quick-test', profile })}>
                      <Play /> 快速试跑工具
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => setDrawer({ kind: 'catalog', profile })}>
                      工具名称与描述
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => setDrawer({ kind: 'discovery', profile })}>
                      智能发现与裁剪
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onClick={() => void navigate({ search: { workspace: profile.id } })}
                    >
                      Agent 详情
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      className="text-destructive focus:text-destructive"
                      onClick={() => setDeleting(profile)}
                    >
                      删除 Agent
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            );
          });
        })()}
      </Card>
      <ConfirmDialog
        danger
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open) setDeleting(undefined);
        }}
        title={`删除 Agent「${deleting?.name ?? ''}」？`}
        description="将撤销该 Agent 的全部接入密钥与 OAuth 授权，已接入客户端会立即失效，此操作不可撤销。"
        confirmLabel="确认删除"
        onConfirm={() => void handleDeleteProfile()}
      />
    </>
  );

  return (
    <>
      {list}
      <Sheet
        open={Boolean(drawer)}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <SheetContent
          size={
            drawer &&
            ['discovery', 'edit', 'create', 'catalog', 'quick-test'].includes(drawer.kind)
              ? 'wide'
              : 'default'
          }
        >
          <SheetHeader>
            <SheetTitle>
              {drawer?.kind === 'create'
                ? '新建 Agent'
                : drawer?.kind === 'edit'
                  ? `编辑：${drawerProfile?.name ?? drawer.profile.name}`
                  : drawer?.kind === 'access'
                    ? `接入客户端 · ${drawerProfile?.name ?? drawer.profile.name}`
                    : drawer?.kind === 'catalog'
                      ? `工具名称与描述 · ${drawerProfile?.name ?? drawer.profile.name}`
                      : drawer?.kind === 'discovery'
                        ? `智能发现 · ${drawerProfile?.name ?? drawer.profile.name}`
                        : drawer?.kind === 'quick-test'
                          ? `快速试跑工具 · ${drawerProfile?.name ?? drawer.profile.name}`
                          : ''}
            </SheetTitle>
            <SheetDescription>
              {drawer?.kind === 'create' || drawer?.kind === 'edit'
                ? '勾选允许这个 Agent 使用的工具和内容。'
                : drawer?.kind === 'access'
                  ? '复制配置到客户端；密钥只在生成时显示。'
                  : drawer?.kind === 'catalog'
                    ? '修改对外名称、描述和可选参数；授权仍关联原工具。'
                    : drawer?.kind === 'discovery'
                      ? '搜索模式只展示发现工具和钉选工具，不会唤醒休眠连接。'
                      : drawer?.kind === 'quick-test'
                        ? '使用此 Agent 的权限与身份直接试跑单个已授权工具；不会自动执行。'
                        : ''}
            </SheetDescription>
          </SheetHeader>
          {drawer?.kind === 'create' || drawer?.kind === 'edit' ? (
            <ProfilePermissionsEditor
              key={editing?.id ?? 'new'}
              editing={editing}
              connectionId={connectionId}
              onSaved={(profile) => setDrawer({ kind: 'access', profile, permissionsSaved: true })}
            />
          ) : null}
          {drawer?.kind === 'access' && drawerProfile ? (
            <ProfileAccess
              profile={drawerProfile}
              connectionId={connectionId}
              permissionsSaved={drawer.permissionsSaved}
              onIssued={setKey}
            />
          ) : null}
          {drawer?.kind === 'catalog' && drawerProfile ? (
            <CatalogEditor
              key={drawerProfile.id}
              profile={drawerProfile}
              tools={tools.data ?? []}
              entries={catalog.data ?? []}
              connections={connections.data ?? []}
              close={close}
            />
          ) : null}
          {drawer?.kind === 'discovery' && drawerProfile ? (
            <DiscoveryEditor
              key={drawerProfile.id}
              profile={drawerProfile}
              tools={tools.data ?? []}
              close={close}
            />
          ) : null}
          {drawer?.kind === 'quick-test' && drawerProfile ? (
            <QuickTestToolDrawer
              key={drawerProfile.id}
              profile={drawerProfile}
              connections={connections.data ?? []}
              onEditPermissions={() => setDrawer({ kind: 'edit', profile: drawerProfile })}
              onClose={close}
            />
          ) : null}
        </SheetContent>
      </Sheet>
      <Dialog
        open={Boolean(key)}
        onOpenChange={(open) => {
          if (!open) setKey(undefined);
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>接入密钥已生成</DialogTitle>
            <DialogDescription>
              密钥只显示这一次。复制后请在客户端确认工具列表。
              {key?.revoked?.length ? `已撤销这个 Agent 的 ${key.revoked.length} 把旧密钥。` : ''}
            </DialogDescription>
          </DialogHeader>
          {key ? (
            <ol className="key-steps">
              <li>
                <h3>选择客户端并复制配置</h3>
                <ClientExportBody issued={key.exports} />
              </li>
              <li>
                <h3>粘贴到客户端的 MCP 设置后关闭</h3>
                <Button onClick={() => setKey(undefined)}>关闭密钥窗口</Button>
              </li>
              <li>
                <Link
                  to="/tools"
                  search={{ profileId: key.profileId, connectionId }}
                  onClick={() => {
                    setKey(undefined);
                    close();
                  }}
                  className="inline-flex min-h-11 items-center text-primary hover:underline"
                >
                  以此 Agent 测试工具
                </Link>
                <p className="text-sm text-muted-foreground">
                  测试只在你选择工具并点击执行后开始。
                </p>
              </li>
              <li>
                <Disclosure title="查看原始返回">
                  <Code value={key} />
                </Disclosure>
              </li>
            </ol>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

function AgentQuickControls({
  profile,
  tools,
  connections,
  onOpenDiscovery,
  onOpenQuickTest,
}: {
  profile: Profile;
  tools: Tool[];
  connections: Connection[];
  onOpenDiscovery: () => void;
  onOpenQuickTest: () => void;
}) {
  const queryClient = useQueryClient();
  const trimEnabled = Boolean(profile.resultPresentation?.enabled);
  const currentThreshold = profile.resultPresentation?.thresholdBytes ?? RECOMMENDED_TRIM_THRESHOLD;
  const currentRetain = profile.resultPresentation?.retainBytes ?? RECOMMENDED_TRIM_RETAIN;

  const trimMutation = useMutation({
    mutationFn: async (nextEnabled: boolean) => {
      const nextPresentation = nextEnabled
        ? {
            enabled: true,
            thresholdBytes: RECOMMENDED_TRIM_THRESHOLD,
            retainBytes: RECOMMENDED_TRIM_RETAIN,
            ...(profile.resultPresentation?.strategy
              ? { strategy: profile.resultPresentation.strategy }
              : {}),
          }
        : {
            enabled: false,
            thresholdBytes: currentThreshold,
            retainBytes: Math.min(currentRetain, currentThreshold),
            ...(profile.resultPresentation?.strategy
              ? { strategy: profile.resultPresentation.strategy }
              : {}),
          };
      return api<Profile>(`/profiles/${profile.id}`, {
        method: 'PUT',
        body: json(profileUpdate(profile, { resultPresentation: nextPresentation })),
      });
    },
    onSuccess: async (_saved, nextEnabled) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['profiles'] }),
        queryClient.invalidateQueries({ queryKey: ['profile', profile.id] }),
      ]);
      toast.success(
        nextEnabled
          ? '已开启大结果自动裁剪省 Token（阈值 16 KB，保留 4 KB）'
          : '已关闭大结果自动裁剪',
      );
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : '更新大结果裁剪设置失败');
    },
  });

  const guardrails = useQuery({
    queryKey: ['guardrails-summary'],
    queryFn: () => api<GuardrailsSummary>('/guardrails/summary'),
    retry: false,
  });

  const agentConnectionIds = useMemo(() => {
    const toolSet = new Set(profile.toolIds);
    return new Set(
      tools.filter((tool) => toolSet.has(tool.id)).map((tool) => tool.connectionId),
    );
  }, [profile.toolIds, tools]);

  const ownAgentConnections = useMemo(
    () => connections.filter((conn) => agentConnectionIds.has(conn.id)),
    [agentConnectionIds, connections],
  );
  const pinnedConnectionsCount = ownAgentConnections.filter((conn) => conn.pinToolDefinitions).length;

  return (
    <div className="grid gap-4 md:grid-cols-2">
      <Card className="panel padded flex flex-col justify-between gap-4">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Scissors size={16} className="text-primary shrink-0" aria-hidden="true" />
              <h2 className="m-0 text-sm font-medium">大结果自动裁剪省 Token</h2>
            </div>
            <Badge
              variant={trimEnabled ? 'secondary' : 'outline'}
              className={
                trimEnabled
                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : 'text-muted-foreground'
              }
            >
              {trimEnabled
                ? `已开启 · ${formatKb(currentThreshold)} → ${formatKb(currentRetain)}`
                : '未开启'}
            </Badge>
          </div>
          <p className="m-0 text-xs leading-relaxed text-muted-foreground">
            工具返回超过 16 KB 的长文本时自动节选保留 4 KB 关键内容，完整原文转存产物按需读取，避免单次调用撑爆上下文。
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              role="switch"
              aria-checked={trimEnabled}
              aria-label="大结果自动裁剪省 Token"
              disabled={trimMutation.isPending}
              onClick={() => trimMutation.mutate(!trimEnabled)}
              className={`inline-flex h-8 items-center gap-2 rounded-full border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                trimEnabled
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-800 hover:bg-emerald-500/20 dark:text-emerald-200'
                  : 'border-border bg-background text-foreground hover:bg-muted'
              }`}
            >
              <span
                aria-hidden="true"
                className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                  trimEnabled ? 'bg-emerald-600 dark:bg-emerald-500' : 'bg-muted-foreground/30'
                }`}
              >
                <span
                  className={`inline-block size-3 rounded-full bg-white shadow-xs transition-transform ${
                    trimEnabled ? 'translate-x-3.5' : 'translate-x-0.5'
                  }`}
                />
              </span>
              {trimMutation.isPending ? (
                <LoaderCircle
                  size={12}
                  className="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : null}
              {trimEnabled ? '已开启' : '一键开启'}
            </button>
            <Button type="button" variant="ghost" size="sm" onClick={onOpenDiscovery}>
              细调策略
            </Button>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={onOpenQuickTest}>
            <Play size={13} aria-hidden="true" />
            快速试跑工具
          </Button>
        </div>
      </Card>

      <Card className="panel padded flex flex-col justify-between gap-4">
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {guardrails.data?.pendingApprovals || guardrails.data?.openCircuits ? (
                <ShieldAlert size={16} className="text-amber-500 shrink-0" aria-hidden="true" />
              ) : (
                <ShieldCheck size={16} className="text-primary shrink-0" aria-hidden="true" />
              )}
              <h2 className="m-0 text-sm font-medium">安全策略状态</h2>
            </div>
            {guardrails.data?.pendingApprovals ? (
              <Badge
                variant="outline"
                className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
              >
                待审批 {guardrails.data.pendingApprovals}
              </Badge>
            ) : null}
          </div>

          {guardrails.isPending ? (
            <p className="m-0 text-xs text-muted-foreground">正在读取安全防火墙策略…</p>
          ) : guardrails.error ? (
            <p className="m-0 text-xs text-muted-foreground">
              暂未获取到全局安全策略摘要，可前往安全中心查看。
            </p>
          ) : guardrails.data ? (
            <div className="flex flex-wrap gap-1.5">
              <Badge
                variant={guardrails.data.approvalEnabled ? 'secondary' : 'outline'}
                className="font-normal"
              >
                审批防火墙：{guardrails.data.approvalEnabled ? '已开启' : '未开启'}
              </Badge>
              <Badge
                variant={guardrails.data.dlpEnabled ? 'secondary' : 'outline'}
                className="font-normal"
              >
                DLP 脱敏：
                {guardrails.data.dlpEnabled
                  ? guardrails.data.dlpMode === 'block'
                    ? '拦截模式'
                    : '脱敏模式'
                  : '未开启'}
              </Badge>
              <Badge
                variant={
                  ownAgentConnections.length > 0 &&
                  pinnedConnectionsCount === ownAgentConnections.length
                    ? 'secondary'
                    : 'outline'
                }
                className="font-normal"
              >
                防 Rug-Pull：
                {ownAgentConnections.length > 0
                  ? `${pinnedConnectionsCount}/${ownAgentConnections.length} 连接已锁`
                  : '暂无自有连接'}
              </Badge>
              {guardrails.data.openCircuits > 0 ? (
                <Badge variant="destructive" className="font-normal">
                  已熔断 {guardrails.data.openCircuits} 个工具
                </Badge>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
          <span className="text-xs text-muted-foreground">
            {guardrails.data
              ? `24h 拦截 ${guardrails.data.blockedCalls24h} 次 · DLP 脱敏 ${guardrails.data.dlpRedactions24h} 次`
              : '统一治理高危审批、DLP 脱敏与限流熔断'}
          </span>
          <Button
            variant="outline"
            size="sm"
            render={<Link to="/tools" search={{ tab: 'guardrails' }} />}
          >
            前往安全防火墙
            <ArrowUpRight size={13} aria-hidden="true" />
          </Button>
        </div>
      </Card>
    </div>
  );
}

function QuickTestToolDrawer({
  profile,
  connections,
  onEditPermissions,
  onClose,
}: {
  profile: Profile;
  connections: Connection[];
  onEditPermissions: () => void;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState('');
  const [selectedToolId, setSelectedToolId] = useState('');

  const agentTools = useQuery({
    queryKey: ['tools', profile.id],
    queryFn: () =>
      api<{ tools: Tool[] }>(`/profiles/${profile.id}/agent/catalog`).then((res) => res.tools),
  });
  const devices = useQuery({
    queryKey: ['devices'],
    queryFn: () => api<Device[]>('/devices'),
  });

  const connectionById = useMemo(
    () => new Map(connections.map((item) => [item.id, item])),
    [connections],
  );
  const deviceById = useMemo(
    () => new Map((devices.data ?? []).map((item) => [item.id, item])),
    [devices.data],
  );

  const availableTools = useMemo(() => {
    const q = filter.trim().toLocaleLowerCase();
    return (agentTools.data ?? []).filter((tool) => {
      if (!q) return true;
      return `${tool.name} ${tool.exposedName ?? ''} ${tool.definition.description ?? ''}`
        .toLocaleLowerCase()
        .includes(q);
    });
  }, [agentTools.data, filter]);

  const selectedTool =
    availableTools.find((tool) => tool.id === selectedToolId) ??
    availableTools.find((tool) => !tool.unavailable) ??
    availableTools[0];
  const selectedConnection = selectedTool
    ? connectionById.get(selectedTool.connectionId)
    : undefined;

  if (agentTools.isPending) {
    return <ListSkeleton rows={3} />;
  }

  if (agentTools.error) {
    return <Feedback error={agentTools.error} onRetry={() => agentTools.refetch()} />;
  }

  if (!agentTools.data?.length) {
    return (
      <Empty
        icon={Wrench}
        title="还没有授权任何工具"
        action={
          <Button variant="outline" onClick={onEditPermissions}>
            去分配权限
          </Button>
        }
      >
        先为「{profile.name}」勾选允许使用的工具，再回来快速试跑。
      </Empty>
    );
  }

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3 rounded-lg border border-border/70 bg-muted/20 p-3">
        <div className="min-w-[200px] flex-1 space-y-2">
          {agentTools.data.length > 6 ? (
            <div className="relative">
              <Input
                type="search"
                aria-label="筛选已授权工具"
                placeholder={`筛选 ${agentTools.data.length} 个已授权工具…`}
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </div>
          ) : null}
          <Field label="选择要试跑的工具">
            <SelectControl
              value={selectedTool?.id ?? ''}
              onValueChange={(next) => setSelectedToolId(next)}
            >
              {availableTools.map((tool) => (
                <SelectItem key={tool.id} value={tool.id}>
                  {tool.exposedName ?? tool.name}
                  {tool.unavailable ? '（暂不可用）' : ''}
                </SelectItem>
              ))}
            </SelectControl>
          </Field>
        </div>
        <Button
          variant="ghost"
          size="sm"
          render={
            <Link
              to="/tools"
              search={{ profileId: profile.id, toolId: selectedTool?.id }}
              onClick={onClose}
            />
          }
        >
          完整调试台
          <ArrowUpRight size={13} aria-hidden="true" />
        </Button>
      </div>

      {selectedTool ? (
        <ToolRunner
          key={`${profile.id}:${selectedTool.id}`}
          selected={selectedTool}
          profileId={profile.id}
          location={
            selectedConnection ? executionLocation(selectedConnection, deviceById) : '共享连接'
          }
          identity={
            selectedConnection ? identityLabel(selectedConnection, profile) : 'Agent 授权身份'
          }
        />
      ) : (
        <Empty
          variant="filtered"
          title="没有匹配的工具"
          action={
            <Button variant="outline" size="sm" onClick={() => setFilter('')}>
              清除筛选
            </Button>
          }
        />
      )}
    </div>
  );
}
