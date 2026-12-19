import { useCallback, useEffect, useState } from 'react';
import { useSearch } from '@tanstack/react-router';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { toolSafetyLabels, type ToolSafety } from '@platform/contracts';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { Input } from '../../components/ui/input.js';

type RemoteApprovalStatus = 'pending' | 'resolved' | 'expired';

type RemoteApprovalView = {
  approvalId: string;
  agentName: string;
  toolName: string;
  connectionName: string;
  safety: ToolSafety;
  matchedReason: string;
  argumentsPreview: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
  status: RemoteApprovalStatus;
  decision?: 'approve' | 'deny' | 'timeout' | 'aborted';
  resolvedAt?: string;
};

type DecisionResponse = {
  id: string;
  decision: 'approve' | 'deny';
  status: 'resolved';
  toolName: string;
  resolvedAt: string;
};

function computeSecondsLeft(expiresAt: string, nowMs: number): number {
  const target = Date.parse(expiresAt);
  if (!Number.isFinite(target)) return 0;
  return Math.max(0, Math.ceil((target - nowMs) / 1000));
}

function decisionSummary(decision?: RemoteApprovalView['decision']): {
  title: string;
  desc: string;
  tone: 'success' | 'danger' | 'neutral';
} {
  if (decision === 'approve') {
    return {
      title: '已批准本次执行',
      desc: '挂起的工具调用已放行继续执行，本次审批链接已自动失效。',
      tone: 'success',
    };
  }
  if (decision === 'deny') {
    return {
      title: '已拒绝拦截',
      desc: '安全防火墙已拦截该高危工具调用，上游不会执行任何操作。',
      tone: 'danger',
    };
  }
  if (decision === 'aborted') {
    return {
      title: '调用已取消',
      desc: '调用方在审批期间断开了连接，上游工具未执行。',
      tone: 'neutral',
    };
  }
  return {
    title: '审批已超时失效',
    desc: '该请求已超过有效审批时间窗口，安全防火墙已自动拦截执行。',
    tone: 'neutral',
  };
}

