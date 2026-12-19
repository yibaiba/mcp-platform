import { createHmac } from 'node:crypto';
import type { NotificationEventType, NotificationProvider } from '@platform/contracts';
import { assertSafeOutboundUrl } from '../../shared/ssrf.js';

export type WebhookNotificationPayload = {
  event: NotificationEventType | 'test';
  title: string;
  severity: 'warning' | 'danger' | 'info';
  summary: string;
  fields: { label: string; value: string }[];
  actionUrl?: string;
  remoteApprovalUrl?: string;
  sentAt: string;
};

export type WebhookChannelProvider = NotificationProvider | 'wecom' | 'telegram';

export type WebhookDeliveryResult = {
  ok: boolean;
  status: number | null;
  durationMs: number;
  error?: string;
};

export function maskWebhookUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname;
    if (path.length <= 12) return `${u.origin}${path}`;
    const tail = path.slice(-4);
    const head = path.slice(0, Math.min(20, path.length - 4));
    return `${u.origin}${head}••••${tail}`;
  } catch {
    return '••••';
  }
}

export function assertValidWebhookUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Webhook URL 格式无效');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Webhook URL 仅支持 http:// 或 https:// 协议');
  }
  return url;
}

function buildFeishuBody(payload: WebhookNotificationPayload, secret?: string): Record<string, unknown> {
  const headerTemplate =
    payload.severity === 'danger' ? 'red' : payload.severity === 'warning' ? 'orange' : 'blue';
  const lines = [
    payload.summary,
    '',
    ...payload.fields.map((f) => `**${f.label}**：${f.value}`),
    ...(payload.remoteApprovalUrl ? ['', `[手机一键审批](${payload.remoteApprovalUrl})`] : []),
    ...(payload.actionUrl ? ['', `[前往控制台处理](${payload.actionUrl})`] : []),
  ];
  const actions: Record<string, unknown>[] = [];
  if (payload.remoteApprovalUrl) {
    actions.push({
      tag: 'button',
      type: payload.severity === 'danger' ? 'danger' : 'primary',
      text: { tag: 'plain_text', content: '手机一键审批' },
      url: payload.remoteApprovalUrl,
    });
  }
  if (payload.actionUrl) {
    actions.push({
      tag: 'button',
      type: payload.remoteApprovalUrl
        ? 'default'
        : payload.severity === 'danger'
          ? 'danger'
          : 'primary',
      text: {
        tag: 'plain_text',
        content: payload.remoteApprovalUrl ? '打开控制台' : '打开安全防火墙处理',
      },
      url: payload.actionUrl,
    });
  }
  const body: Record<string, unknown> = {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: headerTemplate,
        title: { tag: 'plain_text', content: payload.title },
      },
      elements: [
        {
          tag: 'div',
          text: {
            tag: 'lark_md',
            content: lines.join('\n'),
          },
        },
        ...(actions.length > 0
          ? [
              {
                tag: 'action',
                actions,
              },
            ]
          : []),
      ],
    },
  };
  if (secret) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const sign = createHmac('sha256', `${timestamp}\n${secret}`).digest('base64');
    body.timestamp = timestamp;
    body.sign = sign;
  }
  return body;
}

function buildDingTalkRequest(
  baseUrl: string,
  payload: WebhookNotificationPayload,
  secret?: string,
): { url: string; body: Record<string, unknown> } {
  const url = assertValidWebhookUrl(baseUrl);
  if (secret) {
    const timestamp = String(Date.now());
    const sign = createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64');
    url.searchParams.set('timestamp', timestamp);
    url.searchParams.set('sign', sign);
  }
  const mdLines = [
    `### ${payload.title}`,
    '',
    payload.summary,
    '',
    ...payload.fields.map((f) => `- **${f.label}**：${f.value}`),
    ...(payload.remoteApprovalUrl ? ['', `[手机一键审批](${payload.remoteApprovalUrl})`] : []),
    ...(payload.actionUrl ? ['', `[立即前往控制台处理](${payload.actionUrl})`] : []),
  ];
  return {
    url: url.toString(),
    body: {
      msgtype: 'markdown',
      markdown: {
        title: payload.title,
        text: mdLines.join('\n'),
      },
    },
  };
}

