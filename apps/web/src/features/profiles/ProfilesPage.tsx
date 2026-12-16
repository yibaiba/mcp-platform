import { PageHeader } from '../../components/shared/PageHeader.js';
import { DiscoveryEditor } from './DiscoveryEditor.js';
import { CatalogEditor } from './CatalogEditor.js';
import { WorkspacePage } from './WorkspacePage.js';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, ChevronRight, MoreHorizontal, Plus, Search } from 'lucide-react';
import { ConfirmDialog } from '../../components/shared/ConfirmDialog.js';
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
import { api, type Tool, type Profile, type Connection, type ContentEntry } from '../../lib/api.js';
import { ProfilePermissionsEditor } from './ProfilePermissionsEditor.js';
import { ClientExportBody } from './ClientExport.js';
import { ProfileAccess, type AccessKey, type IssuedAccess } from './ProfileAccess.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { Code, Empty, Feedback, ListSkeleton } from '../../components/shared/Controls.js';

type Drawer =
  | { kind: 'create' }
  | { kind: 'edit'; profile: Profile }
  | { kind: 'access'; profile: Profile; permissionsSaved?: boolean }
  | { kind: 'catalog'; profile: Profile }
  | { kind: 'discovery'; profile: Profile };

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
    <WorkspacePage
      profileId={workspace}
      onBack={() => void navigate({ search: {} })}
      onEdit={(profile) => setDrawer({ kind: 'edit', profile })}
      onAccess={(profile) => setDrawer({ kind: 'access', profile })}
      onDiscovery={(profile) => setDrawer({ kind: 'discovery', profile })}
    />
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
                  <DropdownMenuContent align="end" className="min-w-40">
                    <DropdownMenuItem onClick={() => setDrawer({ kind: 'catalog', profile })}>
                      工具名称与描述
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => setDrawer({ kind: 'discovery', profile })}>
                      智能发现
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
            drawer && ['discovery', 'edit', 'create', 'catalog'].includes(drawer.kind)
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
