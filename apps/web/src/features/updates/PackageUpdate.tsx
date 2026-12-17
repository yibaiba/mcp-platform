import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowUpCircle, CheckCircle2, RotateCcw, ShieldAlert } from 'lucide-react';
import { api, json } from '../../lib/api.js';
import { Action, Feedback, date } from '../../components/shared/Controls.js';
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

export function PackageUpdate({ id }: { id: string }) {
  const qc = useQueryClient();
  const path = `/connections/${id}/package-update`;
  const query = useQuery({ queryKey: ['package-update', id], queryFn: () => api<Status>(path) });
  const [confirmUpgrade, setConfirmUpgrade] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [outcome, setOutcome] = useState<UpgradeOutcome | null>(null);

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
      void Promise.all([
        qc.invalidateQueries({ queryKey: ['package-update', id] }),
        qc.invalidateQueries({ queryKey: ['package-updates'] }),
        qc.invalidateQueries({ queryKey: ['connections'] }),
        qc.invalidateQueries({ queryKey: ['pending-tool-reviews'] }),
        qc.invalidateQueries({ queryKey: ['tools'] }),
      ]);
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
      void Promise.all([
        qc.invalidateQueries({ queryKey: ['package-update', id] }),
        qc.invalidateQueries({ queryKey: ['package-updates'] }),
        qc.invalidateQueries({ queryKey: ['connections'] }),
        qc.invalidateQueries({ queryKey: ['tools'] }),
      ]);
    },
    onError: (err) => {
      setConfirmRollback(false);
      toast.error(err instanceof Error ? err.message : '回滚失败');
    },
  });

  const result = query.data?.result;
  const declared = query.data?.declaration;
  const success = result?.state === 'checked' ? result : result?.lastSuccess;
  const canUpgradeNow = Boolean(
    query.data?.canUpgrade && success?.updateAvailable && success?.latest,
  );
  const rollback = query.data?.rollbackAvailable;

  return (
    <section className="space-y-3" aria-label="MCP 包更新">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0">包版本与安全更新</h3>
        {success?.updateAvailable && success.latest ? (
          <Badge variant="default" className="text-[11px]">
            可更新 → {success.latest}
          </Badge>
        ) : null}
      </div>

      <Feedback error={query.error} />

      <div className="update-summary" role="status">
        <strong>{updateSummary(query)}</strong>
        <span>上次检查：{date(result?.checkedAt ?? null)}</span>
        <span>已验证运行版本：{query.data?.runtimeVersion ?? '未知'}</span>
      </div>

      {outcome ? (
        <div className="rounded-md border border-emerald-500/30 bg-emerald-500/5 p-3 text-xs space-y-1.5">
          <div className="flex items-center gap-1.5 font-medium">
            <CheckCircle2 size={14} className="text-emerald-500 shrink-0" aria-hidden="true" />
            <span>
              已升级 <code>{outcome.packageName}</code>：{outcome.upgradedFrom} →{' '}
              <code>{outcome.upgradedTo}</code>
            </span>
          </div>
          {outcome.discoveredTools !== null ? (
            <p className="m-0 text-muted-foreground">
              已自动重连并重新发现 {outcome.discoveredTools} 个工具。
            </p>
          ) : null}
          {outcome.discoverError ? (
            <p className="m-0 text-amber-600 dark:text-amber-400">
              包配置已更新，但重连发现工具失败：{outcome.discoverError}（可使用下方按钮一键回滚）。
            </p>
          ) : null}
          {outcome.pendingReviewsCount > 0 ? (
            <div className="flex items-center gap-1.5 text-amber-600 dark:text-amber-400">
              <ShieldAlert size={14} aria-hidden="true" />
              <span>
                防 Rug-Pull 锁定检测到 {outcome.pendingReviewsCount} 个工具定义发生变更，请
                <Link to="/tools" className="underline ml-1">
                  前往工具页复核放行
                </Link>
                。
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {query.data?.runtimeVersionReason ? (
        <details className="technical-details">
          <summary>运行版本如何确认</summary>
          <p>{query.data.runtimeVersionReason}</p>
        </details>
      ) : null}
      {query.data?.stale ? <p>连接或网络配置已变化，历史检查结果已过期。</p> : null}
      {result?.state === 'failed' ? (
        <p role="alert">检查失败：{result.error}。历史成功结果仅供参考，已过期。</p>
      ) : null}
      {declared ? (
        <p style={{ overflowWrap: 'anywhere' }}>
          配置：{declared.name} · {declared.configured}
          <br />
          来源：{declared.source}
        </p>
      ) : null}
      {success?.package ? (
        <dl className="grid gap-2 text-sm" style={{ overflowWrap: 'anywhere' }}>
          <div>
            <dt>检查时的包 / 配置版本</dt>
            <dd>
              {success.package.name} · {success.package.configured}
            </dd>
          </div>
          <div>
            <dt>可用稳定版本</dt>
            <dd>
              {success.latest ?? '当前来源没有稳定版本'}
              {success.updateAvailable ? ' · 有更新可用' : ''}
            </dd>
          </div>
          <div>
            <dt>实际检查来源</dt>
            <dd>{success.package.source}</dd>
          </div>
          <div>
            <dt>检查时间</dt>
            <dd>{success.checkedAt ? new Date(success.checkedAt).toLocaleString() : '尚未检查'}</dd>
          </div>
        </dl>
      ) : query.isSuccess ? (
        <p>尚无成功检查结果。检查不会安装包、启动 MCP 或调用模型。</p>
      ) : null}

      {success?.updateAvailable && !query.data?.canUpgrade && query.data?.upgradeBlockReason ? (
        <p className="text-xs text-muted-foreground">{query.data.upgradeBlockReason}</p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {canUpgradeNow && success?.latest ? (
          <Button
            type="button"
            size="sm"
            disabled={upgradeMutation.isPending}
            onClick={() => setConfirmUpgrade(true)}
          >
            <ArrowUpCircle size={14} aria-hidden="true" />
            {upgradeMutation.isPending ? '正在升级…' : `一键安全升级到 ${success.latest}`}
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
        <Action
          action={async () => {
            await api(path, { method: 'POST' });
            void qc.invalidateQueries({ queryKey: ['package-updates'] });
          }}
        >
          手动检查更新
        </Action>
        {query.data ? (
          <Action
            action={() =>
              api(path, { method: 'PATCH', body: json({ scheduled: !query.data!.scheduled }) })
            }
          >
            {query.data.scheduled ? '关闭每 24 小时检查' : '开启每 24 小时检查'}
          </Action>
        ) : null}
      </div>

      <p className="text-xs text-muted-foreground">
        绝不静默自动升级；升级前自动保存上一版快照（敏感参数脱敏），开启防 Rug-Pull 锁定后工具变更需复核放行。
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
  if (success.updateAvailable) return '有稳定更新可用';
  if (success.updateAvailable === false) return '当前配置未发现稳定更新';
  return '已读取来源版本，无法比较';
}
