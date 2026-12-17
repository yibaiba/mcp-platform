import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  FileDiff,
  ShieldCheck,
} from 'lucide-react';
import { safeHttpUrl } from '../../lib/url.js';
import { api, json } from '../../lib/api.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog.js';
import { Feedback, ListSkeleton } from '../../components/shared/Controls.js';
import { toast } from '../../components/shared/Toast.js';
import { formatBytes } from './skillEncoding.js';

export type SkillFileDiff = {
  path: string;
  kind: 'added' | 'modified' | 'removed';
  isBinary: boolean;
  beforeText?: string;
  afterText?: string;
  beforeBytes?: number;
  afterBytes?: number;
};

export type SkillUpdatePreview = {
  skillId: string;
  name: string;
  upToDate: boolean;
  currentRevision: string | null;
  latestRevision: string;
  currentDigest: string;
  latestDigest: string;
  sourceUrl: string;
  changes: SkillFileDiff[];
};

type DiffLine = { type: 'same' | 'add' | 'del'; text: string };
type DiffRow = DiffLine | { type: 'fold'; count: number };

/** Lightweight line-level LCS diff (bounded for huge files so UI stays instant). */
function computeLineDiff(before: string, after: string): DiffLine[] {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  if (a.length * b.length > 160_000) {
    return [
      ...a.slice(0, 60).map((text): DiffLine => ({ type: 'del', text })),
      ...b.slice(0, 60).map((text): DiffLine => ({ type: 'add', text })),
    ];
  }
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i]![j] =
        a[i] === b[j]
          ? dp[i + 1]![j + 1]! + 1
          : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ type: 'del', text: a[i]! });
      i++;
    } else {
      out.push({ type: 'add', text: b[j]! });
      j++;
    }
  }
  while (i < m) out.push({ type: 'del', text: a[i++]! });
  while (j < n) out.push({ type: 'add', text: b[j++]! });
  return out;
}

/** Collapse long unchanged sections while keeping 3 lines of context around each edit. */
function foldUnchanged(lines: DiffLine[], context = 3): DiffRow[] {
  const changed = new Set<number>();
  lines.forEach((line, idx) => {
    if (line.type !== 'same') {
      for (let k = Math.max(0, idx - context); k <= Math.min(lines.length - 1, idx + context); k++) {
        changed.add(k);
      }
    }
  });
  if (changed.size === 0 || changed.size === lines.length) return lines;
  const rows: DiffRow[] = [];
  let folded = 0;
  for (let i = 0; i < lines.length; i++) {
    if (changed.has(i)) {
      if (folded > 0) {
        rows.push({ type: 'fold', count: folded });
        folded = 0;
      }
      rows.push(lines[i]!);
    } else {
      folded++;
    }
  }
  if (folded > 0) rows.push({ type: 'fold', count: folded });
  return rows;
}

