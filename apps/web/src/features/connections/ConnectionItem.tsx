import { useState } from 'react';
import { connectorPresets } from '@platform/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  ArrowUpCircle,
  Check,
  Copy,
  Info,
  KeyRound,
  LoaderCircle,
  MoreHorizontal,
  Plug,
  PowerOff,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldCheck,
  ShieldOff,
  Terminal,
  Wrench,
} from 'lucide-react';
import { toast } from '../../components/shared/Toast.js';
import { api, ApiError, json, type Connection, type Device } from '../../lib/api.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import {
  date,
  Feedback,
  InlineStatus,
  relativeTime,
  Status,
} from '../../components/shared/Controls.js';
import { Badge } from '../../components/ui/badge.js';
import { Hint } from '../../components/ui/tooltip.js';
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
import { AuthorizationBindings } from './AuthorizationBindings.js';
import { ConfirmDialog } from '../../components/shared/ConfirmDialog.js';
import { ConnectorIcon } from './ConnectorIcon.js';
import { executionLocation } from '../tools/toolCatalog.js';
import { ConnectionRecovery } from './ConnectionRecovery.js';
import { ConnectionStatusMessage } from './ConnectionStatusMessage.js';
import { connectionLocation } from './connectionHints.js';

type Operation = { label: string; action: () => Promise<unknown>; inspect?: boolean };
export type ConnectionInspection = { title: string; result: unknown };
/** Result of adding or authorizing a connection, shown on its own row. */
export type ConnectionNotice = { connectionId: string; message: string; error?: Error | null };

type ConnectionDiagnostics = {
  connectionId: string;
  status: string;
  idleSleepMs: number | null;
  recovery: { sessionId: string; attempts?: number; nextAttemptAt?: string | null }[];
  stderrTail: string;
  truncated: boolean;
  updatedAt: string | null;
};

