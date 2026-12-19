import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Download,
  EyeOff,
  Flame,
  Gauge,
  Plus,
  RotateCcw,
  Send,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  XCircle,
  Zap,
} from 'lucide-react';
import {
  DLP_DETECTOR_META,
  toolSafetyLabels,
  type DlpCustomPattern,
  type DlpDetectorId,
  type GuardrailAuditEvent,
  type GuardrailSafetyLevel,
  type GuardrailsRuntimeSnapshot,
  type NotificationEventType,
  type NotificationProvider,
  type PendingGuardrailApproval,
  type PublicGuardrailsPolicy,
  type QuotaRule,
  type QuotaScope,
} from '@platform/contracts';
import { api, json } from '../../lib/api.js';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { Feedback, ListSkeleton, relativeTime } from '../../components/shared/Controls.js';
import { useDraftProtection } from '../../components/shared/useDraftProtection.js';
import { toast } from '../../components/shared/Toast.js';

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

type ProfileOption = {
  id: string;
  name: string;
};

type DraftChannel = {
  id: string;
  name: string;
  provider: NotificationProvider;
  enabled: boolean;
  webhookPreview: string;
  webhookConfigured: boolean;
  secretConfigured: boolean;
  webhookUrl: string;
  secret: string;
  clearSecret: boolean;
  events: NotificationEventType[];
};

const PROVIDER_META: Record<
  NotificationProvider,
  { label: string; placeholder: string; secretHint: string }
> = {
  feishu: {
    label: '飞书自定义机器人',
    placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
    secretHint: '飞书机器人“签名校验”密钥（可选）',
  },
  dingtalk: {
    label: '钉钉自定义机器人',
    placeholder: 'https://oapi.dingtalk.com/robot/send?access_token=...',
    secretHint: '钉钉机器人“加签”密钥（可选）',
  },
  slack: {
    label: 'Slack Incoming Webhook',
    placeholder: 'https://hooks.slack.com/services/T000/B000/XXXX',
    secretHint: '可选 HMAC-SHA256 签名密钥（随 X-MCP-Signature-256 发送）',
  },
  webhook: {
    label: '通用 HTTP Webhook',
    placeholder: 'https://your-ops.internal/hooks/mcp-guardrails',
    secretHint: '可选 HMAC-SHA256 签名密钥（随 X-MCP-Signature-256 发送）',
  },
};

const EVENT_LABELS: Record<NotificationEventType, string> = {
  approval_required: '高危工具待审批',
  dlp_triggered: 'DLP 敏感信息告警',
  rug_pull_detected: 'Rug-Pull 定义漂移',
  quota_exceeded: '配额限流触发',
  circuit_opened: '工具自动熔断',
};

const SAFETY_LEVEL_OPTIONS: { id: GuardrailSafetyLevel; label: string; desc: string }[] = [
  {
    id: 'destructive',
    label: '破坏性工具（推荐）',
    desc: '声明 destructiveHint=true 或 readOnlyHint=false 的删除、覆写、执行类工具',
  },
  {
    id: 'undeclared',
    label: '未声明安全注解的工具',
    desc: '上游 MCP 未声明注解（MCP 规范默认视为可能具有破坏性）',
  },
  {
    id: 'additive',
    label: '会修改（非破坏性）工具',
    desc: '声明 destructiveHint=false 的创建/写入类工具',
  },
];

const DETECTOR_IDS = Object.keys(DLP_DETECTOR_META) as DlpDetectorId[];

function buildSyntheticSample(): string {
  const demoDb = ['postgresql://', 'admin', ':', 'demoPass99', '@db.internal:5432/prod'].join('');
  const demoPhone = ['138', '0013', '8000'].join('');
  const demoKey = ['sk', 'demo', '0123456789abcdefghijkl'].join('-');
  return `数据库连接：${demoDb}\n测试凭证：${demoKey}\n联系人手机：${demoPhone}`;
}

function secondsLeft(expiresAt: string, nowMs: number) {
  return Math.max(0, Math.ceil((Date.parse(expiresAt) - nowMs) / 1000));
}