function FileDiffCard({ change }: { change: SkillFileDiff }) {
  const [showFull, setShowFull] = useState(false);

  const lines = useMemo(() => {
    if (change.isBinary) return [];
    if (change.kind === 'added') {
      return (change.afterText ?? '').split(/\r?\n/).map((text): DiffLine => ({ type: 'add', text }));
    }
    if (change.kind === 'removed') {
      return (change.beforeText ?? '').split(/\r?\n/).map((text): DiffLine => ({ type: 'del', text }));
    }
    return computeLineDiff(change.beforeText ?? '', change.afterText ?? '');
  }, [change]);

  const stats = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const line of lines) {
      if (line.type === 'add') added++;
      else if (line.type === 'del') removed++;
    }
    return { added, removed };
  }, [lines]);

  const rows: DiffRow[] = useMemo(() => {
    if (change.kind !== 'modified' || showFull || lines.length <= 24) return lines;
    return foldUnchanged(lines, 3);
  }, [change.kind, lines, showFull]);

  const hasFolded = rows.some((r) => r.type === 'fold');

  return (
    <div className="rounded-lg border overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="truncate font-mono font-medium">{change.path}</span>
          {!change.isBinary ? (
            <span className="font-mono text-[11px] tabular-nums">
              {stats.added > 0 ? (
                <span className="text-emerald-600 dark:text-emerald-400 mr-1.5">+{stats.added}</span>
              ) : null}
              {stats.removed > 0 ? <span className="text-destructive">-{stats.removed}</span> : null}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {change.kind === 'modified' && (hasFolded || showFull) ? (
            <button
              type="button"
              onClick={() => setShowFull((v) => !v)}
              className="text-[11px] text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
            >
              {showFull ? '仅看变更上下文' : '展开完整文件'}
            </button>
          ) : null}
          <Badge
            variant={
              change.kind === 'added'
                ? 'default'
                : change.kind === 'removed'
                  ? 'destructive'
                  : 'secondary'
            }
            className="text-[10px]"
          >
            {change.kind === 'added' ? '新增文件' : change.kind === 'removed' ? '删除文件' : '内容变更'}
          </Badge>
        </div>
      </div>
      {change.isBinary ? (
        <div className="p-3 text-xs text-muted-foreground">
          二进制文件变更：
          {change.beforeBytes !== undefined ? formatBytes(change.beforeBytes) : '无'} →{' '}
          {change.afterBytes !== undefined ? formatBytes(change.afterBytes) : '已删除'}
        </div>
      ) : (
        <pre className="m-0 max-h-72 overflow-auto bg-background/80 p-2 font-mono text-[11px] leading-relaxed">
          {rows.map((row, idx) =>
            row.type === 'fold' ? (
              <div
                key={`fold-${idx}`}
                className="my-1 rounded bg-muted/50 px-2 py-0.5 text-center text-[10px] text-muted-foreground select-none"
              >
                ··· 已折叠 {row.count} 行未变更内容 ···
              </div>
            ) : (
              <div
                key={idx}
                className={
                  row.type === 'add'
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 px-1.5'
                    : row.type === 'del'
                      ? 'bg-destructive/15 text-destructive px-1.5'
                      : 'text-muted-foreground px-1.5'
                }
              >
                <span className="mr-2 inline-block w-3 select-none opacity-60">
                  {row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' '}
                </span>
                {row.text || ' '}
              </div>
            ),
          )}
        </pre>
      )}
    </div>
  );
}

type ApplyResult = {
  version: { id: string; name: string };
  migratedProfiles: { id: string; name: string }[];
  skippedProfiles: { id: string; name: string; reason: string }[];
};

export function SkillUpdateDialog({
  open,
  skillId,
  skillName,
  affectedAgents,
  onOpenChange,
  onApplied,
}: {
  open: boolean;
  skillId?: string;
  skillName?: string;
  affectedAgents: { id: string; name: string }[];
  onOpenChange: (open: boolean) => void;
  onApplied: (newVersionId: string) => void;
}) {
  const qc = useQueryClient();
  const [migrateAgents, setMigrateAgents] = useState(true);
  const [applyOutcome, setApplyOutcome] = useState<ApplyResult | null>(null);

  const previewQuery = useQuery({
    queryKey: ['skill-update-preview', skillId],
    queryFn: () => api<SkillUpdatePreview>(`/skills/${skillId}/update-preview`),
    enabled: open && Boolean(skillId),
    staleTime: 0,
  });

  const applyMutation = useMutation({
    mutationFn: () =>
      api<ApplyResult>(`/skills/${skillId}/apply-update`, {
        method: 'POST',
        body: json({ migrateAgents }),
      }),
    onSuccess: (res) => {
      const migratedNote = res.migratedProfiles.length
        ? `，已自动迁移 ${res.migratedProfiles.length} 个 Agent`
        : '';
      if (res.skippedProfiles.length > 0) {
        setApplyOutcome(res);
        toast.info(
          `已拉取「${res.version.name}」新版本${migratedNote}；另有 ${res.skippedProfiles.length} 个 Agent 需补全依赖`,
        );
      } else {
        toast.success(`已更新 Skill「${res.version.name}」至新版本${migratedNote}`);
        onOpenChange(false);
      }
      void qc.invalidateQueries({ queryKey: ['skills'] });
      void qc.invalidateQueries({ queryKey: ['profiles'] });
      onApplied(res.version.id);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '拉取新版本失败');
    },
  });

  const data = previewQuery.data;

  const handleOpenChange = (next: boolean) => {
    if (!next) setApplyOutcome(null);
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-3xl max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileDiff size={17} className="text-primary" aria-hidden="true" />
            复核 Skill 上游更新：{skillName}
          </DialogTitle>
          <DialogDescription>
            先逐行审阅上游变更内容（防范 Prompt 注入或非预期改动），确认无误后再拉取为新版本；旧版本始终保留可随时回滚。
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto pr-1 space-y-3">
          {applyOutcome ? (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3.5 text-xs space-y-2">
              <div className="flex items-center gap-1.5 font-semibold text-amber-700 dark:text-amber-300">
                <AlertTriangle size={15} aria-hidden="true" />
                新版本已保存，部分 Agent 因缺少工具依赖未自动迁移
              </div>
              {applyOutcome.migratedProfiles.length > 0 ? (
                <p className="m-0 text-muted-foreground">
                  已迁移：{applyOutcome.migratedProfiles.map((p) => p.name).join('、')}
                </p>
              ) : null}
              <ul className="m-0 space-y-1 pl-4">
                {applyOutcome.skippedProfiles.map((p) => (
                  <li key={p.id}>
                    <strong>{p.name}</strong>：{p.reason}{' '}
                    <Link
                      to="/profiles"
                      search={{ workspace: p.id }}
                      className="text-primary hover:underline ml-1"
                      onClick={() => handleOpenChange(false)}
                    >
                      去补全权限 <ArrowRight size={11} className="inline" />
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <Feedback error={previewQuery.error} />
          {previewQuery.isPending ? (
            <ListSkeleton rows={4} />
          ) : data ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background/60 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    当前 Commit：<code>{data.currentRevision?.slice(0, 10) ?? '未知'}</code>
                  </span>
                  <span>→</span>
                  <span>
                    最新 Commit：<code>{data.latestRevision.slice(0, 10)}</code>
                  </span>
                  <Badge variant={data.upToDate ? 'secondary' : 'default'}>
                    {data.upToDate ? '文件内容无变化' : `${data.changes.length} 个文件有变更`}
                  </Badge>
                </div>
                {safeHttpUrl(data.sourceUrl) ? (
                  <a
                    href={safeHttpUrl(data.sourceUrl)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-primary hover:underline"
                  >
                    查看上游目录
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                ) : null}
              </div>

              {data.upToDate ? (
                <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-4 text-xs flex items-center gap-2">
                  <CheckCircle2 size={16} className="text-emerald-500 shrink-0" aria-hidden="true" />
                  <span>
                    虽然上游仓库有新提交，但该 Skill 目录内所有文件内容与你当前版本完全一致（SHA-256 摘要相同），无需更新。
                  </span>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {data.changes.map((ch) => (
                    <FileDiffCard key={ch.path} change={ch} />
                  ))}
                </div>
              )}
            </>
          ) : null}
        </div>

        {data && !data.upToDate && !applyOutcome ? (
          <div className="border-t pt-3 flex flex-wrap items-center justify-between gap-3">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={migrateAgents}
                onChange={(e) => setMigrateAgents(e.target.checked)}
                className="size-4 accent-primary"
              />
              <span>
                同时将关联的 <strong>{affectedAgents.length}</strong> 个 Agent 迁移到新版本
                {affectedAgents.length > 0 ? (
                  <span className="ml-1 text-muted-foreground">
                    （{affectedAgents.map((a) => a.name).join('、')}）
                  </span>
                ) : null}
              </span>
            </label>

            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => handleOpenChange(false)}>
                取消
              </Button>
              <Button
                size="sm"
                disabled={applyMutation.isPending}
                onClick={() => applyMutation.mutate()}
              >
                <ArrowDownToLine size={14} aria-hidden="true" />
                {applyMutation.isPending ? '正在更新…' : '确认拉取新版本'}
              </Button>
            </div>
          </div>
        ) : (
          <div className="border-t pt-3 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
              <ShieldCheck size={13} className="text-emerald-500" aria-hidden="true" />
              仅用户手动确认后才会拉取新版本
            </span>
            <Button variant="outline" size="sm" onClick={() => handleOpenChange(false)}>
              关闭
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