function buildWeComBody(payload: WebhookNotificationPayload): Record<string, unknown> {
  const mdLines = [
    `### ${payload.title}`,
    payload.summary,
    ...payload.fields.map((f) => `> **${f.label}**：${f.value}`),
    ...(payload.remoteApprovalUrl ? [`\n[手机一键审批](${payload.remoteApprovalUrl})`] : []),
    ...(payload.actionUrl ? [`[前往控制台处理](${payload.actionUrl})`] : []),
  ];
  return {
    msgtype: 'markdown',
    markdown: {
      content: mdLines.join('\n'),
    },
  };
}

function buildTelegramBody(payload: WebhookNotificationPayload): Record<string, unknown> {
  const textLines = [
    payload.title,
    '',
    payload.summary,
    '',
    ...payload.fields.map((f) => `${f.label}：${f.value}`),
    ...(payload.remoteApprovalUrl ? ['', `手机一键审批：${payload.remoteApprovalUrl}`] : []),
    ...(payload.actionUrl ? [`控制台：${payload.actionUrl}`] : []),
  ];
  const buttons: { text: string; url: string }[] = [];
  if (payload.remoteApprovalUrl) {
    buttons.push({ text: '手机一键审批', url: payload.remoteApprovalUrl });
  }
  if (payload.actionUrl) {
    buttons.push({ text: '打开控制台', url: payload.actionUrl });
  }
  return {
    text: textLines.join('\n'),
    disable_web_page_preview: true,
    ...(buttons.length > 0 ? { reply_markup: { inline_keyboard: [buttons] } } : {}),
  };
}

function buildSlackBody(payload: WebhookNotificationPayload): Record<string, unknown> {
  const actionElements: Record<string, unknown>[] = [];
  if (payload.remoteApprovalUrl) {
    actionElements.push({
      type: 'button',
      style: payload.severity === 'danger' ? 'danger' : 'primary',
      text: { type: 'plain_text', text: '手机一键审批' },
      url: payload.remoteApprovalUrl,
    });
  }
  if (payload.actionUrl) {
    actionElements.push({
      type: 'button',
      text: { type: 'plain_text', text: '打开安全防火墙处理' },
      url: payload.actionUrl,
    });
  }
  return {
    text: `${payload.title} — ${payload.summary}${payload.remoteApprovalUrl ? ` (${payload.remoteApprovalUrl})` : ''}`,
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: payload.title.slice(0, 150) },
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: payload.summary },
      },
      ...(payload.fields.length
        ? [
            {
              type: 'section',
              fields: payload.fields.slice(0, 10).map((f) => ({
                type: 'mrkdwn',
                text: `*${f.label}*\n${f.value}`,
              })),
            },
          ]
        : []),
      ...(actionElements.length > 0
        ? [
            {
              type: 'actions',
              elements: actionElements,
            },
          ]
        : []),
      ...(payload.remoteApprovalUrl || payload.actionUrl
        ? [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: [
                  payload.remoteApprovalUrl
                    ? `<${payload.remoteApprovalUrl}|手机一键审批 →>`
                    : '',
                  payload.actionUrl ? `<${payload.actionUrl}|打开安全防火墙处理 →>` : '',
                ]
                  .filter(Boolean)
                  .join('  ·  '),
              },
            },
          ]
        : []),
    ],
  };
}

function resolveEffectiveProvider(
  provider: WebhookChannelProvider,
  parsedUrl: URL,
): WebhookChannelProvider {
  if (provider !== 'webhook') return provider;
  const host = parsedUrl.hostname.toLowerCase();
  if (host === 'qyapi.weixin.qq.com') return 'wecom';
  if (host === 'api.telegram.org') return 'telegram';
  return 'webhook';
}

