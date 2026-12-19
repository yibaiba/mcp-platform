import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  ArrowDownToLine,
  Check,
  ChevronDown,
  Clock,
  Copy,
  Database,
  ExternalLink,
  History,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Terminal,
} from 'lucide-react';
import { api, json } from '../../lib/api.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { safeHttpUrl } from '../../lib/url.js';
import { toast } from '../../components/shared/Toast.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';

export type RollbackVersion = {
  version: string;
  publishedAt: string | null;
  htmlUrl: string;
};

export type SelfUpdatePhase =
  | 'idle'
  | 'backup'
  | 'fetch'
  | 'checkout'
  | 'install'
  | 'build'
  | 'migrate'
  | 'need_restart'
  | 'failed';

export type SchemaStatus = {
  current: string | null;
  latestKnown: string | null;
  appliedCount: number;
  totalCount: number;
  pendingCount: number;
  schemaAhead: boolean;
  checksumMismatches: string[];
};

export type SchemaUpdateSummary = {
  before: string | null;
  after: string | null;
  appliedCount: number;
  schemaAhead: boolean;
};

export type SelfUpdateJob = {
  id: string;
  action: 'update' | 'rollback';
  targetVersion: string;
  phase: SelfUpdatePhase;
  startedAt: string;
  finishedAt: string | null;
  backupPath: string | null;
  error: string | null;
  needRestart: boolean;
  schemaSummary?: SchemaUpdateSummary | null;
  restoreHint?: string | null;
};

export type VersionStatus = {
  build: { version: string; commit: string; builtAt: string | null; release: boolean };
  scheduled: boolean;
  stale: boolean;
  deployMode?: 'docker' | 'source';
  selfUpdateEnabled?: boolean;
  rollbackVersions?: RollbackVersion[];
  selfUpdate?: SelfUpdateJob | null;
  schema?: SchemaStatus | null;
  result: {
    state: string;
    error?: string;
    checkedAt: string;
    previousStale?: boolean;
    release?: { tag_name: string; published_at: string; body: string; html_url: string };
  } | null;
};

const PHASE_LABELS: Record<SelfUpdatePhase, string> = {
  idle: '空闲',
  backup: '正在执行升级前备份（数据库 + 密钥）…',
  fetch: '正在拉取 GitHub Release 标签…',
  checkout: '正在切换至目标发行版本…',
  install: '正在安装冻结依赖（pnpm install）…',
  build: '正在构建前后端生产产物（pnpm build）…',
  migrate: '正在应用数据库迁移（pnpm db:migrate）…',
  need_restart: '更新已完成，等待重启生效',
  failed: '更新失败',
};

const ACTIVE_PHASES = new Set<SelfUpdatePhase>([
  'backup',
  'fetch',
  'checkout',
  'install',
  'build',
  'migrate',
]);

export function formatVersionLabel(build?: VersionStatus['build']) {
  if (!build) return '…';
  if (build.release) return build.version.startsWith('v') ? build.version : `v${build.version}`;
  return `dev · ${build.commit.slice(0, 8)}`;
}

export function shortSchemaLabel(tag: string | null | undefined) {
  if (!tag) return '未初始化';
  const match = /^(\d{4})_/.exec(tag);
  return match ? `#${match[1]}` : tag;
}

export function dockerUpgradeCommand(version?: string) {
  if (version) {
    return `PLATFORM_VERSION=${version} docker compose -f docker-compose.yml pull && PLATFORM_VERSION=${version} docker compose -f docker-compose.yml up -d`;
  }
  return 'docker compose -f docker-compose.yml pull && docker compose -f docker-compose.yml up -d';
}

export function sourceUpgradeCommand(tag: string) {
  return `git fetch --tags && git checkout --detach ${tag} && pnpm install --frozen-lockfile && PLATFORM_RELEASE_TAG=${tag} pnpm build && pnpm db:migrate`;
}

