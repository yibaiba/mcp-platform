import { z } from 'zod';

export const guardrailSafetyLevel = z.enum(['destructive', 'undeclared', 'additive']);
export type GuardrailSafetyLevel = z.infer<typeof guardrailSafetyLevel>;

export const dlpDetectorId = z.enum([
  'aws_keys',
  'api_tokens',
  'private_keys',
  'jwt_tokens',
  'db_credentials',
  'china_pii',
  'payment_cards',
  'emails',
]);
export type DlpDetectorId = z.infer<typeof dlpDetectorId>;

export const DLP_DETECTOR_META: Record<
  DlpDetectorId,
  { label: string; description: string; defaultEnabled: boolean }
> = {
  aws_keys: {
    label: 'AWS / 云厂商密钥',
    description: '检测 AKIA / ASIA 等 AWS Access Key ID',
    defaultEnabled: true,
  },
  api_tokens: {
    label: 'API Token / 平台密钥',
    description: '检测 OpenAI (sk-)、GitHub (ghp_/github_pat_)、GitLab、Slack、Stripe、Google API Key',
    defaultEnabled: true,
  },
  private_keys: {
    label: 'SSH / TLS 私钥块',
    description: '检测 PEM 格式 RSA / EC / OPENSSH 私钥内容',
    defaultEnabled: true,
  },
  jwt_tokens: {
    label: 'JWT Bearer 令牌',
    description: '检测三段式 Base64URL JWT 凭证',
    defaultEnabled: true,
  },
  db_credentials: {
    label: '数据库连接串密码',
    description: '检测含明文密码的 PostgreSQL / MySQL / MongoDB / Redis / AMQP URI',
    defaultEnabled: true,
  },
  china_pii: {
    label: '身份证号与手机号',
    description: '检测中国大陆 18 位身份证号与 11 位手机号',
    defaultEnabled: true,
  },
  payment_cards: {
    label: '银行卡 / 信用卡号',
    description: '通过 Luhn 算法校验的 13–19 位银行卡号',
    defaultEnabled: true,
  },
  emails: {
    label: '电子邮箱地址',
    description: '检测常见邮箱格式（按需开启，避免误伤常规接口）',
    defaultEnabled: false,
  },
};

export const dlpCustomPatternSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(80),
    pattern: z.string().trim().min(1).max(300),
    replacement: z.string().trim().max(80).optional(),
    enabled: z.boolean().default(true),
  })
  .strict();
export type DlpCustomPattern = z.infer<typeof dlpCustomPatternSchema>;

export const notificationProviderSchema = z.enum(['feishu', 'dingtalk', 'slack', 'webhook']);
export type NotificationProvider = z.infer<typeof notificationProviderSchema>;

export const notificationEventTypeSchema = z.enum([
  'approval_required',
  'dlp_triggered',
  'rug_pull_detected',
]);
export type NotificationEventType = z.infer<typeof notificationEventTypeSchema>;

export const notificationChannelInputSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(80),
    provider: notificationProviderSchema,
    enabled: z.boolean().default(true),
    /** Empty/omitted when editing an existing channel means keep stored encrypted URL. */
    webhookUrl: z.string().trim().max(2048).optional(),
    /** Empty/omitted when editing keeps stored secret; pass clearSecret=true to remove. */
    secret: z.string().trim().max(512).optional(),
    clearSecret: z.boolean().optional(),
    events: z
      .array(notificationEventTypeSchema)
      .min(1)
      .default(['approval_required', 'dlp_triggered', 'rug_pull_detected']),
  })
  .strict();
export type NotificationChannelInput = z.infer<typeof notificationChannelInputSchema>;

export const storedNotificationChannelSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(80),
    provider: notificationProviderSchema,
    enabled: z.boolean().default(true),
    webhookUrl: z.string().url().max(2048),
    secret: z.string().max(512).optional(),
    events: z
      .array(notificationEventTypeSchema)
      .min(1)
      .default(['approval_required', 'dlp_triggered', 'rug_pull_detected']),
  })
  .strict();
export type StoredNotificationChannel = z.infer<typeof storedNotificationChannelSchema>;

export const approvalPolicySchema = z
  .object({
    enabled: z.boolean().default(false),
    levels: z.array(guardrailSafetyLevel).default(['destructive']),
    toolPatterns: z.array(z.string().trim().min(1).max(120)).max(100).default([]),
    timeoutSeconds: z.number().int().min(15).max(600).default(120),
  })
  .strict();
