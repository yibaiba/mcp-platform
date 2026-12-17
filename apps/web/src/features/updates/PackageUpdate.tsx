import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  ArrowRight,
  ArrowUpCircle,
  CheckCircle2,
  Clock,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Wrench,
} from 'lucide-react';
import { api, json } from '../../lib/api.js';
import { Action, Feedback, ListSkeleton, date } from '../../components/shared/Controls.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { ConfirmDialog } from '../../components/shared/ConfirmDialog.js';
import { toast } from '../../components/shared/Toast.js';

type Result = {
  state: string;
  error?: string;
  checkedAt?: string;
  package?: { name: string; configured: string; source: string };
  latest?: string | null;
  updateAvailable?: boolean | null;
  lastSuccess?: Result;
};

type Status = {
  declaration?: Result['package'];
  scheduled: boolean;
  stale: boolean;
  canUpgrade?: boolean;
  upgradeBlockReason?: string;
  rollbackAvailable?: { version: string; upgradedTo: string; upgradedAt: string } | null;
  result: Result | null;
  runtimeVersion: string | null;
  runtimeVersionReason: string;
};

type UpgradeOutcome = {
  packageName: string;
  upgradedFrom: string;
  upgradedTo: string;
  discoveredTools: number | null;
  pendingReviewsCount: number;
  discoverError: string | null;
};

