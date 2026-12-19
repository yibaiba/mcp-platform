import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { networkConfiguration, type Database } from '@platform/db';
import {
  DEFAULT_CIRCUIT_BREAKER_POLICY,
  DEFAULT_GUARDRAILS_POLICY,
  DEFAULT_QUOTA_POLICY,
  dlpTestInputSchema,
  guardrailDecisionInputSchema,
  guardrailsPolicyInputSchema,
  notificationTestInputSchema,
  storedGuardrailsPolicySchema,
  toolSafetyLabels,
  type GuardrailAuditEvent,
  type GuardrailSafetyLevel,
  type GuardrailsRuntimeSnapshot,
  type NotificationEventType,
  type PendingGuardrailApproval,
  type PublicGuardrailsPolicy,
  type StoredGuardrailsPolicy,
  type StoredNotificationChannel,
  type ToolSafety,
} from '@platform/contracts';
import type { CallToolResult } from '@platform/mcp';
import type { Vault } from '../../shared/crypto.js';
import { AppError } from '../../shared/errors.js';
import type { RuntimeEvents } from '../../shared/runtimeEvents.js';
import {
  sanitizeArgumentsPreview,
  scanTextForDlp,
  scanToolResultForDlp,
  validateCustomDlpPattern,
} from './dlpEngine.js';
import {
  assertValidWebhookUrl,
  deliverWebhookNotification,
  maskWebhookUrl,
  type WebhookNotificationPayload,
} from './webhookNotifier.js';
import { matchGlob, QuotaCircuitEngine } from './quotaCircuitEngine.js';

const MAX_EVENTS_PER_OWNER = 120;
const WINDOW_24H_MS = 24 * 3_600_000;
const MAX_RESOLVED_HISTORY = 500;
const MAX_CONSUMED_NONCES = 2_000;

const remoteApprovalTokenPayloadSchema = z
  .object({
    v: z.literal(1),
    aid: z.string().min(1).max(128),
    oid: z.string().min(1).max(128),
    nonce: z.string().min(16).max(128),
    exp: z.number().int().positive(),
  })
  .strict();

type RemoteApprovalTokenPayload = z.infer<typeof remoteApprovalTokenPayloadSchema>;