export function ConnectionItem({
  connection,
  devices,
  packageUpdate,
  onEdit,
  onPackageUpdate,
  onShare,
  onInspect,
  notice,
  onNoticeDone,
}: {
  notice?: ConnectionNotice;
  onNoticeDone?: () => void;
  connection: Connection;
  devices: ReadonlyMap<string, Device>;
  packageUpdate?: {
    manageable?: boolean;
    updateAvailable: boolean;
    latest: string | null;
    configured: string | null;
    rollbackVersion: string | null;
  };
  onEdit: (connection: Connection) => void;
  onPackageUpdate?: (connection: Connection) => void;
  onShare: (connection: Connection) => void;
  onInspect: (inspection: ConnectionInspection) => void;
}) {
  const query = useQueryClient();
  const [busy, setBusy] = useState('');
  const [failure, setFailure] = useState<{ label: string; message: string }>();
  const [message, setMessage] = useState('');
  const [authorizationOpen, setAuthorizationOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const connected = connection.status === 'connected';
  const preset = connectorPresets.find((preset) => preset.id === connection.presetId);
  const publicService = preset?.authentication.length === 1 && preset.authentication[0] === 'none';
  const supportsAuthorization =
    connection.transport !== 'stdio' &&
    connection.transport !== 'ssh-stdio' &&
    !publicService &&
    connection.source !== 'library' &&
    connection.source !== 'sftp' &&
    (connection.source === 'openapi' || Boolean(connection.url));
  const root = `/connections/${connection.id}`;

  async function run(operation: Operation) {
    setBusy(operation.label);
    setFailure(undefined);
    setMessage('');
    try {
      const result = await operation.action();
      if (operation.inspect)
        onInspect({ title: `${connection.name} · ${operation.label}`, result });
      else {
        const text =
          operation.label === '刷新工具列表'
            ? '工具列表已刷新'
            : operation.label === '断开连接'
              ? '连接已断开'
              : `${operation.label}已完成`;
        setMessage(text);
        toast.success(`${connection.name}：${text}`);
      }
    } catch (error) {
      setFailure({
        label: operation.label,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      await query.invalidateQueries();
      setBusy('');
    }
  }

  const perform = (operation: string, label: string, inspect = false) =>
    void run({
      label,
      inspect,
      action: () => api(`${root}/${operation}`, { method: 'POST' }),
    });

  const togglePinToolDefinitions = () => {
    const nextPinned = !connection.pinToolDefinitions;
    const label = nextPinned ? '开启防篡改锁定' : '关闭防篡改锁定';
    const wasConnected = connection.status === 'connected';
    void (async () => {
      setBusy(label);
      setFailure(undefined);
      setMessage('');
      try {
        await api(root, {
          method: 'PATCH',
          body: json({
            revision: connection.revision,
            pinToolDefinitions: nextPinned,
          }),
        });
        if (wasConnected) {
          try {
            await api(`${root}/discover`, { method: 'POST' });
          } catch (reconnectError) {
            const reason =
              reconnectError instanceof Error ? reconnectError.message : String(reconnectError);
            toast.success(`${connection.name}：${label}已保存`);
            setFailure({
              label: '重新连接',
              message: `${label}已保存，但重新连接失败：${reason}`,
            });
            return;
          }
        }
        const text = nextPinned ? '已开启防 Rug-Pull 锁定' : '已关闭防 Rug-Pull 锁定';
        setMessage(text);
        toast.success(`${connection.name}：${text}`);
      } catch (error) {
        setFailure({
          label,
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        await query.invalidateQueries();
        setBusy('');
      }
    })();
  };

  const error = failure?.message ?? notice?.error?.message ?? connection.error;
  const needsAuthorization =
    supportsAuthorization &&
    (connection.status === 'waiting_authorization' || connection.status === 'error');
  const identity = publicService
    ? '无需账号授权'
    : connection.identityMode === 'independent'
      ? '认证方式：按调用凭证隔离'
      : '认证方式：复用连接账号';

  return (
    <section
      id={`connection-${connection.id}`}
      aria-label={connection.name}
      className="scroll-mt-6 border-b px-4 py-3 last:border-b-0 target:bg-muted/40"
    >
      <div className="flex flex-wrap items-center gap-3">
        <ConnectorIcon presetId={connection.presetId} />
        <div className="min-w-0 flex-1 basis-40">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium">{connection.name}</h3>
            <Status
              value={connection.deviceOffline ? 'error' : connection.status}
              label={
                connection.deviceOffline
                  ? '设备离线'
                  : connection.status === 'waiting_authorization'
                    ? '等待账号授权'
                    : undefined
              }
            />
            {packageUpdate?.updateAvailable && packageUpdate.latest ? (
              <button
                type="button"
                onClick={() => (onPackageUpdate ? onPackageUpdate(connection) : onEdit(connection))}
                title={`点击一键安全升级到 ${packageUpdate.latest}`}
                className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/25 transition-colors"
              >
                <ArrowUpCircle size={12} aria-hidden="true" />
                可更新 → {packageUpdate.latest}
              </button>
            ) : packageUpdate?.rollbackVersion ? (
              <button
                type="button"
                onClick={() => (onPackageUpdate ? onPackageUpdate(connection) : onEdit(connection))}
                title={`点击查看版本或回滚至 ${packageUpdate.rollbackVersion}`}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] text-muted-foreground hover:border-primary/40 hover:text-foreground transition-colors"
              >
                <RotateCcw size={11} aria-hidden="true" />
                可回滚至 {packageUpdate.rollbackVersion}
              </button>
            ) : null}
            <Hint
              content={
                connection.pinToolDefinitions
                  ? '已开启防 Rug-Pull 锁定（上游修改工具定义后将暂停调用）；点击关闭'
                  : '未开启防 Rug-Pull 锁定；点击一键开启工具定义哈希锁定'
              }
            >
              <button
                type="button"
                disabled={Boolean(busy)}
                aria-pressed={Boolean(connection.pinToolDefinitions)}
                aria-label={`${connection.name}：${connection.pinToolDefinitions ? '关闭' : '开启'}防 Rug-Pull 锁定`}
                onClick={togglePinToolDefinitions}
                className={
                  connection.pinToolDefinitions
                    ? 'inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/25 disabled:opacity-50 dark:text-emerald-300 transition-colors'
                    : 'inline-flex items-center gap-1 rounded border border-border/80 bg-muted/40 px-1.5 py-0.5 text-[11px] text-muted-foreground hover:border-primary/40 hover:text-foreground disabled:opacity-50 transition-colors'
                }
              >
                {connection.pinToolDefinitions ? (
                  <ShieldCheck size={12} aria-hidden="true" />
                ) : (
                  <ShieldOff size={12} aria-hidden="true" />
                )}
                {connection.pinToolDefinitions ? '已锁定' : '未锁定'}
              </button>
            </Hint>
            <Hint content={`${executionLocation(connection, devices)} · ${identity}`}>
              <span
                tabIndex={0}
                className="inline-flex text-subtle-foreground"
                aria-label={`运行位置：${executionLocation(connection, devices)}，${identity}`}
              >
                <Info size={14} aria-hidden="true" />
              </span>
            </Hint>
          </div>
          <p className="mt-1 truncate text-xs text-muted-foreground" title={connection.url}>
            {connectionLocation(connection, devices)}
          </p>
        </div>
        <div
          className="flex flex-wrap items-center gap-1.5 max-sm:w-full max-sm:justify-end"
          aria-busy={Boolean(busy)}
        >
          {connected ? (
            <>
              <Button
                variant="outline"
                size="sm"
                render={<Link to="/profiles" search={{ connectionId: connection.id }} />}
              >
                给 Agent 授权
              </Button>
              <Button
                variant="ghost"
                size="sm"
                render={<Link to="/tools" search={{ connectionId: connection.id }} />}
              >
                <Wrench size={14} aria-hidden="true" />
                调试工具
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={Boolean(busy)}
                aria-label={`断开 ${connection.name}`}
                onClick={() => perform('stop', '断开连接')}
              >
                <PowerOff size={14} aria-hidden="true" />
                断开
              </Button>
            </>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={Boolean(busy)}
              aria-label={`连接 ${connection.name}`}
              onClick={() => perform('discover', '连接')}
            >
              {busy ? (
                <LoaderCircle
                  className="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : error ? (
                <RefreshCw size={14} aria-hidden="true" />
              ) : (
                <Plug size={14} aria-hidden="true" />
              )}
              {busy || (error ? '重连' : '连接')}
            </Button>
          )}
          {needsAuthorization ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={Boolean(busy)}
              onClick={() => setAuthorizationOpen(true)}
            >
              <KeyRound aria-hidden="true" /> 授权与账号
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            aria-label={`查看 ${connection.name} 诊断日志`}
            onClick={() => setDiagnosticsOpen(true)}
          >
            <Terminal size={14} aria-hidden="true" />
            诊断日志
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-9 max-sm:size-11"
                  disabled={Boolean(busy)}
                />
              }
              aria-label={`${connection.name} 更多操作`}
            >
              <MoreHorizontal aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-48">
              <DropdownMenuItem onClick={() => onEdit(connection)}>
                <Settings2 /> 编辑连接
              </DropdownMenuItem>
              <DropdownMenuItem onClick={togglePinToolDefinitions}>
                {connection.pinToolDefinitions ? <ShieldOff /> : <ShieldCheck />}
                {connection.pinToolDefinitions ? '关闭防 Rug-Pull 锁定' : '开启防 Rug-Pull 锁定'}
              </DropdownMenuItem>
              {onPackageUpdate &&
              (packageUpdate?.manageable ||
                connection.transport === 'stdio' ||
                connection.transport === 'ssh-stdio') ? (
                <DropdownMenuItem onClick={() => onPackageUpdate(connection)}>
                  <ArrowUpCircle />
                  {packageUpdate?.updateAvailable && packageUpdate.latest
                    ? `包版本更新（→ ${packageUpdate.latest}）`
                    : '包版本与安全更新'}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onClick={() => perform('discover', '刷新工具列表')}>
                刷新工具列表
              </DropdownMenuItem>
              {supportsAuthorization && !needsAuthorization ? (
                <DropdownMenuItem onClick={() => setAuthorizationOpen(true)}>
                  <KeyRound /> 授权与账号
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onClick={() => onShare(connection)}>共享连接</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => setDiagnosticsOpen(true)}>
                <Terminal /> 诊断日志（stderr）
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => perform('check', '健康检查', true)}>
                健康检查
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() =>
                  void run({
                    label: '会话与授权诊断',
                    inspect: true,
                    action: async () => ({
                      adapter: connection.adapter,
                      transport: connection.transport,
                      mode: connection.mode,
                      protocolVersion: connection.protocolVersion,
                      sessions: connection.sessions,
                      bindings: await api(`${root}/bindings`),
                    }),
                  })
                }
              >
                会话与授权诊断
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => perform('wake', '唤醒连接')}>
                唤醒连接
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => perform('sleep', '休眠连接')}>
                休眠连接
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onClick={() => setStopping(true)}>
                停止连接
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}>
                删除连接
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <ConnectionStatusMessage
        connection={connection}
        error={error}
        failureLabel={failure?.label}
        busy={Boolean(busy)}
        onEdit={() => onEdit(connection)}
        onRetry={() => perform('discover', '刷新工具列表')}
      />
      {error ? (
        <div className="mt-1.5 flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-muted-foreground"
            onClick={() => setDiagnosticsOpen(true)}
          >
            <Terminal size={12} aria-hidden="true" />
            查看实时诊断日志排障
          </Button>
        </div>
      ) : null}
      {notice && !notice.error ? (
        <p className="mt-2 text-xs">
          <InlineStatus onDone={onNoticeDone}>{notice.message}</InlineStatus>
        </p>
      ) : notice?.error ? (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {notice.message}
        </p>
      ) : null}
      <ConnectionRecovery connection={connection} />
      {busy ? (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          正在{busy}…
        </p>
      ) : message ? (
        <p className="mt-2 text-xs">
          <InlineStatus onDone={() => setMessage('')}>{message}</InlineStatus>
        </p>
      ) : null}
      <ConfirmDialog
        open={stopping}
        onOpenChange={setStopping}
        title={`停止「${connection.name}」？`}
        description="正在进行的调用会被中断。"
        confirmLabel="停止"
        danger
        onConfirm={() => {
          setStopping(false);
          perform('stop', '停止连接');
        }}
      />
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`删除「${connection.name}」？`}
        description="将永久删除该连接、关联工具、共享与本地凭证，且无法恢复。"
        confirmLabel="永久删除"
        danger
        onConfirm={() => {
          setDeleting(false);
          void run({
            label: '删除连接',
            action: () => api(root, { method: 'DELETE' }),
          });
        }}
      />
      <Dialog open={authorizationOpen} onOpenChange={setAuthorizationOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{connection.name} · 授权与账号</DialogTitle>
            <DialogDescription>
              OAuth 会跳转到供应商确认后返回；Token 和 API Key 在「编辑连接」中配置。
            </DialogDescription>
          </DialogHeader>
          <AuthorizationBindings
            connectionId={connection.id}
            source={connection.source ?? 'mcp'}
            defaultOpen
          />
        </DialogContent>
      </Dialog>
      <ConnectionDiagnosticsDialog
        connection={connection}
        open={diagnosticsOpen}
        onOpenChange={setDiagnosticsOpen}
      />
    </section>
  );
}

function ConnectionDiagnosticsDialog({
  connection,
  open,
  onOpenChange,
}: {
  connection: Connection;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [copied, setCopied] = useState(false);
  const diagnostics = useQuery({
    queryKey: ['connection-diagnostics', connection.id],
    queryFn: () => api<ConnectionDiagnostics>(`/connections/${connection.id}/diagnostics`),
    enabled: open,
    retry: false,
  });

  const isNotFound = diagnostics.error instanceof ApiError && diagnostics.error.status === 404;
  const data = diagnostics.data;
  const effectiveStatus = data?.status ?? connection.status;
  const effectiveIdleMs =
    data !== undefined ? data.idleSleepMs : (connection.lifecycle?.idleTimeoutMs ?? null);
  const recoveryRows =
    data?.recovery ??
    (connection.recovery ?? []).map((item, idx) => ({
      sessionId: item.sessionId ?? `session-${idx + 1}`,
      attempts: item.attempts,
      nextAttemptAt: item.nextAt ?? null,
    }));
  const stderrTail = data?.stderrTail ?? '';

  const handleCopy = async () => {
    if (!stderrTail) return;
    try {
      await copyToClipboard(stderrTail);
      setCopied(true);
      toast.success('已复制脱敏诊断日志');
      setTimeout(() => setCopied(false), 2000);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '复制失败');
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{connection.name} · 诊断日志</DialogTitle>
          <DialogDescription>
            展示连接运行状态、空闲休眠/自动恢复调度以及经过脱敏处理的最近 stderr 尾部日志。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 p-3 text-xs">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1.5">
                <span className="text-muted-foreground">状态</span>
                <Status value={effectiveStatus} />
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-muted-foreground">闲置休眠</span>
                <span className="font-medium text-foreground">
                  {effectiveIdleMs != null ? `${Math.round(effectiveIdleMs / 1000)} 秒` : '未开启'}
                </span>
              </div>
              {data?.updatedAt ? (
                <div className="flex items-center gap-1.5" title={date(data.updatedAt)}>
                  <span className="text-muted-foreground">最近更新</span>
                  <span className="font-medium text-foreground">{relativeTime(data.updatedAt)}</span>
                </div>
              ) : null}
              {data?.truncated ? (
                <Badge variant="outline" className="text-[11px] font-normal">
                  已截断（仅保留最近 32 KiB）
                </Badge>
              ) : null}
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={diagnostics.isFetching}
                onClick={() => void diagnostics.refetch()}
              >
                <RefreshCw
                  size={12}
                  className={
                    diagnostics.isFetching ? 'animate-spin motion-reduce:animate-none' : undefined
                  }
                  aria-hidden="true"
                />
                刷新
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!stderrTail}
                onClick={() => void handleCopy()}
              >
                {copied ? (
                  <Check size={12} aria-hidden="true" />
                ) : (
                  <Copy size={12} aria-hidden="true" />
                )}
                {copied ? '已复制' : '复制日志'}
              </Button>
            </div>
          </div>

          {isNotFound ? (
            <div
              role="status"
              className="rounded-md border border-border/80 bg-muted/30 p-3 text-xs text-muted-foreground"
            >
              当前后端服务尚未启用实时 stderr 诊断日志接口（404），下方展示该连接的已知状态摘要。
            </div>
          ) : diagnostics.error ? (
            <Feedback error={diagnostics.error} onRetry={() => diagnostics.refetch()} />
          ) : null}

          {recoveryRows.length > 0 ? (
            <section className="space-y-1.5" aria-label="自动恢复调度">
              <h4 className="text-xs font-medium text-muted-foreground">自动恢复调度</h4>
              <div className="divide-y rounded-md border border-border/70 bg-background/60 text-xs">
                {recoveryRows.map((row) => (
                  <div
                    key={row.sessionId}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                  >
                    <code className="text-[11px] text-foreground">{row.sessionId}</code>
                    <span className="text-muted-foreground">
                      {row.attempts !== undefined ? `已重试 ${row.attempts} 次` : '等待恢复'}
                      {row.nextAttemptAt
                        ? ` · 下次尝试 ${date(row.nextAttemptAt)}`
                        : ''}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          <section className="space-y-1.5" aria-label="脱敏 stderr 日志">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-medium text-muted-foreground">stderr 诊断输出（已脱敏）</h4>
              <span className="text-[11px] text-muted-foreground">
                凭证明文已自动屏蔽，不会出现在日志中
              </span>
            </div>
            {diagnostics.isPending ? (
              <div
                role="status"
                className="flex items-center gap-2 rounded-md border border-border/70 bg-muted/20 p-4 text-xs text-muted-foreground"
              >
                <LoaderCircle
                  size={14}
                  className="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
                正在读取诊断日志…
              </div>
            ) : stderrTail ? (
              <pre className="m-0 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/80 bg-muted/30 p-3 font-mono text-xs leading-relaxed text-foreground">
                {stderrTail}
              </pre>
            ) : !isNotFound && !diagnostics.error ? (
              <div className="rounded-md border border-dashed border-border/80 bg-muted/15 p-4 text-xs text-muted-foreground">
                当前暂无 stderr 诊断输出。HTTP / SSE 远程连接不会产生本地进程 stderr；若为 stdio
                连接，请先触发连接或等待进程输出后再点「刷新」。
              </div>
            ) : null}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