export function SelfUpdatePanelBody({
  info,
  compact = false,
  onClose,
}: {
  info: VersionStatus;
  compact?: boolean;
  onClose?: () => void;
}) {
  const queryClient = useQueryClient();
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [ackBackup, setAckBackup] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartSeconds, setRestartSeconds] = useState(0);
  const [polling, setPolling] = useState(false);
  const mountedRef = useRef(true);
  const tickRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (tickRef.current !== null) {
        window.clearInterval(tickRef.current);
        tickRef.current = null;
      }
    };
  }, []);

  const initialJob = info.selfUpdate ?? null;
  const shouldPollJob = polling || Boolean(initialJob && ACTIVE_PHASES.has(initialJob.phase));

  const jobQuery = useQuery({
    queryKey: ['platform-update-job'],
    queryFn: () =>
      api<{ deployMode: 'docker' | 'source'; selfUpdateEnabled: boolean; job: SelfUpdateJob | null }>(
        '/admin/platform-update/job',
      ),
    enabled: shouldPollJob,
    refetchInterval: (query) => {
      const phase = query.state.data?.job?.phase;
      if (phase && ACTIVE_PHASES.has(phase)) return 2000;
      return polling && !phase ? 2000 : false;
    },
  });

  const job = shouldPollJob ? (jobQuery.data?.job ?? initialJob) : initialJob;
  const isRunning = Boolean(job && ACTIVE_PHASES.has(job.phase));
  const deployMode = shouldPollJob
    ? (jobQuery.data?.deployMode ?? info.deployMode ?? 'docker')
    : (info.deployMode ?? 'docker');
  const selfUpdateEnabled = shouldPollJob
    ? (jobQuery.data?.selfUpdateEnabled ?? Boolean(info.selfUpdateEnabled))
    : Boolean(info.selfUpdateEnabled);
  const latestRelease = info.result?.release;
  const hasUpdate = info.result?.state === 'available';
  const rollbackVersions = info.rollbackVersions ?? [];
  const releaseHref = safeHttpUrl(latestRelease?.html_url);

  useEffect(() => {
    if (jobQuery.data?.job && !ACTIVE_PHASES.has(jobQuery.data.job.phase)) {
      setPolling(false);
      void queryClient.invalidateQueries({ queryKey: ['version'] });
    }
  }, [jobQuery.data?.job, queryClient]);

  const checkMutation = useMutation({
    mutationFn: () => api<VersionStatus>('/admin/platform-update?force=true', { method: 'POST' }),
    onSuccess: (next) => {
      queryClient.setQueryData(['version'], next);
      toast.success('已完成最新版本检查');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '检查更新失败');
    },
  });

  const applyMutation = useMutation({
    mutationFn: () => api<SelfUpdateJob>('/admin/platform-update/apply', { method: 'POST' }),
    onSuccess: (started) => {
      setPolling(true);
      queryClient.setQueryData(['platform-update-job'], {
        deployMode,
        selfUpdateEnabled,
        job: started,
      });
      void queryClient.invalidateQueries({ queryKey: ['version'] });
      toast.success(`已启动更新至 ${started.targetVersion}，将先自动执行备份`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '启动更新失败');
    },
  });

  const rollbackMutation = useMutation({
    mutationFn: (version: string) =>
      api<SelfUpdateJob>('/admin/platform-update/rollback', {
        method: 'POST',
        body: json({ version, acknowledgeBackup: true }),
      }),
    onSuccess: (started) => {
      setPolling(true);
      queryClient.setQueryData(['platform-update-job'], {
        deployMode,
        selfUpdateEnabled,
        job: started,
      });
      void queryClient.invalidateQueries({ queryKey: ['version'] });
      toast.success(`已启动版本回退至 ${started.targetVersion}`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '启动回退失败');
    },
  });

  async function handleRestart() {
    setRestarting(true);
    setRestartSeconds(1);
    let previousBootId: string | undefined;
    try {
      const pre = await fetch('/health', { cache: 'no-store' });
      if (pre.ok && pre.headers.get('content-type')?.includes('application/json')) {
        const body = (await pre.json()) as { bootId?: string };
        if (typeof body.bootId === 'string') previousBootId = body.bootId;
      }
    } catch {
      // Proceed even if pre-check fails.
    }
    try {
      await api('/admin/platform-update/restart', { method: 'POST' });
    } catch (err) {
      if (mountedRef.current) {
        setRestarting(false);
        setRestartSeconds(0);
      }
      toast.error(err instanceof Error ? err.message : '重启请求失败');
      return;
    }

    const startedAt = Date.now();
    if (tickRef.current !== null) window.clearInterval(tickRef.current);
    tickRef.current = window.setInterval(() => {
      if (!mountedRef.current) return;
      setRestartSeconds(Math.max(1, Math.round((Date.now() - startedAt) / 1000)));
    }, 1000);

    // Wait 1.5s for graceful shutdown to begin, then poll /health until a new bootId (or post-downtime recovery) responds.
    await new Promise((resolve) => window.setTimeout(resolve, 1500));
    let sawDown = false;
    let recovered = false;
    for (let attempt = 0; attempt < 45; attempt++) {
      if (!mountedRef.current) break;
      try {
        const res = await fetch('/health', { cache: 'no-store' });
        if (res.ok && res.headers.get('content-type')?.includes('application/json')) {
          const body = (await res.json()) as { status?: string; bootId?: string };
          const bootChanged = Boolean(previousBootId && body.bootId && body.bootId !== previousBootId);
          if (body.status === 'ok' && (bootChanged || sawDown)) {
            recovered = true;
            break;
          }
        } else {
          sawDown = true;
        }
      } catch {
        sawDown = true;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 2000));
    }
    if (tickRef.current !== null) {
      window.clearInterval(tickRef.current);
      tickRef.current = null;
    }
    if (!mountedRef.current) return;
    if (recovered) {
      toast.success('服务已重启完成，正在刷新页面…');
      window.location.reload();
    } else {
      setRestarting(false);
      toast.error('等待服务恢复超时，请检查进程守护（systemd / Windows 服务 / Docker）后手动刷新');
    }
  }

  async function copyCommand(text: string, label: string) {
    try {
      await copyToClipboard(text);
      toast.success(`已复制${label}`);
    } catch {
      toast.error('复制失败');
    }
  }

  const canOneClickSource = deployMode === 'source' && selfUpdateEnabled;

  return (
    <div className="space-y-3">
      {/* Header summary */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <strong className={compact ? 'text-base font-semibold' : 'text-lg font-semibold'}>
            {formatVersionLabel(info.build)}
          </strong>
          {info.result?.state === 'up_to_date' && !job?.needRestart ? (
            <Badge variant="secondary" className="gap-1 text-[11px] text-emerald-600 dark:text-emerald-400">
              <Check size={11} aria-hidden="true" />
              已是最新
            </Badge>
          ) : null}
          <Badge variant="outline" className="text-[11px]">
            {deployMode === 'source' ? '源码部署' : 'Docker 部署'}
          </Badge>
        </div>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={checkMutation.isPending || isRunning}
          onClick={() => checkMutation.mutate()}
          title="强制重新检查 GitHub Release"
        >
          <RefreshCw
            size={13}
            className={checkMutation.isPending ? 'animate-spin' : undefined}
            aria-hidden="true"
          />
          刷新
        </Button>
      </div>

      {/* Database schema status */}
      {info.schema ? (
        info.schema.schemaAhead ? (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="font-medium">
                数据库 Schema 领先于当前运行版本（库内 {info.schema.appliedCount} / 代码{' '}
                {info.schema.totalCount}）
              </div>
              <p className="m-0 text-[11px] opacity-90">
                若刚刚回退了旧版代码但未恢复数据库，建议升级回新版，或使用升级前备份恢复{' '}
                <code>database.dump</code>。
              </p>
            </div>
          </div>
        ) : info.schema.pendingCount > 0 ? (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-200">
            <Database size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              有 {info.schema.pendingCount} 项待应用数据库迁移（当前{' '}
              <code>{shortSchemaLabel(info.schema.current)}</code> →{' '}
              <code>{shortSchemaLabel(info.schema.latestKnown)}</code>），重启服务或运行{' '}
              <code>pnpm db:migrate</code> 将自动补齐。
            </div>
          </div>
        ) : info.schema.checksumMismatches.length > 0 ? (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-200">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1 break-words">
              检测到 {info.schema.checksumMismatches.length} 个历史迁移校验和差异：
              <code>{info.schema.checksumMismatches.join(', ')}</code>
            </div>
          </div>
        ) : (
          <div
            className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 text-[11px] text-muted-foreground"
            title={info.schema.current ?? undefined}
          >
            <span className="inline-flex items-center gap-1.5">
              <Database size={12} className="text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              <span>数据库 Schema</span>
              <code className="font-mono text-foreground">
                {shortSchemaLabel(info.schema.current)}
              </code>
            </span>
            <span>
              {info.schema.appliedCount}/{info.schema.totalCount} 已同步
            </span>
          </div>
        )
      ) : null}

      {/* Priority 1: Job failed */}
      {job?.phase === 'failed' ? (
        <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs">
          <div className="flex items-start gap-2 text-destructive">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="font-medium">
                {job.action === 'rollback' ? '版本回退失败' : '平台更新失败'}（{job.targetVersion}）
              </div>
              <p className="m-0 mt-1 break-words opacity-90">{job.error ?? '请查看服务端日志'}</p>
            </div>
          </div>
          {canOneClickSource && job.action === 'update' ? (
            <Button
              type="button"
              size="xs"
              variant="destructive"
              className="w-full"
              disabled={applyMutation.isPending}
              onClick={() => applyMutation.mutate()}
            >
              重试更新
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Priority 2: Completed, needs restart */}
      {job?.needRestart ? (
        <div className="space-y-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs">
          <div className="font-medium text-emerald-700 dark:text-emerald-300">
            {job.action === 'rollback' ? '版本回退' : '平台更新'}至 {job.targetVersion} 已就绪，重启后生效
          </div>
          {job.schemaSummary ? (
            <p className="m-0 text-muted-foreground">
              {job.schemaSummary.appliedCount > 0 ? (
                <>
                  数据库迁移：已自动应用 <strong>{job.schemaSummary.appliedCount}</strong> 项表/字段变更
                  {job.schemaSummary.after ? (
                    <>
                      （当前 <code>{job.schemaSummary.after}</code>）
                    </>
                  ) : null}
                </>
              ) : job.schemaSummary.schemaAhead ? (
                <span className="text-amber-700 dark:text-amber-300">
                  注意：数据库 Schema 领先于目标版本，重启前请确认数据结构兼容或恢复下方数据库备份。
                </span>
              ) : (
                <>
                  数据库迁移：结构无变更
                  {job.schemaSummary.after ? (
                    <>
                      （当前 <code>{job.schemaSummary.after}</code>）
                    </>
                  ) : null}
                </>
              )}
            </p>
          ) : null}
          {job.backupPath ? (
            <p className="m-0 break-all text-muted-foreground">
              升级前备份：<code>{job.backupPath}</code>
            </p>
          ) : null}
          {job.restoreHint ? (
            <div className="space-y-1 rounded border border-amber-500/30 bg-background/70 p-2">
              <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span>如需同步回退数据库结构：</span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => void copyCommand(job.restoreHint!, '数据库恢复命令')}
                >
                  <Copy size={11} aria-hidden="true" />
                  复制
                </Button>
              </div>
              <pre className="m-0 overflow-x-auto font-mono text-[11px] leading-relaxed">
                {job.restoreHint}
              </pre>
            </div>
          ) : null}
          <Button
            type="button"
            size="sm"
            className="w-full"
            disabled={restarting}
            onClick={() => void handleRestart()}
          >
            {restarting ? (
              <>
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                正在重启并等待服务恢复（{restartSeconds}s）…
              </>
            ) : (
              <>
                <RotateCcw size={14} aria-hidden="true" />
                立即优雅重启
              </>
            )}
          </Button>
        </div>
      ) : null}

      {/* Priority 3: Active running job */}
      {isRunning && job ? (
        <div className="space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-3 text-xs">
          <div className="flex items-center gap-2 font-medium text-foreground">
            <LoaderCircle size={14} className="animate-spin text-primary" aria-hidden="true" />
            <span>
              正在{job.action === 'rollback' ? '回退' : '更新'}至 {job.targetVersion}
            </span>
          </div>
          <p className="m-0 text-muted-foreground">{PHASE_LABELS[job.phase]}</p>
          <p className="m-0 text-[11px] text-muted-foreground">
            任务在后台独立运行，关闭浮层或网络波动不会中断执行。
          </p>
        </div>
      ) : null}

      {/* Priority 4: Update available or latest release guidance */}
      {!isRunning && !job?.needRestart && latestRelease ? (
        <div
          className={`space-y-2.5 rounded-lg border p-3 text-xs ${
            hasUpdate
              ? 'border-amber-500/40 bg-amber-500/10'
              : 'border-border/70 bg-muted/30'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="font-medium text-foreground">
                {hasUpdate ? `发现新稳定版 ${latestRelease.tag_name}` : `最新发行版 ${latestRelease.tag_name}`}
              </div>
              {latestRelease.published_at ? (
                <div className="text-[11px] text-muted-foreground">
                  发布于 {new Date(latestRelease.published_at).toLocaleString()}
                </div>
              ) : null}
            </div>
            {releaseHref ? (
              <a
                href={releaseHref}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex shrink-0 items-center gap-1 text-primary hover:underline"
              >
                发布说明
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            ) : null}
          </div>

          {hasUpdate || !info.build.release ? (
            canOneClickSource ? (
              <Button
                type="button"
                size="sm"
                className="w-full"
                disabled={applyMutation.isPending}
                onClick={() => applyMutation.mutate()}
              >
                <ArrowDownToLine size={14} aria-hidden="true" />
                {applyMutation.isPending
                  ? '正在启动…'
                  : `一键备份并更新到 ${latestRelease.tag_name}`}
              </Button>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1">
                    <Terminal size={12} aria-hidden="true" />
                    {deployMode === 'docker'
                      ? 'Docker Compose 升级命令：'
                      : '源码升级命令（设 SELF_UPDATE_ENABLED=true 可一键执行）：'}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      void copyCommand(
                        deployMode === 'docker'
                          ? dockerUpgradeCommand()
                          : sourceUpgradeCommand(latestRelease.tag_name),
                        '升级命令',
                      )
                    }
                  >
                    <Copy size={11} aria-hidden="true" />
                    复制
                  </Button>
                </div>
                <pre className="m-0 overflow-x-auto rounded border border-border bg-background/80 p-2 font-mono text-[11px] leading-relaxed">
                  {deployMode === 'docker'
                    ? dockerUpgradeCommand()
                    : sourceUpgradeCommand(latestRelease.tag_name)}
                </pre>
              </div>
            )
          ) : null}
        </div>
      ) : null}

      {!latestRelease && !isRunning ? (
        <p className="m-0 text-xs text-muted-foreground">
          {info.result?.error
            ? info.result.error
            : '尚未查询 GitHub Releases，点击右上角「刷新」检查最新版本。'}
        </p>
      ) : null}

      {/* Rollback section (recent <= 3 older stable releases) */}
      <div className="border-t border-border pt-2.5">
        <button
          type="button"
          className="flex w-full items-center justify-between rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          aria-expanded={rollbackOpen}
          onClick={() => setRollbackOpen((open) => !open)}
        >
          <span className="inline-flex items-center gap-1.5">
            <History size={13} aria-hidden="true" />
            历史版本回退（最近 3 个稳定版）
          </span>
          <ChevronDown
            size={13}
            className={`transition-transform ${rollbackOpen ? 'rotate-180' : ''}`}
            aria-hidden="true"
          />
        </button>

        {rollbackOpen ? (
          <div className="mt-2 space-y-2 text-xs">
            <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-[11px] text-muted-foreground">
              回退前务必使用升级前备份（数据库 + <code>DATA_DIR/secrets</code> + 加密密钥）；不能假设旧版本程序可读取新版授权数据。
            </div>
            {rollbackVersions.length === 0 ? (
              <p className="m-0 px-1 text-[11px] text-muted-foreground">
                暂无更早的稳定 GitHub Release 可供回退（可点击上方「刷新」同步）。
              </p>
            ) : (
              <>
                {canOneClickSource ? (
                  <label className="flex items-start gap-2 rounded-md border border-border/70 p-2 text-[11px]">
                    <input
                      type="checkbox"
                      checked={ackBackup}
                      onChange={(e) => setAckBackup(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>我已确认已备份数据库、持久目录与加密密钥，知晓回退风险</span>
                  </label>
                ) : null}
                <div className="space-y-1.5">
                  {rollbackVersions.map((item) => (
                    <div
                      key={item.version}
                      className="flex items-center justify-between gap-2 rounded-md border border-border/70 px-2.5 py-1.5"
                    >
                      <div className="min-w-0">
                        <div className="font-mono text-xs font-medium">{item.version}</div>
                        {item.publishedAt ? (
                          <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                            <Clock size={10} aria-hidden="true" />
                            {new Date(item.publishedAt).toLocaleDateString()}
                          </div>
                        ) : null}
                      </div>
                      {canOneClickSource ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={!ackBackup || rollbackMutation.isPending || isRunning}
                          onClick={() => rollbackMutation.mutate(item.version)}
                        >
                          回退
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            void copyCommand(
                              deployMode === 'docker'
                                ? dockerUpgradeCommand(item.version)
                                : sourceUpgradeCommand(item.version),
                              `回退到 ${item.version} 命令`,
                            )
                          }
                        >
                          <Copy size={11} aria-hidden="true" />
                          复制命令
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        ) : null}
      </div>

      {compact ? (
        <div className="border-t border-border pt-2 text-right">
          <Link
            to="/about"
            onClick={onClose}
            className="text-xs text-muted-foreground hover:text-foreground hover:underline"
          >
            版本详情与客户端下载 →
          </Link>
        </div>
      ) : null}
    </div>
  );
}

/** Sub2API-inspired topbar VersionBadge with pulsing update indicator and admin update popover. */
export function VersionBadge({ admin, info }: { admin: boolean; info?: VersionStatus }) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!info) return null;
  const label = formatVersionLabel(info.build);
  const hasAlert =
    info.result?.state === 'available' ||
    Boolean(info.selfUpdate?.needRestart) ||
    info.selfUpdate?.phase === 'failed' ||
    Boolean(info.schema?.schemaAhead) ||
    (info.schema?.pendingCount ?? 0) > 0 ||
    (info.schema?.checksumMismatches.length ?? 0) > 0;

  if (!admin) {
    return (
      <Link
        to="/about"
        className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2 py-1 font-mono text-xs text-muted-foreground hover:text-foreground"
        title="查看版本与客户端下载"
      >
        {label}
      </Link>
    );
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`当前版本 ${label}${hasAlert ? '，有更新或待重启' : ''}`}
        onClick={() => setOpen((prev) => !prev)}
        className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-xs transition-colors ${
          hasAlert
            ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300'
            : 'border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground'
        }`}
      >
        <span>{label}</span>
        {hasAlert ? (
          <span className="relative flex h-2 w-2" aria-hidden="true">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-500" />
          </span>
        ) : null}
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="平台版本与自更新"
          className="fixed inset-x-3 top-14 z-50 max-h-[calc(100dvh-4.5rem)] overflow-y-auto rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-lg sm:absolute sm:inset-x-auto sm:right-0 sm:top-auto sm:mt-2 sm:max-h-none sm:w-96 sm:max-w-[calc(100vw-2rem)] sm:overflow-visible"
        >
          <SelfUpdatePanelBody info={info} compact onClose={() => setOpen(false)} />
        </div>
      ) : null}
    </div>
  );
}