export const remoteApprovalDecisionInputSchema = z
  .object({
    token: z.string().trim().min(1).max(4096),
    decision: z.enum(['approve', 'deny']),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export type RemoteApprovalStatus = 'pending' | 'resolved' | 'expired';

export type RemoteApprovalView = {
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

export type RemoteApprovalDecisionResult = {
  id: string;
  decision: 'approve' | 'deny';
  status: 'resolved';
  toolName: string;
  resolvedAt: string;
};

type RemoteApprovalResolution = {
  approvalId: string;
  ownerId: string;
  nonce: string;
  agentName: string;
  toolName: string;
  connectionName: string;
  safety: ToolSafety;
  matchedReason: string;
  argumentsPreview: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
  status: 'resolved' | 'expired';
  decision: 'approve' | 'deny' | 'timeout' | 'aborted';
  resolvedAt: string;
};

type PendingRecord = {
  approval: PendingGuardrailApproval;
  ownerId: string;
  remoteNonce: string;
  resolve: (result: {
    decision: 'approve' | 'deny' | 'timeout' | 'aborted';
    note?: string;
    viaRemote?: boolean;
  }) => void;
  settled: boolean;
  timer: NodeJS.Timeout;
};

function safeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function rowIdFor(ownerId: string) {
  return `guardrails:${ownerId}`;
}

function aadFor(ownerId: string) {
  return `guardrails:${ownerId}`;
}

function matchGlobPattern(pattern: string, target: string): boolean {
  return matchGlob(pattern, target);
}

function toPublicPolicy(policy: StoredGuardrailsPolicy): PublicGuardrailsPolicy {
  return {
    approval: policy.approval,
    dlp: policy.dlp,
    quotas: policy.quotas,
    circuitBreaker: policy.circuitBreaker,
    channels: policy.channels.map((ch) => ({
      id: ch.id,
      name: ch.name,
      provider: ch.provider,
      enabled: ch.enabled,
      webhookPreview: maskWebhookUrl(ch.webhookUrl),
      webhookConfigured: Boolean(ch.webhookUrl),
      secretConfigured: Boolean(ch.secret),
      events: ch.events,
    })),
  };
}

export class GuardrailsService {
  private readonly cache = new Map<string, { revision: number; policy: StoredGuardrailsPolicy }>();
  private readonly pending = new Map<string, PendingRecord>();
  private readonly resolvedApprovals = new Map<string, RemoteApprovalResolution>();
  private readonly consumedNonces = new Set<string>();
  private readonly events = new Map<string, GuardrailAuditEvent[]>();
  private readonly rugPullAlertedAt = new Map<string, number>();
  private readonly quotaCircuit = new QuotaCircuitEngine();
  private readonly remoteSigningKey = createHmac('sha256', randomBytes(32))
    .update('mcp-platform:guardrails:remote-approval:v1')
    .digest();

  constructor(
    private readonly deps: {
      db: Database;
      vault: Vault;
      events: RuntimeEvents;
      publicUrl: string;
      fetch?: typeof globalThis.fetch;
    },
  ) {}

  private signRemoteApprovalToken(payload: RemoteApprovalTokenPayload): string {
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signingInput = `v1.${payloadB64}`;
    const sigB64 = createHmac('sha256', this.remoteSigningKey)
      .update(signingInput)
      .digest('base64url');
    return `${signingInput}.${sigB64}`;
  }

  private verifyRemoteApprovalToken(token: string): RemoteApprovalTokenPayload {
    if (!token || typeof token !== 'string') {
      throw new AppError('INVALID_APPROVAL_TOKEN', '缺少有效的远程审批令牌', 401);
    }
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) {
      throw new AppError('INVALID_APPROVAL_TOKEN', '远程审批链接无效或格式错误', 401);
    }
    const [version, payloadB64, sigB64] = parts;
    const expectedSig = createHmac('sha256', this.remoteSigningKey)
      .update(`${version}.${payloadB64}`)
      .digest();
    const providedSig = Buffer.from(sigB64, 'base64url');
    if (
      providedSig.length !== expectedSig.length ||
      providedSig.toString('base64url') !== sigB64 ||
      !timingSafeEqual(providedSig, expectedSig)
    ) {
      throw new AppError('INVALID_APPROVAL_TOKEN', '远程审批链接无效或签名校验失败', 401);
    }
    try {
      const raw = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as unknown;
      const parsed = remoteApprovalTokenPayloadSchema.safeParse(raw);
      if (!parsed.success) {
        throw new AppError('INVALID_APPROVAL_TOKEN', '远程审批令牌内容无效', 401);
      }
      return parsed.data;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('INVALID_APPROVAL_TOKEN', '远程审批令牌解析失败', 401);
    }
  }

  private markNonceConsumed(nonce: string) {
    this.consumedNonces.add(nonce);
    while (this.consumedNonces.size > MAX_CONSUMED_NONCES) {
      const oldest = this.consumedNonces.values().next().value;
      if (oldest === undefined) break;
      this.consumedNonces.delete(oldest);
    }
  }

  private recordResolvedApproval(entry: RemoteApprovalResolution) {
    this.resolvedApprovals.set(entry.approvalId, entry);
    while (this.resolvedApprovals.size > MAX_RESOLVED_HISTORY) {
      const oldest = this.resolvedApprovals.keys().next().value;
      if (oldest === undefined) break;
      this.resolvedApprovals.delete(oldest);
    }
  }

  private remoteApprovalUrlFor(token: string): string {
    return `${this.deps.publicUrl.replace(/\/$/, '')}/approve-action?token=${encodeURIComponent(token)}`;
  }

  private cloneDefault(): StoredGuardrailsPolicy {
    return {
      approval: {
        ...DEFAULT_GUARDRAILS_POLICY.approval,
        levels: [...DEFAULT_GUARDRAILS_POLICY.approval.levels],
        toolPatterns: [...DEFAULT_GUARDRAILS_POLICY.approval.toolPatterns],
      },
      dlp: {
        ...DEFAULT_GUARDRAILS_POLICY.dlp,
        detectors: [...DEFAULT_GUARDRAILS_POLICY.dlp.detectors],
        customPatterns: [],
      },
      quotas: {
        ...DEFAULT_QUOTA_POLICY,
        rules: [],
      },
      circuitBreaker: {
        ...DEFAULT_CIRCUIT_BREAKER_POLICY,
        ignoreToolPatterns: [],
      },
      channels: [],
    };
  }

  private async loadStored(ownerId: string): Promise<StoredGuardrailsPolicy> {
    const id = rowIdFor(ownerId);
    const [meta] = await this.deps.db
      .select({ revision: networkConfiguration.revision })
      .from(networkConfiguration)
      .where(eq(networkConfiguration.id, id));
    const revision = meta?.revision ?? 0;
    const hit = this.cache.get(ownerId);
    if (hit && hit.revision === revision) return hit.policy;

    if (!meta) {
      const def = this.cloneDefault();
      this.cache.set(ownerId, { revision: 0, policy: def });
      return def;
    }

    const [row] = await this.deps.db
      .select()
      .from(networkConfiguration)
      .where(eq(networkConfiguration.id, id));
    if (!row) {
      const def = this.cloneDefault();
      this.cache.set(ownerId, { revision: 0, policy: def });
      return def;
    }

    const opened = this.deps.vault.open<unknown>(row.encrypted, aadFor(ownerId));
    const parsed = storedGuardrailsPolicySchema.safeParse(opened);
    const policy = parsed.success ? parsed.data : this.cloneDefault();
    this.cache.set(ownerId, { revision: row.revision, policy });
    return policy;
  }

  async getPolicy(ownerId: string): Promise<PublicGuardrailsPolicy> {
    return toPublicPolicy(await this.loadStored(ownerId));
  }

  async savePolicy(ownerId: string, rawInput: unknown): Promise<PublicGuardrailsPolicy> {
    const parsed = guardrailsPolicyInputSchema.parse(rawInput);

    for (const custom of parsed.dlp.customPatterns) {
      const check = validateCustomDlpPattern(custom.pattern);
      if (!check.ok) {
        throw new AppError('INVALID_DLP_PATTERN', `规则「${custom.name}」无效：${check.error}`, 400);
      }
    }

    const current = await this.loadStored(ownerId);
    const existingById = new Map(current.channels.map((c) => [c.id, c]));

    const nextChannels: StoredNotificationChannel[] = parsed.channels.map((ch) => {
      const existing = existingById.get(ch.id);
      const webhookUrl = ch.webhookUrl?.trim() || existing?.webhookUrl || '';
      if (!webhookUrl) {
        throw new AppError('WEBHOOK_URL_REQUIRED', `通知通道「${ch.name}」缺少 Webhook URL`, 400);
      }
      try {
        assertValidWebhookUrl(webhookUrl);
      } catch (error) {
        throw new AppError(
          'INVALID_WEBHOOK_URL',
          `通知通道「${ch.name}」：${error instanceof Error ? error.message : 'URL 无效'}`,
          400,
        );
      }
      const secret = ch.clearSecret
        ? undefined
        : ch.secret?.trim()
          ? ch.secret.trim()
          : existing?.secret;
      return {
        id: ch.id,
        name: ch.name,
        provider: ch.provider,
        enabled: ch.enabled,
        webhookUrl,
        ...(secret ? { secret } : {}),
        events: ch.events,
      };
    });

    const stored: StoredGuardrailsPolicy = {
      approval: parsed.approval,
      dlp: parsed.dlp,
      quotas: parsed.quotas,
      circuitBreaker: parsed.circuitBreaker,
      channels: nextChannels,
    };

    const id = rowIdFor(ownerId);
    const encrypted = this.deps.vault.seal(stored, aadFor(ownerId));
    const [existingRow] = await this.deps.db
      .select({ revision: networkConfiguration.revision })
      .from(networkConfiguration)
      .where(eq(networkConfiguration.id, id));
    const nextRevision = (existingRow?.revision ?? 0) + 1;

    if (existingRow) {
      await this.deps.db
        .update(networkConfiguration)
        .set({ revision: nextRevision, encrypted })
        .where(eq(networkConfiguration.id, id));
    } else {
      await this.deps.db
        .insert(networkConfiguration)
        .values({ id, revision: nextRevision, encrypted });
    }

    this.cache.set(ownerId, { revision: nextRevision, policy: stored });
    return toPublicPolicy(stored);
  }

  private pushEvent(ownerId: string, event: Omit<GuardrailAuditEvent, 'id' | 'at'>) {
    const record: GuardrailAuditEvent = {
      id: randomUUID(),
      at: new Date().toISOString(),
      ...event,
    };
    const list = this.events.get(ownerId) ?? [];
    list.unshift(record);
    if (list.length > MAX_EVENTS_PER_OWNER) list.length = MAX_EVENTS_PER_OWNER;
    this.events.set(ownerId, list);
  }

  private actionUrl(): string {
    return `${this.deps.publicUrl.replace(/\/$/, '')}/tools?tab=guardrails`;
  }

  private dispatchNotifications(
    ownerId: string,
    eventType: NotificationEventType,
    payload: Omit<WebhookNotificationPayload, 'event' | 'sentAt' | 'actionUrl'>,
  ) {
    void this.loadStored(ownerId)
      .then(async (policy) => {
        const targets = policy.channels.filter(
          (ch) => ch.enabled && ch.events.includes(eventType),
        );
        if (targets.length === 0) return;
        const fullPayload: WebhookNotificationPayload = {
          ...payload,
          event: eventType,
          actionUrl: this.actionUrl(),
          sentAt: new Date().toISOString(),
        };
        await Promise.all(
          targets.map(async (ch) => {
            const res = await deliverWebhookNotification(ch, fullPayload, this.deps.fetch);
            if (!res.ok) {
              this.pushEvent(ownerId, {
                kind: 'notification_failed',
                summary: `通知通道「${ch.name}」投递失败：${res.error ?? '未知错误'}`,
              });
            }
          }),
        );
      })
      .catch(() => {});
  }

  /**
   * Evaluates whether a tool call requires pre-execution human approval.
   * Runs strictly BEFORE upstream execution, so denials/timeouts/disconnects never cause side effects or replay.
   */
  async evaluatePreCall(input: {
    ownerId: string;
    callId: string;
    toolId: string;
    toolName: string;
    exposedName?: string;
    connectionId: string;
    connectionName: string;
    profileId?: string;
    profileName?: string;
    safety: ToolSafety;
    entry: string;
    arguments: Record<string, unknown>;
    signal: AbortSignal;
    onWaiting?: () => Promise<void>;
    onResumed?: () => Promise<void>;
  }): Promise<void> {
    const policy = await this.loadStored(input.ownerId);
    const displayTool = input.exposedName ?? input.toolName;

    // 1. Per-tool automatic circuit breaker check (fast-fail before approval or upstream)
    const circuit = this.quotaCircuit.checkCircuit({
      ownerId: input.ownerId,
      toolId: input.toolId,
      toolName: input.toolName,
      exposedName: input.exposedName,
      policy: policy.circuitBreaker,
    });
    if (!circuit.allowed) {
      this.pushEvent(input.ownerId, {
        kind: 'circuit_blocked',
        callId: input.callId,
        toolName: displayTool,
        connectionName: input.connectionName,
        profileName: input.profileName,
        summary: `工具 ${displayTool} 处于自动熔断状态（剩余冷却 ${circuit.remainingSeconds}s，已连续失败 ${circuit.consecutiveFailures} 次）`,
        note: circuit.lastError,
      });
      throw new AppError(
        'CIRCUIT_OPEN',
        `工具「${displayTool}」因连续失败 ${circuit.consecutiveFailures} 次已触发自动熔断，请在 ${circuit.remainingSeconds} 秒后重试或前往安全防火墙手动复位`,
        503,
      );
    }

    // 2. Per-Agent / Per-Tool sliding-window RPM & UTC-day quota enforcement
    const quota = this.quotaCircuit.checkAndConsumeQuota({
      ownerId: input.ownerId,
      profileId: input.profileId,
      profileName: input.profileName,
      toolName: input.toolName,
      exposedName: input.exposedName,
      policy: policy.quotas,
    });
    if (!quota.allowed) {
      if (circuit.isProbe) this.quotaCircuit.releaseProbe(input.ownerId, input.toolId);
      const windowLabel = quota.window === 'rpm' ? '每分钟' : '每日';
      const scopeLabel = quota.rule.scope === 'agent' ? 'Agent 级' : '工具级';
      this.pushEvent(input.ownerId, {
        kind: 'quota_exceeded',
        callId: input.callId,
        toolName: displayTool,
        connectionName: input.connectionName,
        profileName: input.profileName,
        summary: `命中${scopeLabel}配额规则「${quota.rule.name}」（${windowLabel}上限 ${quota.limit} 次，预计 ${quota.retryAfterSeconds}s 后恢复）`,
        rules: [quota.rule.name],
      });
      if (quota.shouldNotify) {
        this.dispatchNotifications(input.ownerId, 'quota_exceeded', {
          title: `配额限流触发：${quota.rule.name}`,
          severity: 'warning',
          summary: `调用工具 ${displayTool} 命中${scopeLabel}${windowLabel}配额上限（${quota.used}/${quota.limit}），已拦截。`,
          fields: [
            { label: '规则名称', value: quota.rule.name },
            { label: '范围 / 目标', value: `${scopeLabel} · ${quota.rule.target}` },
            { label: '工具 / 连接', value: `${displayTool}（${input.connectionName}）` },
            ...(input.profileName ? [{ label: 'Agent', value: input.profileName }] : []),
            { label: '预计恢复', value: `${quota.retryAfterSeconds} 秒后` },
          ],
        });
      }
      throw new AppError(
        'RATE_LIMIT_EXCEEDED',
        `已超出${scopeLabel}配额规则「${quota.rule.name}」的${windowLabel}调用上限（${quota.limit} 次），请在 ${quota.retryAfterSeconds} 秒后重试`,
        429,
      );
    }

    if (!policy.approval.enabled) return;

    let matchedReason = '';
    if (
      input.safety !== 'readOnly' &&
      policy.approval.levels.includes(input.safety as GuardrailSafetyLevel)
    ) {
      matchedReason = `工具安全分级命中「${toolSafetyLabels[input.safety]}」拦截规则`;
    } else if (policy.approval.toolPatterns.length > 0) {
      const matchedPattern = policy.approval.toolPatterns.find(
        (pat) =>
          matchGlobPattern(pat, input.toolName) ||
          (input.exposedName ? matchGlobPattern(pat, input.exposedName) : false),
      );
      if (matchedPattern) {
        matchedReason = `工具名称命中规则「${matchedPattern}」`;
      }
    }

    if (!matchedReason) return;

    const approvalId = randomUUID();
    const now = Date.now();
    const timeoutMs = policy.approval.timeoutSeconds * 1000;
    const expiresAtMs = now + timeoutMs;
    const argsPreview = sanitizeArgumentsPreview(input.arguments);
    const remoteNonce = randomBytes(16).toString('base64url');
    const remoteToken = this.signRemoteApprovalToken({
      v: 1,
      aid: approvalId,
      oid: input.ownerId,
      nonce: remoteNonce,
      exp: expiresAtMs,
    });
    const remoteApprovalUrl = this.remoteApprovalUrlFor(remoteToken);

    const approval: PendingGuardrailApproval = {
      id: approvalId,
      callId: input.callId,
      toolId: input.toolId,
      toolName: input.exposedName ?? input.toolName,
      connectionId: input.connectionId,
      connectionName: input.connectionName,
      profileId: input.profileId,
      profileName: input.profileName,
      safety: input.safety,
      matchedReason,
      entry: input.entry,
      argumentsPreview: argsPreview,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };

    if (input.onWaiting) await input.onWaiting();

    const outcome = await new Promise<{
      decision: 'approve' | 'deny' | 'timeout' | 'aborted';
      note?: string;
      viaRemote?: boolean;
    }>((resolve) => {
      const settle = (res: {
        decision: 'approve' | 'deny' | 'timeout' | 'aborted';
        note?: string;
        viaRemote?: boolean;
      }) => {
        const rec = this.pending.get(approvalId);
        if (!rec || rec.settled) return;
        rec.settled = true;
        clearTimeout(rec.timer);
        this.pending.delete(approvalId);
        input.signal.removeEventListener('abort', onAbort);
        this.recordResolvedApproval({
          approvalId,
          ownerId: input.ownerId,
          nonce: rec.remoteNonce,
          agentName: approval.profileName ?? approval.entry,
          toolName: approval.toolName,
          connectionName: approval.connectionName,
          safety: approval.safety,
          matchedReason: approval.matchedReason,
          argumentsPreview: approval.argumentsPreview,
          createdAt: approval.createdAt,
          expiresAt: approval.expiresAt,
          status: res.decision === 'timeout' ? 'expired' : 'resolved',
          decision: res.decision,
          resolvedAt: new Date().toISOString(),
        });
        resolve(res);
      };

      const onAbort = () => settle({ decision: 'aborted' });

      const timer = setTimeout(() => settle({ decision: 'timeout' }), timeoutMs);
      this.pending.set(approvalId, {
        approval,
        ownerId: input.ownerId,
        remoteNonce,
        resolve: settle,
        settled: false,
        timer,
      });

      this.deps.events.publish({
        ownerId: input.ownerId,
        kind: 'guardrail_approval',
        id: approvalId,
        status: 'pending',
        revision: 1,
      });

      this.dispatchNotifications(input.ownerId, 'approval_required', {
        title: `高危工具待审批：${approval.toolName}`,
        severity: input.safety === 'destructive' ? 'danger' : 'warning',
        summary: `${matchedReason}，调用已暂停等待人工放行（${policy.approval.timeoutSeconds} 秒内有效）。`,
        remoteApprovalUrl,
        fields: [
          { label: '工具名称', value: approval.toolName },
          { label: '风险等级', value: toolSafetyLabels[input.safety] },
          { label: '所属连接', value: input.connectionName },
          { label: '调用方', value: input.profileName ?? input.entry },
          {
            label: '参数摘要（已脱敏）',
            value: JSON.stringify(argsPreview).slice(0, 220),
          },
        ],
      });

      if (input.signal.aborted) {
        onAbort();
      } else {
        input.signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    this.deps.events.publish({
      ownerId: input.ownerId,
      kind: 'guardrail_approval',
      id: approvalId,
      status: outcome.decision,
      revision: 2,
    });

    if (outcome.decision === 'approve') {
      this.pushEvent(input.ownerId, {
        kind: 'approval_approved',
        callId: input.callId,
        toolName: approval.toolName,
        connectionName: input.connectionName,
        profileName: input.profileName,
        safety: input.safety,
        summary: outcome.viaRemote
          ? `人工已通过手机端远程审批放行高危工具「${approval.toolName}」执行`
          : `人工已放行高危工具「${approval.toolName}」执行`,
        note: outcome.note,
      });
      if (input.onResumed) await input.onResumed();
      return;
    }

    if (outcome.decision === 'deny') {
      this.pushEvent(input.ownerId, {
        kind: 'approval_denied',
        callId: input.callId,
        toolName: approval.toolName,
        connectionName: input.connectionName,
        profileName: input.profileName,
        safety: input.safety,
        summary: outcome.viaRemote
          ? `安全防火墙已通过手机端远程审批拒绝「${approval.toolName}」执行`
          : `安全防火墙已拒绝「${approval.toolName}」执行`,
        note: outcome.note,
      });
      const detail = outcome.note ? `（审批备注：${outcome.note}）` : '';
      throw new AppError(
        'GUARDRAIL_DENIED',
        `安全防火墙已拒绝执行高危工具「${approval.toolName}」${detail}`,
        403,
      );
    }

    if (outcome.decision === 'timeout') {
      this.pushEvent(input.ownerId, {
        kind: 'approval_timeout',
        callId: input.callId,
        toolName: approval.toolName,
        connectionName: input.connectionName,
        profileName: input.profileName,
        safety: input.safety,
        summary: `高危工具「${approval.toolName}」审批超时（${policy.approval.timeoutSeconds}s），已拦截`,
      });
      throw new AppError(
        'GUARDRAIL_TIMEOUT',
        `高危工具「${approval.toolName}」审批已超时（${policy.approval.timeoutSeconds} 秒），防火墙已自动拦截执行`,
        408,
      );
    }

    this.pushEvent(input.ownerId, {
      kind: 'approval_aborted',
      callId: input.callId,
      toolName: approval.toolName,
      connectionName: input.connectionName,
      profileName: input.profileName,
      safety: input.safety,
      summary: `调用方在审批期间断开连接，已取消「${approval.toolName}」执行`,
    });
    throw new AppError('GUARDRAIL_ABORTED', '调用在审批期间已取消或断开，未执行上游工具', 409);
  }

  /**
   * Scans tool response content & structuredContent for sensitive data when DLP is enabled.
   * Never logs or persists matched secret plaintext.
   */
  async evaluatePostCall(input: {
    ownerId: string;
    callId: string;
    toolName: string;
    connectionName: string;
    profileName?: string;
    result: CallToolResult;
  }): Promise<CallToolResult> {
    const policy = await this.loadStored(input.ownerId);
    if (!policy.dlp.enabled) return input.result;

    const scanned = scanToolResultForDlp(input.result, policy.dlp);
    if (scanned.redactedCount === 0) return input.result;

    const ruleNames = scanned.hits.map((h) => h.ruleName);
    const blocked = policy.dlp.mode === 'block';

    this.pushEvent(input.ownerId, {
      kind: blocked ? 'dlp_blocked' : 'dlp_masked',
      callId: input.callId,
      toolName: input.toolName,
      connectionName: input.connectionName,
      profileName: input.profileName,
      summary: blocked
        ? `DLP 拦截「${input.toolName}」返回值：命中 ${scanned.redactedCount} 处敏感信息`
        : `DLP 自动脱敏「${input.toolName}」返回值：打码 ${scanned.redactedCount} 处敏感信息`,
      rules: ruleNames,
      redactedCount: scanned.redactedCount,
    });

    this.dispatchNotifications(input.ownerId, 'dlp_triggered', {
      title: blocked
        ? `DLP 已阻断敏感信息外泄：${input.toolName}`
        : `DLP 已自动脱敏返回值：${input.toolName}`,
      severity: blocked ? 'danger' : 'warning',
      summary: `在工具返回值中检测到 ${scanned.redactedCount} 处敏感信息，已执行${blocked ? '阻断返回' : '自动打码脱敏'}（日志不记录明文）。`,
      fields: [
        { label: '工具名称', value: input.toolName },
        { label: '所属连接', value: input.connectionName },
        { label: '调用方', value: input.profileName ?? 'dashboard' },
        { label: '命中规则', value: ruleNames.join('、') },
        { label: '处置数量', value: `${scanned.redactedCount} 处` },
      ],
    });

    if (blocked) {
      throw new AppError(
        'GUARDRAIL_DLP_BLOCKED',
        `工具「${input.toolName}」返回内容包含敏感信息（${ruleNames.join('、')}），已被 DLP 安全策略阻断`,
        403,
      );
    }

    return scanned.value;
  }

  notifyRugPull(ownerId: string, info: { connectionName: string; toolNames: string[] }) {
    if (info.toolNames.length === 0) return;
    const dedupKey = `${ownerId}:${info.connectionName}:${[...info.toolNames].sort().join(',')}`;
    const last = this.rugPullAlertedAt.get(dedupKey) ?? 0;
    if (Date.now() - last < 10 * 60_000) return;
    this.rugPullAlertedAt.set(dedupKey, Date.now());
    this.dispatchNotifications(ownerId, 'rug_pull_detected', {
      title: `检测到工具定义静默变更（Rug-Pull 预警）`,
      severity: 'danger',
      summary: `连接「${info.connectionName}」有 ${info.toolNames.length} 个工具定义发生变更，请及时复核。`,
      fields: [
        { label: '连接名称', value: info.connectionName },
        { label: '变更工具', value: info.toolNames.slice(0, 8).join('、') },
      ],
    });
  }

  listPendingApprovals(ownerId: string): PendingGuardrailApproval[] {
    const out: PendingGuardrailApproval[] = [];
    for (const rec of this.pending.values()) {
      if (rec.ownerId === ownerId && !rec.settled) {
        out.push(rec.approval);
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  decideApproval(ownerId: string, approvalId: string, rawInput: unknown) {
    const parsed = guardrailDecisionInputSchema.parse(rawInput);
    const rec = this.pending.get(approvalId);
    if (!rec || rec.ownerId !== ownerId || rec.settled) {
      throw new AppError('APPROVAL_NOT_FOUND', '该审批请求不存在、已过期或已处理', 404);
    }
    rec.resolve({ decision: parsed.decision, note: parsed.note });
    return { id: approvalId, decision: parsed.decision };
  }

  /**
   * Issues a signed remote approval token for an existing pending approval (used by tests & internal helpers).
   */
  issueRemoteApprovalTokenForPending(ownerId: string, approvalId: string, expiresAtMs?: number): string {
    const rec = this.pending.get(approvalId);
    if (!rec || rec.ownerId !== ownerId || rec.settled) {
      throw new AppError('APPROVAL_NOT_FOUND', '该审批请求不存在、已过期或已处理', 404);
    }
    const exp = expiresAtMs ?? Date.parse(rec.approval.expiresAt);
    return this.signRemoteApprovalToken({
      v: 1,
      aid: approvalId,
      oid: ownerId,
      nonce: rec.remoteNonce,
      exp,
    });
  }

  /**
   * Public signed inspection for mobile 1-tap approval landing page.
   * Verifies HMAC signature & expiry; returns only redacted approval details (never credentials).
   */
  inspectRemoteApproval(token: string): RemoteApprovalView {
    const payload = this.verifyRemoteApprovalToken(token);
    const now = Date.now();
    const rec = this.pending.get(payload.aid);

    if (rec && !rec.settled) {
      if (rec.ownerId !== payload.oid || !safeStringEqual(rec.remoteNonce, payload.nonce)) {
        throw new AppError('INVALID_APPROVAL_TOKEN', '远程审批令牌与审批记录不匹配', 401);
      }
      if (now >= payload.exp) {
        rec.resolve({ decision: 'timeout' });
        return {
          approvalId: rec.approval.id,
          agentName: rec.approval.profileName ?? rec.approval.entry,
          toolName: rec.approval.toolName,
          connectionName: rec.approval.connectionName,
          safety: rec.approval.safety,
          matchedReason: rec.approval.matchedReason,
          argumentsPreview: rec.approval.argumentsPreview,
          createdAt: rec.approval.createdAt,
          expiresAt: new Date(payload.exp).toISOString(),
          status: 'expired',
          decision: 'timeout',
          resolvedAt: new Date(now).toISOString(),
        };
      }
      return {
        approvalId: rec.approval.id,
        agentName: rec.approval.profileName ?? rec.approval.entry,
        toolName: rec.approval.toolName,
        connectionName: rec.approval.connectionName,
        safety: rec.approval.safety,
        matchedReason: rec.approval.matchedReason,
        argumentsPreview: rec.approval.argumentsPreview,
        createdAt: rec.approval.createdAt,
        expiresAt: new Date(payload.exp).toISOString(),
        status: 'pending',
      };
    }

    const resolved = this.resolvedApprovals.get(payload.aid);
    if (resolved) {
      if (resolved.ownerId !== payload.oid || !safeStringEqual(resolved.nonce, payload.nonce)) {
        throw new AppError('INVALID_APPROVAL_TOKEN', '远程审批令牌与审批记录不匹配', 401);
      }
      return {
        approvalId: resolved.approvalId,
        agentName: resolved.agentName,
        toolName: resolved.toolName,
        connectionName: resolved.connectionName,
        safety: resolved.safety,
        matchedReason: resolved.matchedReason,
        argumentsPreview: resolved.argumentsPreview,
        createdAt: resolved.createdAt,
        expiresAt: resolved.expiresAt,
        status: resolved.status,
        decision: resolved.decision,
        resolvedAt: resolved.resolvedAt,
      };
    }

    if (now >= payload.exp) {
      return {
        approvalId: payload.aid,
        agentName: '',
        toolName: '',
        connectionName: '',
        safety: 'undeclared',
        matchedReason: '',
        argumentsPreview: {},
        createdAt: '',
        expiresAt: new Date(payload.exp).toISOString(),
        status: 'expired',
      };
    }

    throw new AppError('APPROVAL_NOT_FOUND', '该审批请求不存在、已过期或已处理', 404);
  }

  /**
   * Public signed atomic single-use decision handler for mobile remote approval.
   * Strictly verifies HMAC, rejects replays & expired tokens, and wakes the suspended MCP tool call.
   */
  decideRemoteApproval(rawInput: unknown): RemoteApprovalDecisionResult {
    const parsed = remoteApprovalDecisionInputSchema.parse(rawInput);
    const payload = this.verifyRemoteApprovalToken(parsed.token);
    const now = Date.now();

    if (this.consumedNonces.has(payload.nonce)) {
      throw new AppError('APPROVAL_TOKEN_REPLAYED', '该远程审批链接已被使用，请勿重复提交', 409);
    }

    if (now >= payload.exp) {
      const pendingRec = this.pending.get(payload.aid);
      if (
        pendingRec &&
        !pendingRec.settled &&
        pendingRec.ownerId === payload.oid &&
        safeStringEqual(pendingRec.remoteNonce, payload.nonce)
      ) {
        pendingRec.resolve({ decision: 'timeout' });
      }
      throw new AppError('APPROVAL_EXPIRED', '该审批链接已超时过期，工具调用已被自动拦截', 410);
    }

    const rec = this.pending.get(payload.aid);
    if (!rec || rec.settled) {
      const resolved = this.resolvedApprovals.get(payload.aid);
      if (resolved) {
        if (resolved.ownerId !== payload.oid || !safeStringEqual(resolved.nonce, payload.nonce)) {
          throw new AppError('INVALID_APPROVAL_TOKEN', '远程审批令牌与审批记录不匹配', 401);
        }
        this.markNonceConsumed(payload.nonce);
        if (resolved.status === 'expired') {
          throw new AppError('APPROVAL_EXPIRED', '该审批请求已超时过期，工具调用已被自动拦截', 410);
        }
        throw new AppError('APPROVAL_ALREADY_RESOLVED', '该审批请求已处理完成，无需重复操作', 409);
      }
      throw new AppError('APPROVAL_NOT_FOUND', '该审批请求不存在、已过期或已处理', 404);
    }

    if (rec.ownerId !== payload.oid || !safeStringEqual(rec.remoteNonce, payload.nonce)) {
      throw new AppError('INVALID_APPROVAL_TOKEN', '远程审批令牌与审批记录不匹配', 401);
    }

    // Atomically mark nonce consumed BEFORE settling the suspended promise.
    this.markNonceConsumed(payload.nonce);
    const toolName = rec.approval.toolName;
    const resolvedAt = new Date(now).toISOString();
    rec.resolve({ decision: parsed.decision, note: parsed.note, viaRemote: true });
    return {
      id: payload.aid,
      decision: parsed.decision,
      status: 'resolved',
      toolName,
      resolvedAt,
    };
  }

  listEvents(ownerId: string): GuardrailAuditEvent[] {
    return [...(this.events.get(ownerId) ?? [])];
  }

  async metricsSummary(ownerId: string) {
    const policy = await this.loadStored(ownerId);
    const cutoff = Date.now() - WINDOW_24H_MS;
    const recent = (this.events.get(ownerId) ?? []).filter((e) => Date.parse(e.at) >= cutoff);

    let blockedCalls24h = 0;
    let approvedCalls24h = 0;
    let dlpRedactions24h = 0;
    for (const ev of recent) {
      if (
        ev.kind === 'approval_denied' ||
        ev.kind === 'approval_timeout' ||
        ev.kind === 'dlp_blocked' ||
        ev.kind === 'quota_exceeded' ||
        ev.kind === 'circuit_blocked'
      ) {
        blockedCalls24h += 1;
      } else if (ev.kind === 'approval_approved') {
        approvedCalls24h += 1;
      }
      if (ev.kind === 'dlp_masked' || ev.kind === 'dlp_blocked') {
        dlpRedactions24h += ev.redactedCount ?? 1;
      }
    }

    return {
      approvalEnabled: policy.approval.enabled,
      dlpEnabled: policy.dlp.enabled,
      dlpMode: policy.dlp.mode,
      quotasEnabled: policy.quotas.enabled,
      activeQuotaRules: policy.quotas.rules.filter((r) => r.enabled).length,
      circuitBreakerEnabled: policy.circuitBreaker.enabled,
      openCircuits: this.quotaCircuit.openCircuitCountForOwner(ownerId),
      activeChannels: policy.channels.filter((c) => c.enabled).length,
      pendingApprovals: this.listPendingApprovals(ownerId).length,
      approvedCalls24h,
      blockedCalls24h,
      dlpRedactions24h,
    };
  }

  /** Records upstream call success/failure to update per-tool automatic circuit breakers. */
  async recordOutcome(input: {
    ownerId: string;
    callId: string;
    toolId: string;
    toolName: string;
    exposedName?: string;
    connectionName?: string;
    profileName?: string;
    ok: boolean;
    isToolError: boolean;
    errorMessage?: string;
  }) {
    const policy = await this.loadStored(input.ownerId);
    const outcome = this.quotaCircuit.recordOutcome({
      ownerId: input.ownerId,
      toolId: input.toolId,
      toolName: input.toolName,
      exposedName: input.exposedName,
      connectionName: input.connectionName,
      policy: policy.circuitBreaker,
      ok: input.ok,
      isToolError: input.isToolError,
      errorMessage: input.errorMessage,
    });
    if (outcome.openedNow) {
      const displayTool = input.exposedName ?? input.toolName;
      this.pushEvent(input.ownerId, {
        kind: 'circuit_opened',
        callId: input.callId,
        toolName: displayTool,
        connectionName: input.connectionName,
        profileName: input.profileName,
        summary: `工具 ${displayTool} 连续失败 ${outcome.consecutiveFailures} 次，已自动熔断 ${outcome.cooldownSeconds} 秒`,
        note: input.errorMessage?.slice(0, 240),
      });
      if (outcome.shouldNotify) {
        this.dispatchNotifications(input.ownerId, 'circuit_opened', {
          title: `工具自动熔断触发：${displayTool}`,
          severity: 'danger',
          summary: `工具 ${displayTool} 连续失败 ${outcome.consecutiveFailures} 次，已进入熔断冷却（${outcome.cooldownSeconds} 秒）以防止持续冲击上游服务。`,
          fields: [
            { label: '工具名称', value: displayTool },
            ...(input.connectionName ? [{ label: '所属连接', value: input.connectionName }] : []),
            ...(input.profileName ? [{ label: '触发 Agent', value: input.profileName }] : []),
            { label: '连续失败次数', value: String(outcome.consecutiveFailures) },
            { label: '熔断冷却时间', value: `${outcome.cooldownSeconds} 秒` },
            ...(input.errorMessage
              ? [{ label: '最近错误', value: input.errorMessage.slice(0, 200) }]
              : []),
          ],
        });
      }
    }
  }

  releaseProbe(ownerId: string, toolId: string) {
    this.quotaCircuit.releaseProbe(ownerId, toolId);
  }

  async runtimeSnapshot(ownerId: string): Promise<GuardrailsRuntimeSnapshot> {
    const policy = await this.loadStored(ownerId);
    const activeRuleIds = new Set(policy.quotas.rules.map((r) => r.id));
    return this.quotaCircuit.runtimeSnapshot(ownerId, activeRuleIds);
  }

  resetCircuit(ownerId: string, toolId: string) {
    const reset = this.quotaCircuit.resetCircuit(ownerId, toolId);
    return { reset, toolId };
  }

  async testDlp(ownerId: string, rawInput: unknown) {
    const parsed = dlpTestInputSchema.parse(rawInput);
    const dlp = parsed.dlp ?? (await this.loadStored(ownerId)).dlp;
    for (const custom of dlp.customPatterns) {
      const check = validateCustomDlpPattern(custom.pattern);
      if (!check.ok) {
        throw new AppError('INVALID_DLP_PATTERN', `规则「${custom.name}」无效：${check.error}`, 400);
      }
    }
    const scanned = scanTextForDlp(parsed.sample, dlp);
    return {
      redactedText: scanned.value,
      redactedCount: scanned.redactedCount,
      hits: scanned.hits,
    };
  }

  async testNotification(ownerId: string, rawInput: unknown) {
    const parsed = notificationTestInputSchema.parse(rawInput);
    let target: { name: string; provider: StoredNotificationChannel['provider']; webhookUrl: string; secret?: string };

    if (parsed.draft) {
      target = parsed.draft;
    } else if (parsed.channelId) {
      const policy = await this.loadStored(ownerId);
      const found = policy.channels.find((c) => c.id === parsed.channelId);
      if (!found) throw new AppError('CHANNEL_NOT_FOUND', '未找到该通知通道，请先保存配置', 404);
      target = found;
    } else {
      throw new AppError('VALIDATION', '请指定 channelId 或提供测试通道配置', 400);
    }

    return deliverWebhookNotification(
      target,
      {
        event: 'test',
        title: `MCP Platform 安全防火墙测试消息（${target.name}）`,
        severity: 'info',
        summary: '通知通道连通性验证成功！高危工具待审批与敏感信息 DLP 告警将实时推送至此。',
        fields: [
          { label: '通道名称', value: target.name },
          { label: '平台类型', value: target.provider },
          { label: '触发时间', value: new Date().toLocaleString('zh-CN', { hour12: false }) },
        ],
        actionUrl: this.actionUrl(),
        sentAt: new Date().toISOString(),
      },
      this.deps.fetch,
    );
  }

  /** Aggregated cross-owner counters for Prometheus `/metrics`. */
  metricsSnapshot() {
    const cutoff = Date.now() - WINDOW_24H_MS;
    const eventsByKind: Record<string, number> = {
      approval_approved: 0,
      approval_denied: 0,
      approval_timeout: 0,
      dlp_redacted: 0,
      dlp_blocked: 0,
      rug_pull_alert: 0,
      quota_exceeded: 0,
      circuit_opened: 0,
      circuit_blocked: 0,
    };
    let dlpRedactions24h = 0;
    for (const list of this.events.values()) {
      for (const ev of list) {
        if (Date.parse(ev.at) < cutoff) continue;
        eventsByKind[ev.kind] = (eventsByKind[ev.kind] ?? 0) + 1;
        if (ev.redactedCount) dlpRedactions24h += ev.redactedCount;
      }
    }
    return {
      pendingApprovals: this.pending.size,
      openCircuits: this.quotaCircuit.openCircuitCount(),
      eventsByKind,
      dlpRedactions24h,
    };
  }

  /** Cancels any live waiting approvals on graceful server shutdown so waiters never hang. */
  shutdown() {
    for (const rec of this.pending.values()) {
      rec.resolve({ decision: 'aborted' });
    }
  }
}
