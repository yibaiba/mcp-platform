import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { useEffect, useState } from 'react';
import { useDraftProtection } from '../../components/shared/useDraftProtection.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import type { ConnectorPreset, ConnectorAuthentication } from '@platform/contracts';
import {
  ArrowLeft,
  ArrowUpCircle,
  ChevronDown,
  Download,
  FileJson,
  Inbox,
  Network,
  Plus,
  RefreshCw,
  Search,
} from 'lucide-react';
import { PageHeader } from '../../components/shared/PageHeader.js';
import { ExportMcpJsonDialog } from './ExportMcpJsonDialog.js';
import { ImportConnections, type ImportMethod } from './ImportConnections.js';
import { PackageUpdate } from '../updates/PackageUpdate.js';
import { ConnectionSettings } from './ConnectionSettings.js';
import { Card } from '../../components/ui/card.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog.js';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '../../components/ui/sheet.js';
import { Tabs, TabsList, TabsPanel, TabsTab } from '../../components/ui/tabs.js';
import { api, type Connection, type Device } from '../../lib/api.js';
import { useMe } from '../../lib/me.js';
import { Input } from '../../components/ui/input.js';
import { Empty, Feedback, ListSkeleton, statusText } from '../../components/shared/Controls.js';
import { toast } from '../../components/shared/Toast.js';
import { ConnectionForm } from './ConnectionForm.js';
import { SftpForm } from './SftpForm.js';
import type { ConnectOutcome } from './connectNow.js';

const connectNotice = (outcome: ConnectOutcome): ConnectionNotice =>
  outcome.error
    ? { connectionId: outcome.connectionId, message: '已保存，未连接', error: outcome.error }
    : {
        connectionId: outcome.connectionId,
        message: `已保存并连接，读取到 ${outcome.tools ?? 0} 个工具`,
      };
import { ConnectorCatalog } from './ConnectorCatalog.js';
import { ConnectorForm } from './ConnectorForm.js';
import { ConnectionResult } from './ConnectionResult.js';
import { authorizeConnection } from './authorizationFlow.js';
import { authorizationResult } from './authorizationResult.js';
import {
  ConnectionItem,
  type ConnectionInspection,
  type ConnectionNotice,
} from './ConnectionItem.js';
import { ConnectionShares } from './ConnectionShares.js';
import { IncomingShares } from './IncomingShares.js';
import { ToolDefinitionReview } from '../tools/ToolDefinitionReview.js';

type AddTab = 'catalog' | 'custom' | 'sftp' | 'import';