export default function RemoteApprovalPage() {
  const { token } = useSearch({ from: '/approve-action' });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<RemoteApprovalView | null>(null);
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState<'approve' | 'deny' | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadApproval = useCallback(async () => {
    const trimmed = token?.trim() ?? '';
    if (!trimmed) {
      setLoading(false);
      setError('当前链接缺少审批令牌，请从通知消息重新打开。');
      setDetail(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/v1/guardrails/remote-approval?token=${encodeURIComponent(trimmed)}`,
        {
          method: 'GET',
          credentials: 'omit',
          cache: 'no-store',
        },
      );
      const text = await response.text();
      const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      if (!response.ok) {
        const message =
          typeof parsed.error === 'string' ? parsed.error : `审批链接校验失败 (${response.status})`;
        setError(message);
        setDetail(null);
      } else {
        setDetail(parsed as unknown as RemoteApprovalView);
      }
    } catch {
      setError('无法连接审批服务，请检查网络后重试。');
      setDetail(null);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadApproval();
  }, [loadApproval]);

  useEffect(() => {
    if (!detail || detail.status !== 'pending') return;
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [detail]);

  const remainingSeconds = detail ? computeSecondsLeft(detail.expiresAt, nowMs) : 0;
  const effectiveStatus: RemoteApprovalStatus | null = detail
    ? detail.status === 'pending' && remainingSeconds <= 0
      ? 'expired'
      : detail.status
    : null;

  async function handleDecision(decision: 'approve' | 'deny') {
    const trimmed = token?.trim() ?? '';
    if (!trimmed || submitting) return;
    setSubmitting(decision);
    setSubmitError(null);
    try {
      const response = await fetch('/api/v1/guardrails/remote-approval', {
        method: 'POST',
        credentials: 'omit',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: trimmed,
          decision,
          ...(note.trim() ? { note: note.trim() } : {}),
        }),
      });
      const text = await response.text();
      const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      if (!response.ok) {
        const message =
          typeof parsed.error === 'string' ? parsed.error : `提交审批失败 (${response.status})`;
        setSubmitError(message);
        if (response.status === 409 || response.status === 410) {
          void loadApproval();
        }
        return;
      }
      const result = parsed as unknown as DecisionResponse;
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              status: 'resolved',
              decision: result.decision,
              resolvedAt: result.resolvedAt,
            }
          : prev,
      );
    } catch {
      setSubmitError('网络请求异常，请刷新确认最新审批状态。');
    } finally {
      setSubmitting(null);
    }
  }

  return (
    <div className="min-h-dvh bg-background px-4 py-6 text-foreground sm:flex sm:items-center sm:justify-center">
      <div className="mx-auto w-full max-w-md space-y-4">
        <header className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="flex size-9 items-center justify-center rounded-lg bg-primary/15 text-primary">
              <ShieldAlert size={20} aria-hidden="true" />
            </div>
            <div>
              <h1 className="m-0 text-base font-semibold tracking-tight">MCP Platform 远程审批</h1>
              <p className="m-0 text-xs text-muted-foreground">高危工具人工复核（单次签名令牌）</p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void loadApproval()}
            disabled={loading}
            aria-label="刷新审批状态"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
          </Button>
        </header>

        {loading ? (
          <Card className="p-5">
            <div className="space-y-3 animate-pulse">
              <div className="h-5 w-2/3 rounded bg-muted" />
              <div className="h-4 w-full rounded bg-muted" />
              <div className="h-24 w-full rounded bg-muted" />
              <div className="grid grid-cols-2 gap-2.5 pt-2">
                <div className="h-11 rounded bg-muted" />
                <div className="h-11 rounded bg-muted" />
              </div>
            </div>
          </Card>
        ) : error ? (
          <Card className="border-destructive/40 p-5" role="alert">
            <div className="flex items-start gap-3">
              <AlertTriangle
                size={20}
                className="mt-0.5 shrink-0 text-destructive"
                aria-hidden="true"
              />
              <div className="space-y-1.5">
                <h2 className="m-0 text-sm font-semibold">无法验证审批链接</h2>
                <p className="m-0 text-xs leading-relaxed text-muted-foreground">{error}</p>
              </div>
            </div>
          </Card>
        ) : detail && effectiveStatus ? (
          <Card className="overflow-hidden p-0">
            <div className="border-b bg-muted/40 px-4 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-mono text-sm font-semibold">
                    {detail.toolName || '未知工具'}
                  </span>
                  {detail.safety ? (
                    <Badge
                      variant={detail.safety === 'destructive' ? 'destructive' : 'secondary'}
                      className="shrink-0 text-[11px]"
                    >
                      {toolSafetyLabels[detail.safety] ?? detail.safety}
                    </Badge>
                  ) : null}
                </div>
                {effectiveStatus === 'pending' ? (
                  <Badge
                    variant="outline"
                    className="shrink-0 gap-1 border-amber-500/50 text-amber-600 tabular-nums dark:text-amber-400"
                  >
                    <Clock size={12} aria-hidden="true" />
                    剩余 {remainingSeconds}s
                  </Badge>
                ) : effectiveStatus === 'expired' ? (
                  <Badge variant="outline" className="shrink-0 text-muted-foreground">
                    已过期
                  </Badge>
                ) : (
                  <Badge
                    variant={detail.decision === 'approve' ? 'secondary' : 'destructive'}
                    className="shrink-0"
                  >
                    {detail.decision === 'approve' ? '已批准' : '已处理'}
                  </Badge>
                )}
              </div>
              {detail.matchedReason ? (
                <p className="m-0 mt-1.5 text-xs text-muted-foreground">{detail.matchedReason}</p>
              ) : null}
            </div>

            <div className="space-y-4 p-4">
              {detail.toolName ? (
                <dl className="m-0 grid grid-cols-2 gap-3 text-xs">
                  <div className="rounded-md border bg-background/60 p-2.5">
                    <dt className="text-[11px] text-muted-foreground">发起 Agent / 来源</dt>
                    <dd className="m-0 mt-0.5 truncate font-medium">
                      {detail.agentName || '—'}
                    </dd>
                  </div>
                  <div className="rounded-md border bg-background/60 p-2.5">
                    <dt className="text-[11px] text-muted-foreground">所属连接</dt>
                    <dd className="m-0 mt-0.5 truncate font-medium">
                      {detail.connectionName || '—'}
                    </dd>
                  </div>
                </dl>
              ) : null}

              {detail.argumentsPreview && Object.keys(detail.argumentsPreview).length > 0 ? (
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">参数摘要（已脱敏）</div>
                  <pre className="m-0 max-h-48 overflow-auto rounded-md border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed">
                    {JSON.stringify(detail.argumentsPreview, null, 2)}
                  </pre>
                </div>
              ) : null}

              {effectiveStatus === 'pending' ? (
                <div className="space-y-3 border-t pt-3">
                  <div className="space-y-1">
                    <label
                      htmlFor="remote-approval-note"
                      className="text-xs font-medium text-muted-foreground"
                    >
                      审批备注（可选，记入审计日志）
                    </label>
                    <Input
                      id="remote-approval-note"
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      maxLength={300}
                      placeholder="例如：已核对操作范围，允许本次执行"
                      className="h-10 text-sm"
                    />
                  </div>

                  {submitError ? (
                    <div
                      role="alert"
                      className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                    >
                      {submitError}
                    </div>
                  ) : null}

                  <div className="grid grid-cols-2 gap-2.5 pt-1">
                    <Button
                      type="button"
                      variant="destructive"
                      size="lg"
                      className="h-12 text-sm font-semibold"
                      disabled={submitting !== null}
                      onClick={() => void handleDecision('deny')}
                    >
                      <XCircle size={16} aria-hidden="true" />
                      {submitting === 'deny' ? '提交中…' : '拒绝拦截'}
                    </Button>
                    <Button
                      type="button"
                      size="lg"
                      className="h-12 text-sm font-semibold"
                      disabled={submitting !== null}
                      onClick={() => void handleDecision('approve')}
                    >
                      <CheckCircle2 size={16} aria-hidden="true" />
                      {submitting === 'approve' ? '提交中…' : '批准执行'}
                    </Button>
                  </div>
                </div>
              ) : (
                (() => {
                  const summary = decisionSummary(
                    effectiveStatus === 'expired' ? 'timeout' : detail.decision,
                  );
                  return (
                    <div
                      role="status"
                      className={`rounded-lg border p-3.5 ${
                        summary.tone === 'success'
                          ? 'border-emerald-500/40 bg-emerald-500/10'
                          : summary.tone === 'danger'
                            ? 'border-destructive/40 bg-destructive/10'
                            : 'border-border bg-muted/40'
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        {summary.tone === 'success' ? (
                          <ShieldCheck
                            size={18}
                            className="mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                            aria-hidden="true"
                          />
                        ) : summary.tone === 'danger' ? (
                          <XCircle
                            size={18}
                            className="mt-0.5 shrink-0 text-destructive"
                            aria-hidden="true"
                          />
                        ) : (
                          <Clock
                            size={18}
                            className="mt-0.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                        )}
                        <div className="space-y-1">
                          <div className="text-sm font-semibold">{summary.title}</div>
                          <p className="m-0 text-xs leading-relaxed text-muted-foreground">
                            {summary.desc}
                          </p>
                          {detail.resolvedAt ? (
                            <p className="m-0 text-[11px] text-muted-foreground tabular-nums">
                              处理时间：{new Date(detail.resolvedAt).toLocaleString('zh-CN', { hour12: false })}
                            </p>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })()
              )}
            </div>
          </Card>
        ) : null}

        <footer className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <Lock size={12} aria-hidden="true" />
            单次有效 HMAC 签名链接 · 不泄露登录凭证
          </span>
          <a href="/tools?tab=guardrails" className="text-primary hover:underline">
            前往控制台 →
          </a>
        </footer>
      </div>
    </div>
  );
}