export type ApprovalPolicy = z.infer<typeof approvalPolicySchema>;

export const dlpPolicySchema = z
  .object({
    enabled: z.boolean().default(false),
    mode: z.enum(['mask', 'block']).default('mask'),
    detectors: z
      .array(dlpDetectorId)
      .default([
        'aws_keys',
        'api_tokens',
        'private_keys',
        'jwt_tokens',
        'db_credentials',
        'china_pii',
        'payment_cards',
      ]),
    customPatterns: z.array(dlpCustomPatternSchema).max(30).default([]),
  })
  .strict();
export type DlpPolicy = z.infer<typeof dlpPolicySchema>;

export const guardrailsPolicyInputSchema = z
  .object({
    approval: approvalPolicySchema.default({
      enabled: false,
      levels: ['destructive'],
      toolPatterns: [],
      timeoutSeconds: 120,
    }),
    dlp: dlpPolicySchema.default({
      enabled: false,
      mode: 'mask',
      detectors: [
        'aws_keys',
        'api_tokens',
        'private_keys',
        'jwt_tokens',
        'db_credentials',
        'china_pii',
        'payment_cards',
      ],
      customPatterns: [],
    }),
    channels: z.array(notificationChannelInputSchema).max(20).default([]),
  })
  .strict();
export type GuardrailsPolicyInput = z.infer<typeof guardrailsPolicyInputSchema>;

export const storedGuardrailsPolicySchema = z
  .object({
    approval: approvalPolicySchema,
    dlp: dlpPolicySchema,
    channels: z.array(storedNotificationChannelSchema).max(20).default([]),
  })
  .strict();
export type StoredGuardrailsPolicy = z.infer<typeof storedGuardrailsPolicySchema>;

export const DEFAULT_GUARDRAILS_POLICY: StoredGuardrailsPolicy = {
  approval: {
    enabled: false,
    levels: ['destructive'],
    toolPatterns: [],
    timeoutSeconds: 120,
  },
  dlp: {
    enabled: false,
    mode: 'mask',
    detectors: [
      'aws_keys',
      'api_tokens',
      'private_keys',
      'jwt_tokens',
      'db_credentials',
      'china_pii',
      'payment_cards',
    ],
    customPatterns: [],
  },
  channels: [],
};

export type PublicNotificationChannel = {
  id: string;
  name: string;
  provider: NotificationProvider;
  enabled: boolean;
  webhookPreview: string;
  webhookConfigured: boolean;
  secretConfigured: boolean;
  events: NotificationEventType[];
};

export type PublicGuardrailsPolicy = {
  approval: ApprovalPolicy;
  dlp: DlpPolicy;
  channels: PublicNotificationChannel[];
};

export type PendingGuardrailApproval = {
  id: string;
  callId: string;
  toolId: string;
  toolName: string;
  connectionId: string;
  connectionName: string;
  profileId?: string;
  profileName?: string;
  safety: 'readOnly' | 'additive' | 'destructive' | 'undeclared';
  matchedReason: string;
  entry: string;
  argumentsPreview: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
};

export type GuardrailAuditEvent = {
  id: string;
  at: string;
  kind:
    | 'approval_approved'
    | 'approval_denied'
    | 'approval_timeout'
    | 'approval_aborted'
    | 'dlp_masked'
    | 'dlp_blocked'
    | 'notification_failed';
  callId?: string;
  toolName?: string;
  connectionName?: string;
  profileName?: string;
  safety?: string;
  summary: string;
  rules?: string[];
  redactedCount?: number;
  note?: string;
};

export const guardrailDecisionInputSchema = z
  .object({
    decision: z.enum(['approve', 'deny']),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type GuardrailDecisionInput = z.infer<typeof guardrailDecisionInputSchema>;

export const dlpTestInputSchema = z
  .object({
    sample: z.string().max(20_000),
    dlp: dlpPolicySchema.optional(),
  })
  .strict();

export const notificationTestInputSchema = z
  .object({
    channelId: z.string().trim().min(1).max(64).optional(),
    draft: z
      .object({
        name: z.string().trim().min(1).max(80).default('测试通道'),
        provider: notificationProviderSchema,
        webhookUrl: z.string().url().max(2048),
        secret: z.string().trim().max(512).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