/** One line when someone shared connections with you; the details open in a drawer. */
function SharedWithMe({
  devices,
  openExternal,
  onOpenExternalChange,
}: {
  devices: Device[];
  openExternal?: boolean;
  onOpenExternalChange?: (open: boolean) => void;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = openExternal ?? localOpen;
  const setOpen = (next: boolean) => {
    setLocalOpen(next);
    onOpenExternalChange?.(next);
  };
  const shares = useQuery({
    queryKey: ['incoming-shares'],
    queryFn: () => api<{ id: string; status: string }[]>('/shares'),
  });
  const items = shares.data ?? [];
  if (!items.length && !open) return null;
  const pending = items.filter((share) => share.status === 'pending').length;
  return (
    <>
      {items.length ? (
        <div className="shares-hint" role="status">
          <Inbox size={16} aria-hidden="true" />
          <span className="grow">
            {items.length} 个共享给我的连接{pending ? `，${pending} 个待配置` : ''}
          </span>
          <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
            查看
          </Button>
        </div>
      ) : null}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>共享给我的连接</SheetTitle>
            <SheetDescription>仅能使用所有者授权的工具和内容。</SheetDescription>
          </SheetHeader>
          <IncomingShares devices={devices} />
        </SheetContent>
      </Sheet>
    </>
  );
}

export default function ConnectionsPage() {
  const me = useMe();
  const isAdmin = me.data?.role === 'admin';
  const hash = useLocation({ select: (location) => location.hash });
  const navigate = useNavigate({ from: '/connections' });
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [location, setLocation] = useState('');
  const [editing, setEditing] = useState<Connection>();
  const [editingDirty, setEditingDirty] = useState(false);
  const protection = useDraftProtection(editingDirty);
  const [editAttempt, setEditAttempt] = useState<ConnectOutcome>();
  const closeEditor = () => {
    setEditing(undefined);
    setEditAttempt(undefined);
    setEditingDirty(false);
  };
  const [sharing, setSharing] = useState<Connection>();
  const [updatingPackage, setUpdatingPackage] = useState<Connection>();
  const [show, setShow] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [sharesOpen, setSharesOpen] = useState(false);
  const [addTab, setAddTab] = useState<AddTab>('catalog');
  const [importMethod, setImportMethod] = useState<ImportMethod>('mcpb');
  const [preset, setPreset] = useState<ConnectorPreset>();
  const [notice, setNotice] = useState<ConnectionNotice>();
  const [inspection, setInspection] = useState<ConnectionInspection>();
  const setResult = (result: unknown) => setInspection({ title: '连接设置结果', result });
  const queryClient = useQueryClient();
  const openAdd = (tab: AddTab = 'catalog', method: ImportMethod = 'mcpb') => {
    setPreset(undefined);
    setAddTab(tab);
    if (tab === 'import') setImportMethod(method);
    setShow(true);
  };
  useEffect(() => {
    // Onboarding links to #connector-catalog, #sftp, or #shares; open the matching drawer.
    if (hash === 'connector-catalog') {
      setPreset(undefined);
      setAddTab('catalog');
      setShow(true);
      void navigate({ hash: '', replace: true });
      return;
    }
    if (hash === 'sftp') {
      if (!me.isSuccess) return;
      setPreset(undefined);
      setAddTab(isAdmin ? 'sftp' : 'catalog');
      setShow(true);
      void navigate({ hash: '', replace: true });
      return;
    }
    if (hash === 'shares') {
      setSharesOpen(true);
      void navigate({ hash: '', replace: true });
    }
  }, [hash, isAdmin, me.isSuccess, navigate]);
  async function connectCreated(created: { id: string }, authentication: ConnectorAuthentication) {
    setShow(false);
    const say = (message: string, error: Error | null = null) =>
      setNotice({ connectionId: created.id, message, error });
    say(authentication === 'oauth' ? '正在准备授权…' : '正在连接…');
    try {
      if (authentication === 'oauth' && preset?.oauthRegistration) {
        setResult(await api(`/connections/${created.id}/oauth`));
        say('已保存。先把授权诊断中的回调地址登记到应用，再点「授权与账号」。');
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
      const text =
        authentication === 'oauth'
          ? authorizationResult(connected).url
            ? '正在前往授权页…'
            : '已授权'
          : '已连接';
      say(text);
      if (text !== '正在前往授权页…') toast.success(`连接${text}`);
    } catch (error) {
      say('已保存，未连接', error instanceof Error ? error : new Error(String(error)));
    } finally {
      await queryClient.invalidateQueries();
    }
  }
  const connections = useQuery({
    queryKey: ['connections'],
    queryFn: () => api<Connection[]>('/connections'),
    select: (rows) => rows.filter((row) => row.source !== 'library'),
    refetchInterval: (query) =>
      query.state.data?.some((connection) => connection.health?.recover) ? 5000 : false,
  });
  useEffect(() => {
    if (!hash.startsWith('connection-') || !connections.data?.length) return;
    const targetId = hash.slice('connection-'.length);
    if (!connections.data.some((connection) => connection.id === targetId)) return;
    setSearch('');
    setStatus('');
    setLocation('');
    const frame = requestAnimationFrame(() => {
      document.getElementById(hash)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [hash, connections.data]);
  const devices = useQuery({ queryKey: ['devices'], queryFn: () => api<Device[]>('/devices') });
  const packageUpdates = useQuery({
    queryKey: ['package-updates'],
    queryFn: () =>
      api<
        Record<
          string,
          {
            connectionId: string;
            name: string;
            manageable: boolean;
            canUpgrade: boolean;
            updateAvailable: boolean;
            latest: string | null;
            configured: string | null;
            rollbackVersion: string | null;
          }
        >
      >('/connections/package-updates'),
  });
  const checkAllUpdates = useMutation({
    mutationFn: () =>
      api<{
        checkedAt: string;
        total: number;
        updatesAvailable: number;
        statuses: Record<
          string,
          {
            connectionId: string;
            name: string;
            manageable: boolean;
            canUpgrade: boolean;
            updateAvailable: boolean;
            latest: string | null;
            configured: string | null;
            rollbackVersion: string | null;
          }
        >;
      }>('/connections/package-updates/check-all', { method: 'POST' }),
    onSuccess: (res) => {
      queryClient.setQueryData(['package-updates'], res.statuses);
      if (res.total === 0) {
        toast.info('当前没有可检查包版本的 npx / uvx MCP 连接');
      } else if (res.updatesAvailable > 0) {
        toast.success(`已检查 ${res.total} 个包连接，发现 ${res.updatesAvailable} 个可升级到新稳定版`);
      } else {
        toast.success(`已检查 ${res.total} 个包连接，全部均为最新稳定版`);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '批量检查更新失败');
    },
  });
  const manageableUpdateCount = Object.values(packageUpdates.data ?? {}).filter(
    (s) => s.manageable,
  ).length;
  const availablePackageUpdates = Object.values(packageUpdates.data ?? {}).filter(
    (s) => s.updateAvailable,
  );
  const deviceById = new Map(devices.data?.map((device) => [device.id, device]));
  const filtered = connections.data?.filter((connection) => {
    const device = connection.deviceId ? deviceById.get(connection.deviceId)?.name : '';
    const text = [connection.name, connection.url, device, connection.transport]
      .filter(Boolean)
      .join(' ')
      .toLocaleLowerCase();
    return (
      text.includes(search.trim().toLocaleLowerCase()) &&
      (!status || connection.status === status) &&
      (!location ||
        (location === 'device'
          ? Boolean(connection.deviceId)
          : !connection.deviceId && connection.adapter === location))
    );
  });
  const clearFilters = () => {
    setSearch('');
    setStatus('');
    setLocation('');
  };
  return (
    <>
      <PageHeader
        title="连接"
        actions={
          <div className="flex items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={<Button variant="outline" />}
                aria-label="更多连接操作"
              >
                更多
                {availablePackageUpdates.length > 0 ? (
                  <Badge variant="default" className="ml-0.5 h-4 px-1 text-[10px]">
                    {availablePackageUpdates.length}
                  </Badge>
                ) : null}
                <ChevronDown size={14} aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-48">
                <DropdownMenuItem onClick={() => openAdd('import', 'json')}>
                  <FileJson size={14} aria-hidden="true" />
                  导入 mcp.json
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={(connections.data?.length ?? 0) === 0}
                  onClick={() => setExportOpen(true)}
                >
                  <Download size={14} aria-hidden="true" />
                  导出 mcp.json
                </DropdownMenuItem>
                {manageableUpdateCount > 0 ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      disabled={checkAllUpdates.isPending}
                      onClick={() => checkAllUpdates.mutate()}
                    >
                      <RefreshCw
                        size={14}
                        className={checkAllUpdates.isPending ? 'animate-spin' : undefined}
                        aria-hidden="true"
                      />
                      <span className="grow">
                        {checkAllUpdates.isPending ? '正在检查更新…' : '检查全部更新'}
                      </span>
                      {availablePackageUpdates.length > 0 ? (
                        <Badge variant="default" className="text-[10px]">
                          {availablePackageUpdates.length}
                        </Badge>
                      ) : null}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
            <Button onClick={() => openAdd()}>
              <Plus aria-hidden="true" />
              添加连接
            </Button>
          </div>
        }
      />
      <Feedback error={connections.error ?? devices.error} />
      {availablePackageUpdates.length > 0 ? (
        <div className="attention flex-wrap" role="status">
          <ArrowUpCircle size={16} aria-hidden="true" />
          <span className="grow">
            有 {availablePackageUpdates.length} 个托管 MCP 服务检测到新稳定版：
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {availablePackageUpdates.slice(0, 4).map((u) => {
              const target = connections.data?.find((c) => c.id === u.connectionId);
              if (!target) return null;
              return (
                <Button
                  key={u.connectionId}
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => setUpdatingPackage(target)}
                >
                  <ArrowUpCircle size={12} aria-hidden="true" />
                  {u.name} → {u.latest}
                </Button>
              );
            })}
          </div>
        </div>
      ) : null}
      <SharedWithMe
        devices={devices.data ?? []}
        openExternal={sharesOpen}
        onOpenExternalChange={setSharesOpen}
      />
      <ToolDefinitionReview />
      {connections.data?.length ? (
        <div className="connection-filters" role="search" aria-label="筛选连接">
          <div className="search-field">
            <Search size={14} aria-hidden="true" />
            <Input
              type="search"
              aria-label="搜索连接"
              value={search}
              placeholder="搜索名称、地址或设备"
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <SelectControl aria-label="连接状态" value={status} onValueChange={setStatus}>
            <SelectItem value="">全部状态</SelectItem>
            <SelectItem value="connected">已连接</SelectItem>
            <SelectItem value="sleeping">休眠中</SelectItem>
            <SelectItem value="waiting_authorization">等待账号授权</SelectItem>
            <SelectItem value="disconnected">待连接</SelectItem>
            <SelectItem value="stopped">已停止</SelectItem>
            <SelectItem value="error">连接错误</SelectItem>
            {Array.from(new Set(connections.data.map((connection) => connection.status)))
              .filter(
                (value) =>
                  ![
                    'connected',
                    'sleeping',
                    'waiting_authorization',
                    'disconnected',
                    'stopped',
                    'error',
                  ].includes(value),
              )
              .map((value) => (
                <SelectItem key={value} value={value}>
                  {statusText(value)}
                </SelectItem>
              ))}
          </SelectControl>
          <SelectControl aria-label="运行位置" value={location} onValueChange={setLocation}>
            <SelectItem value="">全部位置</SelectItem>
            <SelectItem value="direct">平台服务器</SelectItem>
            <SelectItem value="pi">平台 Pi</SelectItem>
            <SelectItem value="device">设备</SelectItem>
          </SelectControl>
          <p role="status" className="filter-count">
            <span className="sr-only">显示 </span>
            {filtered?.length ?? 0} / {connections.data.length}
            <span className="sr-only"> 个连接</span>
          </p>
        </div>
      ) : null}
      <Card className="panel">
        {connections.data?.length && !filtered?.length ? (
          <Empty
            icon={Search}
            title="没有符合筛选条件的连接。"
            action={
              <Button variant="ghost" onClick={clearFilters}>
                清除筛选
              </Button>
            }
          />
        ) : null}
        {connections.data?.length ? (
          filtered?.map((connection) => (
            <ConnectionItem
              key={connection.id}
              connection={connection}
              devices={deviceById}
              packageUpdate={packageUpdates.data?.[connection.id]}
              notice={notice?.connectionId === connection.id ? notice : undefined}
              onNoticeDone={() => setNotice(undefined)}
              onShare={setSharing}
              onEdit={setEditing}
              onPackageUpdate={setUpdatingPackage}
              onInspect={setInspection}
            />
          ))
        ) : connections.isPending ? (
          <ListSkeleton />
        ) : connections.isSuccess ? (
          <Empty icon={Network} title="还没有连接">
            点击右上角「添加连接」，选择内置服务、填写自定义服务，或导入配置。
          </Empty>
        ) : null}
      </Card>
      <Sheet open={show} onOpenChange={setShow}>
        <SheetContent size="wide">
          <SheetHeader>
            <SheetTitle>{preset ? `添加 ${preset.name}` : '添加连接'}</SheetTitle>
            <SheetDescription>
              {preset ? '选择运行方式和认证信息，保存后自动连接。' : '选择服务来源。'}
            </SheetDescription>
          </SheetHeader>
          {preset ? (
            <div className="grid gap-4">
              <Button
                variant="ghost"
                size="sm"
                className="justify-self-start"
                onClick={() => setPreset(undefined)}
              >
                <ArrowLeft aria-hidden="true" />
                返回列表
              </Button>
              <ConnectorForm key={preset.id} preset={preset} onSaved={connectCreated} />
            </div>
          ) : (
            <Tabs value={addTab} onValueChange={(value) => setAddTab(value as AddTab)}>
              <TabsList aria-label="添加方式">
                <TabsTab value="catalog">内置</TabsTab>
                <TabsTab value="custom">自定义</TabsTab>
                {isAdmin ? <TabsTab value="sftp">SSH 文件传输（SFTP）</TabsTab> : null}
                <TabsTab value="import">导入</TabsTab>
              </TabsList>
              <TabsPanel value="catalog">
                <ConnectorCatalog
                  connections={connections.data ?? []}
                  onSelect={setPreset}
                  onManage={(connection) => {
                    setShow(false);
                    setEditing(connection);
                  }}
                />
              </TabsPanel>
              <TabsPanel value="custom">
                <ConnectionForm
                  devices={devices.data ?? []}
                  onConnected={(outcome) => {
                    setShow(false);
                    const next = connectNotice(outcome);
                    setNotice(next);
                    if (!outcome.error) toast.success(next.message);
                  }}
                />
              </TabsPanel>
              {isAdmin ? (
                <TabsPanel value="sftp">
                  <SftpForm
                    onConnected={(outcome) => {
                      setShow(false);
                      const next = connectNotice(outcome);
                      setNotice(next);
                      if (!outcome.error) toast.success(next.message);
                    }}
                  />
                </TabsPanel>
              ) : null}
              <TabsPanel value="import" keepMounted>
                <ImportConnections
                  devices={devices.data ?? []}
                  connections={connections.data ?? []}
                  initialMethod={importMethod}
                />
              </TabsPanel>
            </Tabs>
          )}
        </SheetContent>
      </Sheet>
      <Dialog
        open={Boolean(inspection)}
        onOpenChange={(open) => {
          if (!open) setInspection(undefined);
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{inspection?.title}</DialogTitle>
            <DialogDescription>本次操作的实际返回。</DialogDescription>
          </DialogHeader>
          {inspection ? <ConnectionResult result={inspection.result} /> : null}
        </DialogContent>
      </Dialog>
      <Dialog
        open={Boolean(updatingPackage)}
        onOpenChange={(open) => {
          if (!open) setUpdatingPackage(undefined);
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ArrowUpCircle size={17} className="text-primary" aria-hidden="true" />
              MCP 包版本与安全更新：{updatingPackage?.name}
            </DialogTitle>
            <DialogDescription>
              查看当前配置版本与最新稳定版，一键安全升级并在升级后自动刷新工具与防 Rug-Pull 校验；随时支持一键回滚。
            </DialogDescription>
          </DialogHeader>
          {updatingPackage ? (
            <PackageUpdate
              id={updatingPackage.id}
              onMutated={() => {
                void queryClient.invalidateQueries({ queryKey: ['connections'] });
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
      <Sheet
        open={Boolean(editing)}
        onOpenChange={(open) => {
          if (!open) protection.requestDiscard(closeEditor);
        }}
      >
        <SheetContent size="wide">
          <SheetHeader>
            <SheetTitle>编辑连接</SheetTitle>
            <SheetDescription>
              正在编辑「{editing?.name}」。保存后结束现有会话，后续调用按新配置执行。
            </SheetDescription>
          </SheetHeader>
          {editing ? (
            <ConnectionSettings
              key={`${editing.id}:${editing.revision}`}
              connection={editing}
              lastAttempt={editAttempt}
              onDirtyChange={setEditingDirty}
              onPackageMutated={async () => {
                if (!editing) return;
                const fresh = await api<Connection>(`/connections/${editing.id}`);
                setEditing(fresh);
              }}
              onSaved={async (outcome) => {
                if (!outcome.error) {
                  closeEditor();
                  const next = connectNotice(outcome);
                  setNotice(next);
                  toast.success(next.message);
                  return;
                }
                // Stay in the editor with the saved values so the address can be fixed again.
                const fresh = await api<Connection>(`/connections/${outcome.connectionId}`);
                setEditingDirty(false);
                setEditAttempt(outcome);
                setEditing(fresh);
              }}
            />
          ) : null}
        </SheetContent>
      </Sheet>
      {protection.confirmation}
      <Sheet
        open={Boolean(sharing)}
        onOpenChange={(open) => {
          if (!open) setSharing(undefined);
        }}
      >
        <SheetContent>
          <SheetHeader>
            <SheetTitle>共享 {sharing?.name}</SheetTitle>
            <SheetDescription>按接收账号授予能力，并选择凭证使用方式。</SheetDescription>
          </SheetHeader>
          {sharing && <ConnectionShares connectionId={sharing.id} />}
        </SheetContent>
      </Sheet>
      <ExportMcpJsonDialog open={exportOpen} onOpenChange={setExportOpen} />
      <p className="page-footnote">
        找不到需要的服务？去 <Link to="/market">市场</Link> 搜索。
      </p>
    </>
  );
}
