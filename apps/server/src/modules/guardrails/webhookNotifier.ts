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
  sentAt: string;
};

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
    ...(payload.actionUrl ? ['', `[前往控制台处理](${payload.actionUrl})`] : []),
  ];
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
        ...(payload.actionUrl
          ? [
              {
                tag: 'action',
                actions: [
                  {
                    tag: 'button',
                    type: payload.severity === 'danger' ? 'danger' : 'primary',
                    text: { tag: 'plain_text', content: '打开安全防火墙处理' },
                    url: payload.actionUrl,
                  },
                ],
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

function buildSlackBody(payload: WebhookNotificationPayload): Record<string, unknown> {
  return {
    text: `${payload.title} — ${payload.summary}`,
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
      ...(payload.actionUrl
        ? [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `<${payload.actionUrl}|打开安全防火墙处理 →>`,
              },
            },
          ]
        : []),
    ],
  };
}

export async function deliverWebhookNotification(
  channel: {
    provider: NotificationProvider;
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
    assertValidWebhookUrl(channel.webhookUrl);
    if (channel.provider === 'feishu') {
      bodyObj = buildFeishuBody(payload, channel.secret);
    } else if (channel.provider === 'dingtalk') {
      const built = buildDingTalkRequest(channel.webhookUrl, payload, channel.secret);
      targetUrl = built.url;
      bodyObj = built.body;
    } else if (channel.provider === 'slack') {
      bodyObj = buildSlackBody(payload);
    } else {
      bodyObj = {
        source: 'mcp-platform',
        ...payload,
      };
    }

    const serialized = JSON.stringify(bodyObj);
    if (channel.secret && (channel.provider === 'slack' || channel.provider === 'webhook')) {
      const sig = createHmac('sha256', channel.secret).update(serialized).digest('hex');
      headers['X-MCP-Signature-256'] = `sha256=${sig}`;
    }

    const allowPrivate = process.env.ALLOW_PRIVATE_WEBHOOKS === 'true';
    await assertSafeOutboundUrl(targetUrl, {
      allowPrivate,
      skipDns: fetchFn !== globalThis.fetch,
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

    // Feishu / DingTalk return HTTP 200 with non-zero JSON code/errcode on signature or token errors.
    if (channel.provider === 'feishu' || channel.provider === 'dingtalk') {
      const text = await response.text().catch(() => '');
      if (text) {
        try {
          const parsed = JSON.parse(text) as { code?: number; errcode?: number; msg?: string; errmsg?: string };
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