export function PackageUpdate({
  id,
  onMutated,
}: {
  id: string;
  /** Called after an upgrade or rollback mutates the connection config so parent editors can sync revision. */
  onMutated?: () => void;
}) {
  const qc = useQueryClient();
  const path = `/connections/${id}/package-update`;
  const query = useQuery({ queryKey: ['package-update', id], queryFn: () => api<Status>(path) });
  const [confirmUpgrade, setConfirmUpgrade] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [outcome, setOutcome] = useState<UpgradeOutcome | null>(null);

  const invalidateAll = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ['package-update', id] }),
      qc.invalidateQueries({ queryKey: ['package-updates'] }),
      qc.invalidateQueries({ queryKey: ['connections'] }),
      qc.invalidateQueries({ queryKey: ['pending-tool-reviews'] }),
      qc.invalidateQueries({ queryKey: ['tools'] }),
    ]);

  const upgradeMutation = useMutation({
    mutationFn: (targetVersion: string) =>
      api<UpgradeOutcome>(`${path}/upgrade`, {
        method: 'POST',
        body: json({ targetVersion, rediscover: true }),
      }),
    onSuccess: (res) => {
      setOutcome(res);
      setConfirmUpgrade(false);
      toast.success(`已安全升级 ${res.packageName}：${res.upgradedFrom} → ${res.upgradedTo}`);
      void invalidateAll();
      onMutated?.();
    },
    onError: (err) => {
      setConfirmUpgrade(false);
      toast.error(err instanceof Error ? err.message : '升级失败');
    },
  });

  const rollbackMutation = useMutation({
    mutationFn: () =>
      api<{ rolledBackTo: string; discoveredTools: number | null; discoverError: string | null }>(
        `${path}/rollback`,
        { method: 'POST' },
      ),
    onSuccess: (res) => {
      setOutcome(null);
      setConfirmRollback(false);
      toast.success(`已回滚到版本 ${res.rolledBackTo}`);
      void invalidateAll();
      onMutated?.();
    },
    onError: (err) => {
      setConfirmRollback(false);
      toast.error(err instanceof Error ? err.message : '回滚失败');
    },
  });

  const result = query.data?.result;
  const declared = query.data?.declaration;
  const success = result?.state === 'checked' ? result : result?.lastSuccess;
  const pkgInfo = declared ?? success?.package;
  const canUpgradeNow = Boolean(
    query.data?.canUpgrade && success?.updateAvailable && success?.latest,
  );
  const rollback = query.data?.rollbackAvailable;

  if (query.isPending) {
    return <ListSkeleton rows={3} />;
  }

  return (
    <section className="space-y-3" aria-label="MCP 包版本与安全更新">
      <Feedback error={query.error} />

      {/* Version comparison banner */}
      <div className="rounded-lg border bg-background/60 p-3.5 space-y-2.5" role="status">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <strong className="text-sm font-semibold">{updateSummary(query)}</strong>
              {success?.updateAvailable && success.latest ? (
                <Badge variant="default" className="text-[11px]">
                  新稳定版 {success.latest}
                </Badge>
              ) : success?.updateAvailable === false ? (
                <Badge variant="secondary" className="text-[11px]">
                  已是最新
                </Badge>
              ) : null}
              {query.data?.stale ? (
                <Badge variant="outline" className="text-[11px]">
                  结果已过期
                </Badge>
              ) : null}
            </div>
            {pkgInfo ? (
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <code className="break-all">{pkgInfo.name}</code>
                <span>·</span>
                <span>
                  当前 <code>{pkgInfo.configured}</code>
                </span>
                {success?.latest ? (
                  <>
                    <ArrowRight size={12} aria-hidden="true" />
                    <span>
                      最新 <code>{success.latest}</code>
                    </span>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {canUpgradeNow && success?.latest ? (
              <Button
                type="button"
                size="sm"
                disabled={upgradeMutation.isPending}
                onClick={() => setConfirmUpgrade(true)}
              >
                <ArrowUpCircle size={14} aria-hidden="true" />
                {upgradeMutation.isPending ? '正在升级…' : `一键升级到 ${success.latest}`}
              </Button>
            ) : null}
            {rollback ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={rollbackMutation.isPending}
                onClick={() => setConfirmRollback(true)}
              >
                <RotateCcw size={13} aria-hidden="true" />
                {rollbackMutation.isPending ? '回滚中…' : `回滚至 ${rollback.version}`}
              </Button>
            ) : null}
          </div>
        </div>

        {/* Compact 2x2 metadata grid */}
        <div className="grid gap-2 border-t pt-2.5 text-xs sm:grid-cols-2">
          <div>
            <span className="text-muted-foreground">包来源：</span>
            <span className="break-all">{pkgInfo?.source ?? '非标准 npx / uvx 包'}</span>
          </div>
          <div>
            <span className="text-muted-foreground">已验证运行版本：</span>
            <code>{query.data?.runtimeVersion ?? '未知'}</code>
          </div>
          <div>
            <span className="text-muted-foreground">上次检查：</span>
            <span>{date(result?.checkedAt ?? null)}</span>
          </div>
          <div>
            <span className="text-muted-foreground">定时巡检：</span>
            <span>{query.data?.scheduled ? '已开启（每 24 小时）' : '未开启'}</span>
          </div>
        </div>
      </div>

      {/* Upgrade result + direct linkage to tools / Rug-Pull review */}
      {outcome ? (
        <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/5 p-3 text-xs space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium">
              <CheckCircle2 size={14} className="text-emerald-500 shrink-0" aria-hidden="true" />
              <span>
                已安全升级 <code>{outcome.packageName}</code>：{outcome.upgradedFrom} →{' '}
                <code>{outcome.upgradedTo}</code>
              </span>
            </div>
            <Button
              size="xs"
              variant="outline"
              render={<Link to="/tools" search={{ connectionId: id }} />}
            >
              <Wrench size={12} aria-hidden="true" />
              查看该连接工具
            </Button>
          </div>
          {outcome.discoveredTools !== null ? (
            <p className="m-0 text-muted-foreground">
              已自动重连并重新发现 {outcome.discoveredTools} 个工具。
            </p>
          ) : null}
          {outcome.discoverError ? (
            <p className="m-0 text-amber-600 dark:text-amber-400">
              包配置已更新，但重连发现工具失败：{outcome.discoverError}（可点击上方按钮一键回滚）。
            </p>
          ) : null}
          {outcome.pendingReviewsCount > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-amber-700 dark:text-amber-300">
              <span className="inline-flex items-center gap-1.5">
                <ShieldAlert size={14} className="shrink-0" aria-hidden="true" />
                防 Rug-Pull 锁定检测到 {outcome.pendingReviewsCount} 个工具定义发生变更，需复核后方可调用。
              </span>
              <Button size="xs" variant="outline" render={<Link to="/tools" />}>
                去复核变更工具
                <ArrowRight size={12} aria-hidden="true" />
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {result?.state === 'failed' ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive" role="alert">
          检查失败：{result.error}。历史结果仅供参考。
        </div>
      ) : null}

      {success?.updateAvailable && !query.data?.canUpgrade && query.data?.upgradeBlockReason ? (
        <div className="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {query.data.upgradeBlockReason}
        </div>
      ) : null}

      {/* Secondary actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <Action
            variant="outline"
            action={async () => {
              await api(path, { method: 'POST' });
              void invalidateAll();
            }}
          >
            <RefreshCw size={13} aria-hidden="true" />
            立即检查更新
          </Action>
          {query.data ? (
            <Action
              variant="ghost"
              action={async () => {
                await api(path, {
                  method: 'PATCH',
                  body: json({ scheduled: !query.data!.scheduled }),
                });
                void qc.invalidateQueries({ queryKey: ['package-update', id] });
              }}
            >
              <Clock size={13} aria-hidden="true" />
              {query.data.scheduled ? '关闭定时检查' : '开启每 24h 检查'}
            </Action>
          ) : null}
        </div>
        {query.data?.runtimeVersionReason ? (
          <details className="technical-details m-0">
            <summary className="py-1">运行版本说明</summary>
            <p className="mt-1">{query.data.runtimeVersionReason}</p>
          </details>
        ) : null}
      </div>

      <p className="m-0 text-[11px] text-muted-foreground">
        绝不静默自动升级；升级前自动保存上一版快照（敏感参数脱敏），开启防 Rug-Pull 锁定后工具变更需人工复核。
      </p>

      <ConfirmDialog
        open={confirmUpgrade}
        onOpenChange={setConfirmUpgrade}
        title={`安全升级到版本 ${success?.latest ?? ''}？`}
        description={`将把连接参数中的 ${success?.package?.name ?? '包'} 版本更新为 ${success?.latest ?? ''}；如连接当前在线会自动重连并重新发现工具。升级前会保留当前版本快照，随时可回滚。`}
        confirmLabel="确认安全升级"
        onConfirm={() => {
          if (success?.latest) upgradeMutation.mutate(success.latest);
        }}
      />

      <ConfirmDialog
        open={confirmRollback}
        onOpenChange={setConfirmRollback}
        title={`回滚到升级前版本 ${rollback?.version ?? ''}？`}
        description="将恢复上次升级前保存的命令参数配置；如连接当前在线会自动重连并刷新工具列表。"
        confirmLabel="确认回滚"
        onConfirm={() => rollbackMutation.mutate()}
      />
    </section>
  );
}

function updateSummary(query: { isPending: boolean; isError: boolean; data?: Status }) {
  if (query.isPending) return '正在读取包版本…';
  if (query.isError) return '包版本信息读取失败';
  const result = query.data?.result;
  if (result?.state === 'failed') return '本次检查失败';
  if (query.data?.stale) return '历史检查已过期';
  const success = result?.state === 'checked' ? result : result?.lastSuccess;
  if (!success) return '尚未检查更新';
  if (success.updateAvailable) return '发现新的稳定版本';
  if (success.updateAvailable === false) return '当前已是最新稳定版';
  return '已读取来源版本，无法自动比较';
}