function ApprovalCard({
  item,
  nowMs,
  compact = false,
}: {
  item: PendingGuardrailApproval;
  nowMs: number;
  compact?: boolean;
}) {
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const remaining = secondsLeft(item.expiresAt, nowMs);

  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'deny') =>
      api(`/guardrails/approvals/${item.id}/decide`, {
        method: 'POST',
        body: json({ decision, ...(note.trim() ? { note: note.trim() } : {}) }),
      }),
    onSuccess: (_data, decision) => {
      toast.success(
        decision === 'approve'
          ? `已放行「${item.toolName}」本次执行`
          : `已拦截拒绝「${item.toolName}」`,
      );
      void qc.invalidateQueries({ queryKey: ['guardrails-approvals'] });
      void qc.invalidateQueries({ queryKey: ['guardrails-events'] });
      void qc.invalidateQueries({ queryKey: ['guardrails-summary'] });
      void qc.invalidateQueries({ queryKey: ['overview-telemetry'] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '审批操作失败');
    },
  });

  return (
    <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldAlert size={16} className="shrink-0 text-amber-500" aria-hidden="true" />
            <span className="font-mono text-sm font-semibold">{item.toolName}</span>
            <Badge variant={item.safety === 'destructive' ? 'destructive' : 'secondary'}>
              {toolSafetyLabels[item.safety]}
            </Badge>
            <Badge variant="outline" className="text-[11px] tabular-nums">
              剩余 {remaining}s
            </Badge>
          </div>
          <p className="m-0 mt-1 text-xs text-muted-foreground">
            {item.matchedReason} · 连接 <strong>{item.connectionName}</strong>
            {item.profileName ? (
              <>
                {' '}
                · Agent <strong>{item.profileName}</strong>
              </>
            ) : (
              <> · 来源 {item.entry}</>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="destructive"
            disabled={decide.isPending}
            onClick={() => decide.mutate('deny')}
          >
            <XCircle size={14} aria-hidden="true" />
            拦截拒绝
          </Button>
          <Button
            size="sm"
            disabled={decide.isPending}
            onClick={() => decide.mutate('approve')}
          >
            <CheckCircle2 size={14} aria-hidden="true" />
            允许本次执行
          </Button>
        </div>
      </div>

      {!compact ? (
        <div className="mt-2.5 grid gap-2 md:grid-cols-[1fr_240px]">
          <pre className="m-0 max-h-32 overflow-auto rounded-md border bg-background/80 p-2 font-mono text-[11px] text-muted-foreground">
            {JSON.stringify(item.argumentsPreview, null, 2)}
          </pre>
          <div className="flex flex-col justify-end gap-1">
            <label className="text-[11px] text-muted-foreground" htmlFor={`note-${item.id}`}>
              审批备注（可选，记入审计日志）
            </label>
            <Input
              id={`note-${item.id}`}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="例如：已确认操作范围安全"
              className="h-8 text-xs"
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Mounted on OverviewPage: surfaces live pending high-risk tool approvals for 1-click decision. */
export function PendingGuardrailBanner() {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const approvals = useQuery({
    queryKey: ['guardrails-approvals'],
    queryFn: () => api<PendingGuardrailApproval[]>('/guardrails/approvals'),
    refetchInterval: 2_500,
  });

  const list = approvals.data ?? [];
  useEffect(() => {
    if (list.length === 0) return;
    const t = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(t);
  }, [list.length]);

  if (list.length === 0) return null;

  return (
    <Card className="panel padded mb-4 border-amber-500/40">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Flame size={16} className="text-amber-500" aria-hidden="true" />
          <h2 className="m-0 text-sm font-semibold">
            有 {list.length} 个高危工具调用正在等待你的人工审批
          </h2>
        </div>
        <Link
          to="/tools"
          search={{ tab: 'guardrails' }}
          className="text-xs text-primary hover:underline"
        >
          打开安全防火墙详情 →
        </Link>
      </div>
      <div className="flex flex-col gap-2.5">
        {list.map((item) => (
          <ApprovalCard key={item.id} item={item} nowMs={nowMs} compact />
        ))}
      </div>
    </Card>
  );
}

export function GuardrailsPanel() {
  const qc = useQueryClient();
  const [section, setSection] = useState<'approval' | 'dlp' | 'quotas' | 'notifications' | 'audit'>(
    'approval',
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [exportingFormat, setExportingFormat] = useState<'csv' | 'json' | null>(null);

  async function exportAudit(format: 'csv' | 'json') {
    if (exportingFormat) return;
    setExportingFormat(format);
    try {
      const response = await fetch(`/api/v1/guardrails/audit/export?format=${format}`, {
        credentials: 'include',
        cache: 'no-store',
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        let message = `导出失败 (${response.status})`;
        if (text) {
          try {
            const parsed = JSON.parse(text) as { error?: string };
            if (parsed.error) message = parsed.error;
          } catch {
            // Keep fallback error message
          }
        }
        throw new Error(message);
      }
      const blob = await response.blob();
      const disposition = response.headers.get('content-disposition') ?? '';
      const match = /filename="([^"]+)"/.exec(disposition);
      const filename = match?.[1] ?? `guardrails-audit.${format}`;
      const objectUrl = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = filename;
        document.body.append(link);
        link.click();
        link.remove();
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
      toast.success(`已导出审计记录（${format.toUpperCase()}）`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '导出审计记录失败');
    } finally {
      setExportingFormat(null);
    }
  }

  const policyQuery = useQuery({
    queryKey: ['guardrails-policy'],
    queryFn: () => api<PublicGuardrailsPolicy>('/guardrails/policy'),
  });
  const summaryQuery = useQuery({
    queryKey: ['guardrails-summary'],
    queryFn: () => api<GuardrailsSummary>('/guardrails/summary'),
    refetchInterval: 5_000,
  });
  const runtimeQuery = useQuery({
    queryKey: ['guardrails-runtime'],
    queryFn: () => api<GuardrailsRuntimeSnapshot>('/guardrails/runtime'),
    refetchInterval: 5_000,
  });
  const profilesQuery = useQuery({
    queryKey: ['profiles'],
    queryFn: () => api<ProfileOption[]>('/profiles'),
  });
  const approvalsQuery = useQuery({
    queryKey: ['guardrails-approvals'],
    queryFn: () => api<PendingGuardrailApproval[]>('/guardrails/approvals'),
    refetchInterval: 2_500,
  });
  const eventsQuery = useQuery({
    queryKey: ['guardrails-events'],
    queryFn: () => api<GuardrailAuditEvent[]>('/guardrails/events'),
    refetchInterval: 5_000,
  });

  // Local editable form state synced from server policy
  const [approvalEnabled, setApprovalEnabled] = useState(false);
  const [levels, setLevels] = useState<GuardrailSafetyLevel[]>(['destructive']);
  const [toolPatterns, setToolPatterns] = useState<string[]>([]);
  const [newPattern, setNewPattern] = useState('');
  const [timeoutSeconds, setTimeoutSeconds] = useState(120);

  const [dlpEnabled, setDlpEnabled] = useState(false);
  const [dlpMode, setDlpMode] = useState<'mask' | 'block'>('mask');
  const [detectors, setDetectors] = useState<DlpDetectorId[]>([]);
  const [customPatterns, setCustomPatterns] = useState<DlpCustomPattern[]>([]);
  const [customName, setCustomName] = useState('');
  const [customRegex, setCustomRegex] = useState('');
  const [customReplacement, setCustomReplacement] = useState('');

  // Quotas & Circuit Breaker state
  const [quotasEnabled, setQuotasEnabled] = useState(false);
  const [quotaRules, setQuotaRules] = useState<QuotaRule[]>([]);
  const [newRuleName, setNewRuleName] = useState('');
  const [newRuleScope, setNewRuleScope] = useState<QuotaScope>('agent');
  const [newRuleTarget, setNewRuleTarget] = useState('*');
  const [newRuleRpm, setNewRuleRpm] = useState('30');
  const [newRuleDaily, setNewRuleDaily] = useState('');

  const [circuitEnabled, setCircuitEnabled] = useState(false);
  const [failureThreshold, setFailureThreshold] = useState(5);
  const [cooldownSeconds, setCooldownSeconds] = useState(60);
  const [countToolErrors, setCountToolErrors] = useState(true);
  const [ignoreToolPatterns, setIgnoreToolPatterns] = useState<string[]>([]);
  const [newIgnorePattern, setNewIgnorePattern] = useState('');

  const [channels, setChannels] = useState<DraftChannel[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [savedSnapshot, setSavedSnapshot] = useState<string>('');

  const buildSnapshot = (state: {
    approvalEnabled: boolean;
    levels: GuardrailSafetyLevel[];
    toolPatterns: string[];
    timeoutSeconds: number;
    dlpEnabled: boolean;
    dlpMode: 'mask' | 'block';
    detectors: DlpDetectorId[];
    customPatterns: DlpCustomPattern[];
    quotasEnabled: boolean;
    quotaRules: QuotaRule[];
    circuitEnabled: boolean;
    failureThreshold: number;
    cooldownSeconds: number;
    countToolErrors: boolean;
    ignoreToolPatterns: string[];
    channels: DraftChannel[];
  }) => JSON.stringify(state);

  const currentSnapshot = useMemo(
    () =>
      buildSnapshot({
        approvalEnabled,
        levels,
        toolPatterns,
        timeoutSeconds,
        dlpEnabled,
        dlpMode,
        detectors,
        customPatterns,
        quotasEnabled,
        quotaRules,
        circuitEnabled,
        failureThreshold,
        cooldownSeconds,
        countToolErrors,
        ignoreToolPatterns,
        channels,
      }),
    [
      approvalEnabled,
      levels,
      toolPatterns,
      timeoutSeconds,
      dlpEnabled,
      dlpMode,
      detectors,
      customPatterns,
      quotasEnabled,
      quotaRules,
      circuitEnabled,
      failureThreshold,
      cooldownSeconds,
      countToolErrors,
      ignoreToolPatterns,
      channels,
    ],
  );
  const isDirty = hydrated && Boolean(savedSnapshot) && currentSnapshot !== savedSnapshot;
  const draftProtection = useDraftProtection(isDirty);

  // DLP Playground state
  const [dlpSample, setDlpSample] = useState(buildSyntheticSample);
  const [dlpPreview, setDlpPreview] = useState<{
    redactedText: string;
    redactedCount: number;
    hits: { ruleId: string; ruleName: string; count: number }[];
  } | null>(null);

  useEffect(() => {
    const p = policyQuery.data;
    if (!p || hydrated) return;
    setApprovalEnabled(p.approval.enabled);
    setLevels(p.approval.levels);
    setToolPatterns(p.approval.toolPatterns);
    setTimeoutSeconds(p.approval.timeoutSeconds);
    setDlpEnabled(p.dlp.enabled);
    setDlpMode(p.dlp.mode);
    setDetectors(p.dlp.detectors);
    setCustomPatterns(p.dlp.customPatterns);
    setQuotasEnabled(p.quotas?.enabled ?? false);
    setQuotaRules(p.quotas?.rules ?? []);
    setCircuitEnabled(p.circuitBreaker?.enabled ?? false);
    setFailureThreshold(p.circuitBreaker?.failureThreshold ?? 5);
    setCooldownSeconds(p.circuitBreaker?.cooldownSeconds ?? 60);
    setCountToolErrors(p.circuitBreaker?.countToolErrors ?? true);
    setIgnoreToolPatterns(p.circuitBreaker?.ignoreToolPatterns ?? []);
    const nextChannels: DraftChannel[] = p.channels.map((c) => ({
      ...c,
      webhookUrl: '',
      secret: '',
      clearSecret: false,
    }));
    setChannels(nextChannels);
    setSavedSnapshot(
      buildSnapshot({
        approvalEnabled: p.approval.enabled,
        levels: p.approval.levels,
        toolPatterns: p.approval.toolPatterns,
        timeoutSeconds: p.approval.timeoutSeconds,
        dlpEnabled: p.dlp.enabled,
        dlpMode: p.dlp.mode,
        detectors: p.dlp.detectors,
        customPatterns: p.dlp.customPatterns,
        quotasEnabled: p.quotas?.enabled ?? false,
        quotaRules: p.quotas?.rules ?? [],
        circuitEnabled: p.circuitBreaker?.enabled ?? false,
        failureThreshold: p.circuitBreaker?.failureThreshold ?? 5,
        cooldownSeconds: p.circuitBreaker?.cooldownSeconds ?? 60,
        countToolErrors: p.circuitBreaker?.countToolErrors ?? true,
        ignoreToolPatterns: p.circuitBreaker?.ignoreToolPatterns ?? [],
        channels: nextChannels,
      }),
    );
    setHydrated(true);
  }, [policyQuery.data, hydrated]);

  const pendingList = approvalsQuery.data ?? [];
  useEffect(() => {
    if (pendingList.length === 0) return;
    const t = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(t);
  }, [pendingList.length]);

  const savePolicy = useMutation({
    mutationFn: (override?: { approvalEnabled?: boolean; dlpEnabled?: boolean }) =>
      api<PublicGuardrailsPolicy>('/guardrails/policy', {
        method: 'PUT',
        body: json({
          approval: {
            enabled: override?.approvalEnabled ?? approvalEnabled,
            levels,
            toolPatterns,
            timeoutSeconds,
          },
          dlp: {
            enabled: override?.dlpEnabled ?? dlpEnabled,
            mode: dlpMode,
            detectors,
            customPatterns,
          },
          quotas: {
            enabled: quotasEnabled,
            rules: quotaRules,
          },
          circuitBreaker: {
            enabled: circuitEnabled,
            failureThreshold: Math.max(2, Math.min(50, Number(failureThreshold) || 5)),
            cooldownSeconds: Math.max(10, Math.min(3600, Number(cooldownSeconds) || 60)),
            countToolErrors,
            ignoreToolPatterns,
          },
          channels: channels.map((c) => ({
            id: c.id,
            name: c.name.trim() || '未命名通道',
            provider: c.provider,
            enabled: c.enabled,
            ...(c.webhookUrl.trim() ? { webhookUrl: c.webhookUrl.trim() } : {}),
            ...(c.secret.trim() ? { secret: c.secret.trim() } : {}),
            ...(c.clearSecret ? { clearSecret: true } : {}),
            events: c.events.length ? c.events : (['approval_required'] as NotificationEventType[]),
          })),
        }),
      }),
    onSuccess: (saved) => {
      toast.success('安全防火墙策略已保存并即时生效');
      const nextChannels: DraftChannel[] = saved.channels.map((c) => ({
        ...c,
        webhookUrl: '',
        secret: '',
        clearSecret: false,
      }));
      setApprovalEnabled(saved.approval.enabled);
      setDlpEnabled(saved.dlp.enabled);
      setChannels(nextChannels);
      setSavedSnapshot(
        buildSnapshot({
          approvalEnabled: saved.approval.enabled,
          levels,
          toolPatterns,
          timeoutSeconds,
          dlpEnabled: saved.dlp.enabled,
          dlpMode,
          detectors,
          customPatterns,
          quotasEnabled,
          quotaRules,
          circuitEnabled,
          failureThreshold,
          cooldownSeconds,
          countToolErrors,
          ignoreToolPatterns,
          channels: nextChannels,
        }),
      );
      void qc.invalidateQueries({ queryKey: ['guardrails-policy'] });
      void qc.invalidateQueries({ queryKey: ['guardrails-summary'] });
      void qc.invalidateQueries({ queryKey: ['guardrails-runtime'] });
      void qc.invalidateQueries({ queryKey: ['overview-telemetry'] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '保存失败');
    },
  });

  const resetCircuit = useMutation({
    mutationFn: (toolId: string) =>
      api<{ reset: boolean; toolId: string }>(
        `/guardrails/circuits/${encodeURIComponent(toolId)}/reset`,
        { method: 'POST' },
      ),
    onSuccess: () => {
      toast.success('已复位工具熔断状态，可立即恢复调用');
      void qc.invalidateQueries({ queryKey: ['guardrails-runtime'] });
      void qc.invalidateQueries({ queryKey: ['guardrails-summary'] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '复位熔断失败');
    },
  });

  const testDlp = useMutation({
    mutationFn: () =>
      api<{
        redactedText: string;
        redactedCount: number;
        hits: { ruleId: string; ruleName: string; count: number }[];
      }>('/guardrails/dlp/test', {
        method: 'POST',
        body: json({
          sample: dlpSample,
          dlp: {
            enabled: true,
            mode: dlpMode,
            detectors,
            customPatterns,
          },
        }),
      }),
    onSuccess: (res) => setDlpPreview(res),
    onError: (err) => toast.error(err instanceof Error ? err.message : 'DLP 测试失败'),
  });

  const testWebhook = useMutation({
    mutationFn: (ch: DraftChannel) =>
      api<{ ok: boolean; status: number | null; durationMs: number; error?: string }>(
        '/guardrails/notifications/test',
        {
          method: 'POST',
          body: json(
            ch.webhookUrl.trim()
              ? {
                  draft: {
                    name: ch.name.trim() || '测试通道',
                    provider: ch.provider,
                    webhookUrl: ch.webhookUrl.trim(),
                    ...(ch.secret.trim() ? { secret: ch.secret.trim() } : {}),
                  },
                }
              : { channelId: ch.id },
          ),
        },
      ),
    onSuccess: (res) => {
      if (res.ok) {
        toast.success(`测试消息发送成功（HTTP ${res.status ?? 200} · ${res.durationMs}ms）`);
      } else {
        toast.error(`测试发送失败：${res.error ?? '远端拒绝'}`);
      }
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : '测试发送失败'),
  });

  function toggleLevel(id: GuardrailSafetyLevel) {
    setLevels((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  function toggleDetector(id: DlpDetectorId) {
    setDetectors((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  function addPattern() {
    const val = newPattern.trim();
    if (!val) return;
    if (!toolPatterns.includes(val)) setToolPatterns((prev) => [...prev, val]);
    setNewPattern('');
  }

  function addIgnorePattern() {
    const val = newIgnorePattern.trim();
    if (!val) return;
    if (!ignoreToolPatterns.includes(val)) setIgnoreToolPatterns((prev) => [...prev, val]);
    setNewIgnorePattern('');
  }

  function addQuotaRule() {
    const name = newRuleName.trim();
    const target = newRuleTarget.trim();
    const rpmVal = newRuleRpm.trim() ? Number(newRuleRpm.trim()) : undefined;
    const dailyVal = newRuleDaily.trim() ? Number(newRuleDaily.trim()) : undefined;
    if (!name || !target) {
      toast.error('请填写规则名称与生效目标');
      return;
    }
    if (
      (rpmVal !== undefined && (!Number.isInteger(rpmVal) || rpmVal < 1)) ||
      (dailyVal !== undefined && (!Number.isInteger(dailyVal) || dailyVal < 1))
    ) {
      toast.error('每分钟上限与每日上限必须为正整数');
      return;
    }
    if (rpmVal === undefined && dailyVal === undefined) {
      toast.error('请至少填写每分钟上限或每日上限之一');
      return;
    }
    setQuotaRules((prev) => [
      ...prev,
      {
        id: `quota-${Date.now().toString(36)}`,
        name,
        enabled: true,
        scope: newRuleScope,
        target,
        ...(rpmVal !== undefined ? { rpmLimit: rpmVal } : {}),
        ...(dailyVal !== undefined ? { dailyLimit: dailyVal } : {}),
      },
    ]);
    setNewRuleName('');
    setNewRuleRpm('30');
    setNewRuleDaily('');
  }

  function addCustomPattern() {
    const name = customName.trim();
    const pattern = customRegex.trim();
    if (!name || !pattern) return;
    setCustomPatterns((prev) => [
      ...prev,
      {
        id: `rule-${Date.now().toString(36)}`,
        name,
        pattern,
        ...(customReplacement.trim() ? { replacement: customReplacement.trim() } : {}),
        enabled: true,
      },
    ]);
    setCustomName('');
    setCustomRegex('');
    setCustomReplacement('');
  }

  function addChannel(provider: NotificationProvider) {
    setChannels((prev) => [
      ...prev,
      {
        id: `ch-${Date.now().toString(36)}`,
        name: PROVIDER_META[provider].label,
        provider,
        enabled: true,
        webhookPreview: '',
        webhookConfigured: false,
        secretConfigured: false,
        webhookUrl: '',
        secret: '',
        clearSecret: false,
        events: ['approval_required', 'dlp_triggered', 'rug_pull_detected'],
      },
    ]);
  }

  function updateChannel(id: string, patch: Partial<DraftChannel>) {
    setChannels((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  }

  function toggleChannelEvent(id: string, ev: NotificationEventType) {
    setChannels((prev) =>
      prev.map((c) => {
        if (c.id !== id) return c;
        const exists = c.events.includes(ev);
        const next = exists ? c.events.filter((x) => x !== ev) : [...c.events, ev];
        return { ...c, events: next.length ? next : c.events };
      }),
    );
  }

  if (policyQuery.isPending) {
    return (
      <Card className="panel padded">
        <ListSkeleton rows={5} />
      </Card>
    );
  }

  const summary = summaryQuery.data;
  const bothOn = approvalEnabled && dlpEnabled;

  return (
    <div className="flex flex-col gap-4">
      <Feedback error={policyQuery.error ?? summaryQuery.error ?? approvalsQuery.error} />

      {/* Top Posture Banner */}
      <Card className="panel padded">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b">
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 items-center justify-center rounded-md bg-primary/15 text-primary">
              <Shield size={18} aria-hidden="true" />
            </div>
            <div>
              <h2 className="m-0 text-sm font-semibold">AI 工具安全防火墙（Guardrails）</h2>
              <p className="m-0 text-xs text-muted-foreground">
                高危审批拦截 · 返回值 DLP 脱敏 · Agent/工具级配额限流与自动熔断 · 飞书 / 钉钉 / Slack 实时告警
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant={bothOn ? 'outline' : 'default'}
              disabled={savePolicy.isPending}
              onClick={() => {
                const next = !bothOn;
                setApprovalEnabled(next);
                setDlpEnabled(next);
                savePolicy.mutate({ approvalEnabled: next, dlpEnabled: next });
              }}
            >
              <Sparkles size={14} aria-hidden="true" />
              {bothOn ? '暂停全部防护' : '一键开启防护'}
            </Button>
            {isDirty ? (
              <Badge variant="outline" className="text-[11px] text-amber-600 dark:text-amber-400">
                有未保存更改
              </Badge>
            ) : null}
            <Button
              size="sm"
              variant={isDirty ? 'default' : 'secondary'}
              disabled={savePolicy.isPending}
              onClick={() => savePolicy.mutate(undefined)}
            >
              保存策略变更
            </Button>
          </div>
        </div>
        {draftProtection.confirmation}

        {/* 4 KPI tiles */}
        <div className="mt-3 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-md border bg-background/60 p-3">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>待人工审批</span>
              <Badge variant={pendingList.length > 0 ? 'destructive' : 'secondary'}>
                {approvalEnabled ? '防火墙开启' : '未启用'}
              </Badge>
            </div>
            <div className="mt-1 text-lg font-semibold tabular-nums">{pendingList.length} 项</div>
            <p className="m-0 text-[11px] text-muted-foreground">
              24h 已放行 {summary?.approvedCalls24h ?? 0} · 已拦截 {summary?.blockedCalls24h ?? 0}
            </p>
          </div>

          <div className="rounded-md border bg-background/60 p-3">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>24h DLP 敏感脱敏</span>
              <Badge variant={dlpEnabled ? 'default' : 'secondary'}>
                {dlpEnabled ? (dlpMode === 'block' ? '阻断模式' : '脱敏模式') : '未启用'}
              </Badge>
            </div>
            <div className="mt-1 text-lg font-semibold tabular-nums">
              {summary?.dlpRedactions24h ?? 0} 处
            </div>
            <p className="m-0 text-[11px] text-muted-foreground">
              已启用 {detectors.length} 项内置规则 + {customPatterns.filter((c) => c.enabled).length} 项自定义规则
            </p>
          </div>

          <div className="rounded-md border bg-background/60 p-3">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Webhook 告警通道</span>
              <Badge variant={(summary?.activeChannels ?? 0) > 0 ? 'default' : 'secondary'}>
                {(summary?.activeChannels ?? 0) > 0 ? '已接入' : '未配置'}
              </Badge>
            </div>
            <div className="mt-1 text-lg font-semibold tabular-nums">
              {summary?.activeChannels ?? 0} 个活跃
            </div>
            <p className="m-0 text-[11px] text-muted-foreground">
              支持飞书卡片、钉钉加签、Slack 与通用 Webhook
            </p>
          </div>

          <div className="rounded-md border bg-background/60 p-3">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>配额限流与自动熔断</span>
              <Badge
                variant={
                  (summary?.openCircuits ?? 0) > 0
                    ? 'destructive'
                    : quotasEnabled || circuitEnabled
                      ? 'default'
                      : 'secondary'
                }
              >
                {(summary?.openCircuits ?? 0) > 0
                  ? `${summary?.openCircuits} 个熔断中`
                  : quotasEnabled || circuitEnabled
                    ? '运行保护中'
                    : '未启用'}
              </Badge>
            </div>
            <div className="mt-1 text-lg font-semibold tabular-nums">
              {quotaRules.filter((r) => r.enabled).length} 条配额
            </div>
            <p className="m-0 text-[11px] text-muted-foreground">
              {circuitEnabled
                ? `连续失败 ${failureThreshold} 次自动熔断 ${cooldownSeconds}s`
                : '自动熔断未开启 · 防止循环调用打爆上游'}
            </p>
          </div>
        </div>
      </Card>

      {/* Live Pending Approvals Queue */}
      {pendingList.length > 0 ? (
        <Card className="panel padded border-amber-500/40">
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <h3 className="m-0 flex items-center gap-1.5 text-sm font-semibold">
              <AlertTriangle size={15} className="text-amber-500" aria-hidden="true" />
              待处理高危调用审批队列（实时刷新）
            </h3>
            <span className="text-xs text-muted-foreground">
              批准仅对当前单次调用生效，不会永久修改 Agent 权限
            </span>
          </div>
          <div className="flex flex-col gap-3">
            {pendingList.map((item) => (
              <ApprovalCard key={item.id} item={item} nowMs={nowMs} />
            ))}
          </div>
        </Card>
      ) : null}

      {/* Section Switcher */}
      <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="安全防火墙配置分区">
        {[
          { id: 'approval' as const, label: '高危审批防火墙', icon: ShieldAlert },
          { id: 'dlp' as const, label: 'DLP 敏感脱敏与演练', icon: EyeOff },
          {
            id: 'quotas' as const,
            label: `配额与熔断${(runtimeQuery.data?.circuits.length ?? 0) > 0 ? ` (${runtimeQuery.data?.circuits.length})` : ''}`,
            icon: Gauge,
          },
          { id: 'notifications' as const, label: `通知通道 (${channels.length})`, icon: Bell },
          {
            id: 'audit' as const,
            label: `审计记录 (${eventsQuery.data?.length ?? 0})`,
            icon: ShieldCheck,
          },
        ].map((tab) => {
          const Icon = tab.icon;
          const active = section === tab.id;
          return (
            <Button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              size="sm"
              variant={active ? 'default' : 'outline'}
              onClick={() => setSection(tab.id)}
            >
              <Icon size={14} aria-hidden="true" />
              {tab.label}
            </Button>
          );
        })}
      </div>

      {/* Tab 1: Pre-call Approval Policy */}
      {section === 'approval' ? (
        <Card className="panel padded flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="m-0 text-sm font-semibold">执行前人工审批防火墙</h3>
              <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                命中规则的 MCP / REST / Code Mode 工具调用会在触达上游前暂停，等待你在控制台或飞书/钉钉点击放行。
              </p>
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
              <input
                type="checkbox"
                checked={approvalEnabled}
                onChange={(e) => setApprovalEnabled(e.target.checked)}
                className="size-4 accent-primary"
              />
              启用执行前审批防火墙
            </label>
          </div>

          <div className="grid gap-2.5 md:grid-cols-3">
            {SAFETY_LEVEL_OPTIONS.map((opt) => {
              const checked = levels.includes(opt.id);
              return (
                <label
                  key={opt.id}
                  className={`flex cursor-pointer items-start gap-2.5 rounded-md border p-3 transition-colors ${
                    checked ? 'border-primary/60 bg-primary/5' : 'bg-background/50'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleLevel(opt.id)}
                    className="mt-0.5 size-4 accent-primary"
                  />
                  <div>
                    <div className="text-xs font-medium">{opt.label}</div>
                    <p className="m-0 mt-0.5 text-[11px] text-muted-foreground">{opt.desc}</p>
                  </div>
                </label>
              );
            })}
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <div className="text-xs font-medium">按工具名通配符强制审批（支持 * 和 ?）</div>
              <p className="m-0 mt-0.5 text-[11px] text-muted-foreground">
                即使工具标记为只读，命中这些模式时也会触发人工审批（例如 <code>*delete*</code>、<code>sftp_write*</code>、<code>drop_*</code>）。
              </p>
              <div className="mt-2 flex gap-2">
                <Input
                  value={newPattern}
                  onChange={(e) => setNewPattern(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addPattern();
                    }
                  }}
                  placeholder="输入工具名模式，如 *delete* 或 execute_sql"
                  className="h-8 text-xs"
                />
                <Button type="button" size="sm" variant="outline" onClick={addPattern}>
                  <Plus size={14} aria-hidden="true" />
                  添加
                </Button>
              </div>
              {toolPatterns.length > 0 ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {toolPatterns.map((pat) => (
                    <Badge key={pat} variant="secondary" className="gap-1 font-mono text-[11px]">
                      {pat}
                      <button
                        type="button"
                        aria-label={`移除模式 ${pat}`}
                        className="ml-0.5 opacity-70 hover:opacity-100"
                        onClick={() => setToolPatterns((prev) => prev.filter((x) => x !== pat))}
                      >
                        ×
                      </button>
                    </Badge>
                  ))}
                </div>
              ) : null}
            </div>

            <div>
              <label className="text-xs font-medium" htmlFor="approval-timeout">
                审批等待超时（秒）
              </label>
              <p className="m-0 mt-0.5 text-[11px] text-muted-foreground">
                超时未处理将自动拦截并向调用方返回明确超时错误，绝不静默执行。
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {[30, 60, 120, 300].map((sec) => (
                  <Button
                    key={sec}
                    type="button"
                    size="sm"
                    variant={timeoutSeconds === sec ? 'default' : 'outline'}
                    onClick={() => setTimeoutSeconds(sec)}
                  >
                    {sec} 秒
                  </Button>
                ))}
                <Input
                  id="approval-timeout"
                  type="number"
                  min={15}
                  max={600}
                  value={timeoutSeconds}
                  onChange={(e) =>
                    setTimeoutSeconds(Math.max(15, Math.min(600, Number(e.target.value) || 120)))
                  }
                  className="h-8 w-24 text-xs tabular-nums"
                />
              </div>
            </div>
          </div>

          <div className="flex justify-end border-t pt-3">
            <Button
              size="sm"
              disabled={savePolicy.isPending}
              onClick={() => savePolicy.mutate(undefined)}
            >
              保存审批策略
            </Button>
          </div>
        </Card>
      ) : null}

      {/* Tab 2: Response DLP & Playground */}
      {section === 'dlp' ? (
        <div className="grid gap-4 lg:grid-cols-[1.2fr_1fr]">
          <Card className="panel padded flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="m-0 text-sm font-semibold">返回值敏感信息 DLP 自动脱敏</h3>
                <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                  在工具返回内容发送给大模型或写入产物前自动扫描并脱敏密钥、连接串与个人隐私，防止上下文泄密。
                </p>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
                <input
                  type="checkbox"
                  checked={dlpEnabled}
                  onChange={(e) => setDlpEnabled(e.target.checked)}
                  className="size-4 accent-primary"
                />
                启用 DLP 防护
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">命中后的处置动作：</span>
              <Button
                type="button"
                size="sm"
                variant={dlpMode === 'mask' ? 'default' : 'outline'}
                onClick={() => setDlpMode('mask')}
              >
                自动打码脱敏（推荐）
              </Button>
              <Button
                type="button"
                size="sm"
                variant={dlpMode === 'block' ? 'destructive' : 'outline'}
                onClick={() => setDlpMode('block')}
              >
                直接阻断整条返回
              </Button>
            </div>

            <div className="grid gap-2 sm:grid-cols-2">
              {DETECTOR_IDS.map((id) => {
                const meta = DLP_DETECTOR_META[id];
                const checked = detectors.includes(id);
                return (
                  <label
                    key={id}
                    className={`flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-xs transition-colors ${
                      checked ? 'border-primary/50 bg-primary/5' : 'bg-background/50'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleDetector(id)}
                      className="mt-0.5 size-3.5 accent-primary"
                    />
                    <div className="min-w-0">
                      <div className="font-medium">{meta.label}</div>
                      <div className="text-[11px] text-muted-foreground">{meta.description}</div>
                    </div>
                  </label>
                );
              })}
            </div>

            {/* Custom Regex Rules */}
            <div className="border-t pt-3">
              <div className="text-xs font-medium">自定义正则脱敏规则</div>
              <div className="mt-2 grid gap-2 sm:grid-cols-[120px_1fr_130px_auto]">
                <Input
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder="规则名称"
                  className="h-8 text-xs"
                />
                <Input
                  value={customRegex}
                  onChange={(e) => setCustomRegex(e.target.value)}
                  placeholder="正则表达式，如 CORP-[0-9]{8}"
                  className="h-8 font-mono text-xs"
                />
                <Input
                  value={customReplacement}
                  onChange={(e) => setCustomReplacement(e.target.value)}
                  placeholder="替换文本（可选）"
                  className="h-8 text-xs"
                />
                <Button type="button" size="sm" variant="outline" onClick={addCustomPattern}>
                  <Plus size={14} aria-hidden="true" />
                  添加
                </Button>
              </div>
              {customPatterns.length > 0 ? (
                <div className="mt-2 flex flex-col gap-1.5">
                  {customPatterns.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2 rounded border bg-background/60 px-2.5 py-1.5 text-xs"
                    >
                      <div className="min-w-0">
                        <span className="font-medium">{item.name}</span>
                        <code className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[11px]">
                          {item.pattern}
                        </code>
                        {item.replacement ? (
                          <span className="ml-1.5 text-[11px] text-muted-foreground">
                            → {item.replacement}
                          </span>
                        ) : null}
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`删除自定义规则 ${item.name}`}
                        onClick={() =>
                          setCustomPatterns((prev) => prev.filter((x) => x.id !== item.id))
                        }
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="flex justify-end border-t pt-3">
              <Button
                size="sm"
                disabled={savePolicy.isPending}
                onClick={() => savePolicy.mutate(undefined)}
              >
                保存 DLP 策略
              </Button>
            </div>
          </Card>

          {/* Live DLP Playground */}
          <Card className="panel padded flex flex-col gap-3">
            <div>
              <h3 className="m-0 text-sm font-semibold">实时 DLP 脱敏演练场</h3>
              <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                输入任意模拟工具输出文本，即时验证当前勾选规则的脱敏效果（纯内存演练，不保存明文）。
              </p>
            </div>
            <Textarea
              rows={6}
              value={dlpSample}
              onChange={(e) => setDlpSample(e.target.value)}
              className="font-mono text-xs"
              placeholder="粘贴包含测试密钥、手机号、连接串的模拟返回文本..."
            />
            <div className="flex items-center justify-between gap-2">
              <Button
                type="button"
                size="sm"
                disabled={testDlp.isPending || !dlpSample.trim()}
                onClick={() => testDlp.mutate()}
              >
                <EyeOff size={14} aria-hidden="true" />
                {testDlp.isPending ? '扫描中…' : '立即运行脱敏测试'}
              </Button>
              {dlpPreview ? (
                <Badge variant={dlpPreview.redactedCount > 0 ? 'default' : 'secondary'}>
                  命中 {dlpPreview.redactedCount} 处敏感信息
                </Badge>
              ) : null}
            </div>
            {dlpPreview ? (
              <div className="flex flex-col gap-2">
                {dlpPreview.hits.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {dlpPreview.hits.map((hit) => (
                      <Badge key={hit.ruleId} variant="outline" className="text-[11px]">
                        {hit.ruleName} × {hit.count}
                      </Badge>
                    ))}
                  </div>
                ) : null}
                <pre className="m-0 max-h-48 overflow-auto whitespace-pre-wrap rounded-md border bg-background/80 p-2.5 font-mono text-xs">
                  {dlpPreview.redactedText}
                </pre>
              </div>
            ) : null}
          </Card>
        </div>
      ) : null}

      {/* Tab 3: Quotas & Automatic Circuit Breaker */}
      {section === 'quotas' ? (
        <div className="flex flex-col gap-4">
          {/* Live Circuit Breaker & Quota Usage Monitor */}
          {(runtimeQuery.data?.circuits.length ?? 0) > 0 ||
          (runtimeQuery.data?.quotaUsage.length ?? 0) > 0 ? (
            <Card className="panel padded flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="m-0 flex items-center gap-1.5 text-sm font-semibold">
                  <Zap size={15} className="text-amber-500" aria-hidden="true" />
                  运行态熔断器与配额实时监控
                </h3>
                <span className="text-xs text-muted-foreground">每 5 秒自动刷新</span>
              </div>

              {(runtimeQuery.data?.circuits.length ?? 0) > 0 ? (
                <div className="flex flex-col gap-2">
                  <div className="text-xs font-medium text-muted-foreground">工具熔断状态</div>
                  {runtimeQuery.data!.circuits.map((item) => (
                    <div
                      key={item.toolId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-semibold">{item.toolName}</span>
                          <Badge
                            variant={item.state === 'open' ? 'destructive' : 'secondary'}
                            className="text-[10px]"
                          >
                            {item.state === 'open'
                              ? `已熔断 · 剩余 ${item.remainingSeconds}s`
                              : item.state === 'half_open'
                                ? '半开探测中'
                                : `连续失败 ${item.consecutiveFailures} 次`}
                          </Badge>
                          {item.connectionName ? (
                            <span className="text-[11px] text-muted-foreground">
                              连接：{item.connectionName}
                            </span>
                          ) : null}
                        </div>
                        {item.lastError ? (
                          <p className="m-0 mt-1 truncate text-[11px] text-muted-foreground">
                            最近错误：{item.lastError}
                          </p>
                        ) : null}
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={resetCircuit.isPending}
                        onClick={() => resetCircuit.mutate(item.toolId)}
                      >
                        <RotateCcw size={13} aria-hidden="true" />
                        立即复位
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}

              {(runtimeQuery.data?.quotaUsage.length ?? 0) > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <div className="text-xs font-medium text-muted-foreground">当前窗口配额消耗</div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {runtimeQuery.data!.quotaUsage.map((q) => (
                      <div
                        key={`${q.ruleId}:${q.subject}`}
                        className="rounded-md border bg-background/60 px-3 py-2 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium">{q.ruleName}</span>
                          <Badge variant="outline" className="text-[10px]">
                            {q.scope === 'agent' ? 'Agent' : '工具'}
                          </Badge>
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                          {q.subject}
                        </div>
                        <div className="mt-1 flex flex-wrap gap-3 text-[11px] tabular-nums">
                          {q.rpmLimit !== undefined ? (
                            <span>
                              近 1 分钟：<strong>{q.rpmUsed}</strong> / {q.rpmLimit}
                            </span>
                          ) : null}
                          {q.dailyLimit !== undefined ? (
                            <span>
                              今日：<strong>{q.dailyUsed}</strong> / {q.dailyLimit}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </Card>
          ) : null}

          {/* Automatic Circuit Breaker Config */}
          <Card className="panel padded flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="m-0 text-sm font-semibold">工具级自动熔断器（Circuit Breaker）</h3>
                <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                  当单个工具连续报错达到阈值时自动熔断冷却，避免 Agent 死循环或故障上游拖垮整体服务；冷却到期后放行单次半开探测自动恢复。
                </p>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
                <input
                  type="checkbox"
                  checked={circuitEnabled}
                  onChange={(e) => setCircuitEnabled(e.target.checked)}
                  className="size-4 accent-primary"
                />
                启用自动熔断
              </label>
            </div>

            <div className="grid gap-3 md:grid-cols-3">
              <div>
                <label className="text-xs font-medium" htmlFor="cb-threshold">
                  连续失败触发阈值（次）
                </label>
                <Input
                  id="cb-threshold"
                  type="number"
                  min={2}
                  max={50}
                  value={failureThreshold}
                  onChange={(e) => setFailureThreshold(Number(e.target.value) || 5)}
                  className="mt-1 h-8 text-xs"
                />
                <p className="m-0 mt-1 text-[11px] text-muted-foreground">
                  范围 2–50，默认连续失败 5 次
                </p>
              </div>
              <div>
                <label className="text-xs font-medium" htmlFor="cb-cooldown">
                  熔断冷却时间（秒）
                </label>
                <Input
                  id="cb-cooldown"
                  type="number"
                  min={10}
                  max={3600}
                  value={cooldownSeconds}
                  onChange={(e) => setCooldownSeconds(Number(e.target.value) || 60)}
                  className="mt-1 h-8 text-xs"
                />
                <p className="m-0 mt-1 text-[11px] text-muted-foreground">
                  范围 10–3600，冷却内直接返回 503
                </p>
              </div>
              <div className="flex flex-col justify-center">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
                  <input
                    type="checkbox"
                    checked={countToolErrors}
                    onChange={(e) => setCountToolErrors(e.target.checked)}
                    className="size-4 accent-primary"
                  />
                  将工具业务错误（isError=true）计入失败
                </label>
                <p className="m-0 mt-1 text-[11px] text-muted-foreground">
                  关闭后仅在网络/协议/超时等系统异常时计入熔断
                </p>
              </div>
            </div>

            <div>
              <div className="text-xs font-medium">免熔断工具白名单（支持 * 通配符，可选）</div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {ignoreToolPatterns.map((pat) => (
                  <Badge key={pat} variant="secondary" className="gap-1 font-mono text-xs">
                    {pat}
                    <button
                      type="button"
                      aria-label={`移除免熔断规则 ${pat}`}
                      onClick={() =>
                        setIgnoreToolPatterns((prev) => prev.filter((x) => x !== pat))
                      }
                      className="ml-0.5 text-muted-foreground hover:text-foreground"
                    >
                      ×
                    </button>
                  </Badge>
                ))}
              </div>
              <div className="mt-2 flex max-w-md gap-2">
                <Input
                  value={newIgnorePattern}
                  onChange={(e) => setNewIgnorePattern(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addIgnorePattern();
                    }
                  }}
                  placeholder="例如：health_* 或 ping"
                  className="h-8 font-mono text-xs"
                />
                <Button type="button" size="sm" variant="outline" onClick={addIgnorePattern}>
                  <Plus size={13} aria-hidden="true" />
                  添加
                </Button>
              </div>
            </div>
          </Card>

          {/* Per-Agent & Per-Tool Quotas Config */}
          <Card className="panel padded flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="m-0 text-sm font-semibold">Agent / 工具级配额限流</h3>
                <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                  为单个 Agent 或昂贵/敏感工具设置滑动 60 秒 RPM 与每日（UTC）调用上限，超限立即返回 429 拦截并推送告警。
                </p>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
                <input
                  type="checkbox"
                  checked={quotasEnabled}
                  onChange={(e) => setQuotasEnabled(e.target.checked)}
                  className="size-4 accent-primary"
                />
                启用配额限流
              </label>
            </div>

            {quotaRules.length === 0 ? (
              <p className="m-0 rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground">
                暂无配额规则。可在下方为指定 Agent 或高成本工具（如{' '}
                <code className="font-mono">*search*</code>、
                <code className="font-mono">sftp_write*</code>）添加限流规则。
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {quotaRules.map((rule) => {
                  const agentName =
                    rule.scope === 'agent'
                      ? rule.target === '*'
                        ? '全部 Agent（每个独立计数）'
                        : (profilesQuery.data?.find((p) => p.id === rule.target)?.name ??
                          rule.target)
                      : rule.target;
                  return (
                    <div
                      key={rule.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background/60 px-3 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="checkbox"
                          checked={rule.enabled}
                          aria-label={`启用规则 ${rule.name}`}
                          onChange={(e) =>
                            setQuotaRules((prev) =>
                              prev.map((x) =>
                                x.id === rule.id ? { ...x, enabled: e.target.checked } : x,
                              ),
                            )
                          }
                          className="size-4 accent-primary"
                        />
                        <span className="text-xs font-medium">{rule.name}</span>
                        <Badge variant="secondary" className="text-[10px]">
                          {rule.scope === 'agent' ? 'Agent 级' : '工具级'}
                        </Badge>
                        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
                          {agentName}
                        </code>
                        {rule.rpmLimit !== undefined ? (
                          <Badge variant="outline" className="text-[10px] tabular-nums">
                            {rule.rpmLimit} 次/分钟
                          </Badge>
                        ) : null}
                        {rule.dailyLimit !== undefined ? (
                          <Badge variant="outline" className="text-[10px] tabular-nums">
                            {rule.dailyLimit} 次/天
                          </Badge>
                        ) : null}
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`删除配额规则 ${rule.name}`}
                        onClick={() =>
                          setQuotaRules((prev) => prev.filter((x) => x.id !== rule.id))
                        }
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Add new quota rule */}
            <div className="rounded-md border bg-background/40 p-3">
              <div className="mb-2 text-xs font-medium">新增配额规则</div>
              <div className="grid gap-2.5 md:grid-cols-5">
                <div>
                  <label className="text-[11px] text-muted-foreground">规则名称</label>
                  <Input
                    value={newRuleName}
                    onChange={(e) => setNewRuleName(e.target.value)}
                    placeholder="如：研发助手限流"
                    className="mt-1 h-8 text-xs"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground">生效维度</label>
                  <select
                    value={newRuleScope}
                    onChange={(e) => {
                      const next = e.target.value as QuotaScope;
                      setNewRuleScope(next);
                      setNewRuleTarget(next === 'agent' ? '*' : '');
                    }}
                    className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs"
                  >
                    <option value="agent">Agent 级</option>
                    <option value="tool">工具级（通配符）</option>
                  </select>
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground">
                    {newRuleScope === 'agent' ? '目标 Agent' : '工具名 / 通配符'}
                  </label>
                  {newRuleScope === 'agent' ? (
                    <select
                      value={newRuleTarget}
                      onChange={(e) => setNewRuleTarget(e.target.value)}
                      className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs"
                    >
                      <option value="*">全部 Agent（每个独立限流）</option>
                      {(profilesQuery.data ?? []).map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <Input
                      value={newRuleTarget}
                      onChange={(e) => setNewRuleTarget(e.target.value)}
                      placeholder="例如：*search* 或 sftp_write*"
                      className="mt-1 h-8 font-mono text-xs"
                    />
                  )}
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground">每分钟上限 (RPM)</label>
                  <Input
                    type="number"
                    min={1}
                    max={10000}
                    value={newRuleRpm}
                    onChange={(e) => setNewRuleRpm(e.target.value)}
                    placeholder="留空不限"
                    className="mt-1 h-8 text-xs"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground">每日上限 (UTC)</label>
                  <Input
                    type="number"
                    min={1}
                    max={1000000}
                    value={newRuleDaily}
                    onChange={(e) => setNewRuleDaily(e.target.value)}
                    placeholder="留空不限"
                    className="mt-1 h-8 text-xs"
                  />
                </div>
              </div>
              <div className="mt-2.5 flex justify-end">
                <Button type="button" size="sm" variant="outline" onClick={addQuotaRule}>
                  <Plus size={13} aria-hidden="true" />
                  添加配额规则
                </Button>
              </div>
            </div>

            <div className="flex justify-end border-t pt-3">
              <Button
                size="sm"
                disabled={savePolicy.isPending}
                onClick={() => savePolicy.mutate(undefined)}
              >
                保存配额与熔断策略
              </Button>
            </div>
          </Card>
        </div>
      ) : null}

      {/* Tab 4: Feishu / DingTalk / Slack / Custom Webhooks */}
      {section === 'notifications' ? (
        <Card className="panel padded flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="m-0 text-sm font-semibold">飞书 / 钉钉 / Slack 实时告警通道</h3>
              <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                Webhook URL 与签名密钥均使用平台 AES-GCM 密钥加密落库，页面读取仅展示脱敏摘要。
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(['feishu', 'dingtalk', 'slack', 'webhook'] as NotificationProvider[]).map((prov) => (
                <Button
                  key={prov}
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => addChannel(prov)}
                >
                  <Plus size={13} aria-hidden="true" />
                  添加{PROVIDER_META[prov].label.replace('自定义机器人', '').replace(' Incoming Webhook', '')}
                </Button>
              ))}
            </div>
          </div>

          {channels.length === 0 ? (
            <div className="rounded-md border border-dashed p-6 text-center text-xs text-muted-foreground">
              尚未添加任何通知通道。点击上方按钮接入飞书、钉钉或 Slack 机器人，高危工具审批和 DLP 脱敏告警将毫秒级送达群聊。
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {channels.map((ch) => {
                const meta = PROVIDER_META[ch.provider];
                return (
                  <div key={ch.id} className="rounded-lg border bg-background/60 p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b">
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="checkbox"
                          checked={ch.enabled}
                          aria-label={`启用通道 ${ch.name}`}
                          onChange={(e) => updateChannel(ch.id, { enabled: e.target.checked })}
                          className="size-4 accent-primary"
                        />
                        <Input
                          value={ch.name}
                          onChange={(e) => updateChannel(ch.id, { name: e.target.value })}
                          className="h-7 w-44 text-xs font-medium"
                        />
                        <Badge variant="secondary" className="text-[11px]">
                          {meta.label}
                        </Badge>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={
                            testWebhook.isPending || (!ch.webhookConfigured && !ch.webhookUrl.trim())
                          }
                          onClick={() => testWebhook.mutate(ch)}
                        >
                          <Send size={13} aria-hidden="true" />
                          发送测试消息
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-label={`删除通道 ${ch.name}`}
                          onClick={() => setChannels((prev) => prev.filter((x) => x.id !== ch.id))}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </Button>
                      </div>
                    </div>

                    <div className="mt-3 grid gap-3 md:grid-cols-2">
                      <div>
                        <label className="text-[11px] font-medium text-muted-foreground">
                          Webhook URL {ch.webhookConfigured ? `（已保存：${ch.webhookPreview}）` : '*'}
                        </label>
                        <Input
                          type="url"
                          value={ch.webhookUrl}
                          onChange={(e) => updateChannel(ch.id, { webhookUrl: e.target.value })}
                          placeholder={
                            ch.webhookConfigured ? '留空保持已保存的加密 URL' : meta.placeholder
                          }
                          className="mt-1 h-8 font-mono text-xs"
                        />
                      </div>
                      <div>
                        <label className="text-[11px] font-medium text-muted-foreground">
                          签名密钥 {ch.secretConfigured ? '（已加密保存）' : '（可选）'}
                        </label>
                        <Input
                          type="password"
                          value={ch.secret}
                          onChange={(e) =>
                            updateChannel(ch.id, { secret: e.target.value, clearSecret: false })
                          }
                          placeholder={ch.secretConfigured ? '留空保持原密钥' : meta.secretHint}
                          className="mt-1 h-8 font-mono text-xs"
                        />
                      </div>
                    </div>

                    <div className="mt-3 flex flex-wrap items-center gap-3">
                      <span className="text-[11px] text-muted-foreground">订阅事件：</span>
                      {(Object.keys(EVENT_LABELS) as NotificationEventType[]).map((ev) => (
                        <label
                          key={ev}
                          className="inline-flex cursor-pointer items-center gap-1.5 text-xs"
                        >
                          <input
                            type="checkbox"
                            checked={ch.events.includes(ev)}
                            onChange={() => toggleChannelEvent(ch.id, ev)}
                            className="size-3.5 accent-primary"
                          />
                          {EVENT_LABELS[ev]}
                        </label>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex justify-end border-t pt-3">
            <Button
              size="sm"
              disabled={savePolicy.isPending}
              onClick={() => savePolicy.mutate(undefined)}
            >
              保存通知通道配置
            </Button>
          </div>
        </Card>
      ) : null}

      {/* Tab 4: Audit Events */}
      {section === 'audit' ? (
        <Card className="panel padded">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="m-0 text-sm font-semibold">安全防火墙实时审计记录</h3>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={exportingFormat !== null}
                onClick={() => void exportAudit('csv')}
              >
                <Download size={13} aria-hidden="true" />
                {exportingFormat === 'csv' ? '导出中…' : '导出 CSV'}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={exportingFormat !== null}
                onClick={() => void exportAudit('json')}
              >
                <Download size={13} aria-hidden="true" />
                {exportingFormat === 'json' ? '导出中…' : '导出 JSON'}
              </Button>
            </div>
          </div>
          {(eventsQuery.data?.length ?? 0) === 0 ? (
            <p className="m-0 py-6 text-center text-xs text-muted-foreground">
              暂无防火墙拦截或脱敏记录。开启防护后，高危审批决策与 DLP 脱敏命中将实时记录在此（绝不记录敏感明文）。
            </p>
          ) : (
            <div className="flex flex-col divide-y">
              {(eventsQuery.data ?? []).map((ev) => (
                <div key={ev.id} className="flex flex-wrap items-start justify-between gap-2 py-2.5">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge
                        variant={
                          ev.kind === 'approval_approved'
                            ? 'secondary'
                            : ev.kind === 'dlp_masked'
                              ? 'default'
                              : 'destructive'
                        }
                        className="text-[10px]"
                      >
                        {ev.kind === 'approval_approved'
                          ? '审批放行'
                          : ev.kind === 'approval_denied'
                            ? '审批拒绝'
                            : ev.kind === 'approval_timeout'
                              ? '审批超时'
                              : ev.kind === 'approval_aborted'
                                ? '连接中断'
                                : ev.kind === 'dlp_masked'
                                  ? 'DLP 脱敏'
                                  : ev.kind === 'dlp_blocked'
                                    ? 'DLP 阻断'
                                    : ev.kind === 'quota_exceeded'
                                      ? '配额限流'
                                      : ev.kind === 'circuit_opened'
                                        ? '触发熔断'
                                        : ev.kind === 'circuit_blocked'
                                          ? '熔断拦截'
                                          : '通知失败'}
                      </Badge>
                      <span className="text-xs font-medium">{ev.summary}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      {ev.connectionName ? <span>连接：{ev.connectionName}</span> : null}
                      {ev.profileName ? <span>Agent：{ev.profileName}</span> : null}
                      {ev.rules?.length ? <span>命中规则：{ev.rules.join('、')}</span> : null}
                      {ev.note ? <span>备注：{ev.note}</span> : null}
                    </div>
                  </div>
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    {relativeTime(ev.at)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Card>
      ) : null}
    </div>
  );
}