export async function deliverWebhookNotification(
  channel: {
    provider: WebhookChannelProvider;
    webhookUrl: string;
    secret?: string;
  },
  payload: WebhookNotificationPayload,
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
): Promise<WebhookDeliveryResult> {
  const started = performance.now();
  let targetUrl = channel.webhookUrl;
  let bodyObj: Record<string, unknown>;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'User-Agent': 'mcp-platform-guardrails/1.0',
  };

  try {
    const parsedUrl = assertValidWebhookUrl(channel.webhookUrl);
    const effectiveProvider = resolveEffectiveProvider(channel.provider, parsedUrl);
    if (effectiveProvider === 'feishu') {
      bodyObj = buildFeishuBody(payload, channel.secret);
    } else if (effectiveProvider === 'dingtalk') {
      const built = buildDingTalkRequest(channel.webhookUrl, payload, channel.secret);
      targetUrl = built.url;
      bodyObj = built.body;
    } else if (effectiveProvider === 'wecom') {
      bodyObj = buildWeComBody(payload);
    } else if (effectiveProvider === 'telegram') {
      bodyObj = buildTelegramBody(payload);
    } else if (effectiveProvider === 'slack') {
      bodyObj = buildSlackBody(payload);
    } else {
      bodyObj = {
        source: 'mcp-platform',
        ...payload,
      };
    }

    const serialized = JSON.stringify(bodyObj);
    if (
      channel.secret &&
      (effectiveProvider === 'slack' ||
        effectiveProvider === 'webhook' ||
        effectiveProvider === 'wecom' ||
        effectiveProvider === 'telegram')
    ) {
      const sig = createHmac('sha256', channel.secret).update(serialized).digest('hex');
      headers['X-MCP-Signature-256'] = `sha256=${sig}`;
    }

    const allowPrivate = process.env.ALLOW_PRIVATE_WEBHOOKS === 'true';
    await assertSafeOutboundUrl(targetUrl, {
      allowPrivate,
    });

    const response = await fetchFn(targetUrl, {
      method: 'POST',
      headers,
      body: serialized,
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
    const durationMs = Math.round(performance.now() - started);

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        durationMs,
        error: `远端返回 HTTP ${response.status}`,
      };
    }

    // Feishu / DingTalk / WeCom / Telegram can return HTTP 200 with non-zero code/errcode or ok:false.
    if (
      effectiveProvider === 'feishu' ||
      effectiveProvider === 'dingtalk' ||
      effectiveProvider === 'wecom' ||
      effectiveProvider === 'telegram'
    ) {
      const text = await response.text().catch(() => '');
      if (text) {
        try {
          const parsed = JSON.parse(text) as {
            ok?: boolean;
            code?: number;
            errcode?: number;
            msg?: string;
            errmsg?: string;
            description?: string;
          };
          if (parsed.ok === false) {
            return {
              ok: false,
              status: response.status,
              durationMs,
              error: `平台接口拒绝: ${parsed.description ?? parsed.msg ?? '未知错误'}`,
            };
          }
          const errCode = parsed.code ?? parsed.errcode;
          if (typeof errCode === 'number' && errCode !== 0) {
            return {
              ok: false,
              status: response.status,
              durationMs,
              error: `平台接口拒绝 (${errCode}): ${parsed.msg ?? parsed.errmsg ?? '未知错误'}`,
            };
          }
        } catch {
          // Non-JSON 200 body; treat as accepted
        }
      }
    }

    return { ok: true, status: response.status, durationMs };
  } catch (error) {
    return {
      ok: false,
      status: null,
      durationMs: Math.round(performance.now() - started),
      error: error instanceof Error ? error.message : '发送失败',
    };
  }
}
