import { PageHeader } from '../../components/shared/PageHeader.js';
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Copy, Download } from 'lucide-react';
import { api, json } from '../../lib/api.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { Button } from '../../components/ui/button.js';
import { Card } from '../../components/ui/card.js';
import { Textarea } from '../../components/ui/textarea.js';
import { Input } from '../../components/ui/input.js';
import {
  Action,
  Code,
  Empty,
  Feedback,
  Field,
  Form,
  ListSkeleton,
  value,
} from '../../components/shared/Controls.js';
import { toast } from '../../components/shared/Toast.js';
type Manifest = {
  name: string;
  revision: number;
  status: 'pending' | 'ready' | 'error';
  declaration: unknown;
  mappings: unknown;
  mode: string;
  entries: { kind: string; name: string; status: 'pending' | 'ready' | 'error'; reason?: string }[];
};
const labels = { pending: '待配置', ready: '已就绪', error: '配置错误' };
const initial = JSON.stringify(
  {
    declaration: { version: 1, name: 'my-platform', connections: {}, profiles: {} },
    mappings: {},
    mode: 'upsert',
  },
  null,
  2,
);
export default function ConfigurationPage() {
  const [text, setText] = useState(initial);
  const [preview, setPreview] = useState<unknown>();
  const [exported, setExported] = useState<unknown>();
  const [exportVersion, setExportVersion] = useState(0);
  const [copyError, setCopyError] = useState<Error | null>(null);
  const exportedRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!exportVersion) return;
    exportedRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [exportVersion]);
  function downloadExported() {
    if (exported === undefined) return;
    const blob = new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'mcp-platform-config.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast.success('已下载配置文件 mcp-platform-config.json');
  }
  async function copyExported() {
    if (exported === undefined) return;
    setCopyError(null);
    try {
      await copyToClipboard(JSON.stringify(exported, null, 2));
      toast.success('已复制导出的 JSON 配置');
    } catch (error) {
      setCopyError(error instanceof Error ? error : new Error(String(error)));
    }
  }
  const manifests = useQuery({
    queryKey: ['manifests'],
    queryFn: () => api<Manifest[]>('/config/manifests'),
    refetchInterval: (query) =>
      query.state.data?.some((manifest) => manifest.status === 'pending') ? 3000 : false,
  });
  const secrets = useQuery({
    queryKey: ['config-secrets'],
    queryFn: () => api<{ name: string; revision: number }[]>('/config/secrets'),
  });
  return (
    <>
      <PageHeader title="Agent" />
      <Feedback error={manifests.error ?? secrets.error} />
      <div className="overview-grid">
        <Card className="panel padded">
          <h2>预览和应用</h2>
          <Field
            label="JSON 配置声明"
            hint="连接、Agent 使用逻辑名称；秘密使用 secretRef。prune 只清理该声明管理且已移除的对象。"
          >
            <Textarea
              rows={20}
              className="[field-sizing:fixed] max-h-[32rem]"
              spellCheck={false}
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                setPreview(undefined);
              }}
            />
          </Field>
          <div className="row-actions">
            <Action
              invalidate={false}
              action={async () =>
                setPreview(
                  await api('/config/manifests/preview', {
                    method: 'POST',
                    body: json(JSON.parse(text)),
                  }),
                )
              }
            >
              预览变更
            </Action>
            <Action
              danger={(() => {
                try {
                  return (JSON.parse(text) as { mode?: unknown })?.mode === 'prune';
                } catch {
                  return false;
                }
              })()}
              confirmation={(() => {
                try {
                  return (JSON.parse(text) as { mode?: unknown })?.mode === 'prune'
                    ? {
                        title: '确认以 prune 模式应用批量配置？',
                        description:
                          'prune 模式会删除该声明管理范围内已被移除的连接或 Agent，建议先点击「预览变更」确认影响范围。',
                        confirmLabel: '确认应用并清理',
                      }
                    : undefined;
                } catch {
                  return undefined;
                }
              })()}
              action={async () => {
                const result = await api<Manifest>('/config/manifests/apply', {
                  method: 'POST',
                  body: json(JSON.parse(text)),
                });
                setText(
                  JSON.stringify(
                    {
                      declaration: result.declaration,
                      mappings: result.mappings,
                      mode: result.mode,
                      revision: result.revision,
                    },
                    null,
                    2,
                  ),
                );
                setPreview(undefined);
                toast.success(`声明「${result.name}」已应用（版本 ${result.revision}）`);
              }}
            >
              保存并应用
            </Action>
            <Action
              invalidate={false}
              action={async () => {
                setExported(await api('/config/export'));
                setExportVersion((n) => n + 1);
                toast.success('已导出当前配置');
              }}
            >
              导出当前配置
            </Action>
          </div>
          {preview ? <Code value={preview} /> : null}
          {exported ? (
            <div ref={exportedRef} className="mt-4 space-y-2 border-t border-border pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="m-0 text-sm text-muted-foreground">
                  导出不包含密钥、SSH 私钥和授权会话；在目标环境补齐 secretRef 及外部映射。
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={() => void copyExported()}>
                    <Copy size={14} aria-hidden="true" />
                    复制 JSON
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={downloadExported}>
                    <Download size={14} aria-hidden="true" />
                    下载 JSON
                  </Button>
                </div>
              </div>
              <Feedback error={copyError} />
              <Code value={exported} />
            </div>
          ) : null}
        </Card>
        <Card className="panel padded">
          <h2>我的配置秘密</h2>
          <p>秘密按当前账号加密保存，不读取宿主机环境变量或文件，也不会随模板导出。</p>
          <Form
            submit={async (data) => {
              const name = value(data, 'name');
              await api('/config/secrets', {
                method: 'PUT',
                body: json({ name, value: value(data, 'value') }),
              });
              toast.success(`秘密「${name}」已加密保存`);
            }}
          >
            <Field label="secretRef 名称">
              <Input name="name" required autoComplete="off" />
            </Field>
            <Field label="秘密值">
              <Input name="value" type="password" required autoComplete="new-password" />
            </Field>
          </Form>
          <div className="mt-4 space-y-1.5">
            {secrets.isPending ? <ListSkeleton rows={2} /> : null}
            {secrets.data?.length ? (
              secrets.data.map((secret) => (
                <p key={secret.name} className="text-sm">
                  <code>{secret.name}</code> · 版本 {secret.revision}
                </p>
              ))
            ) : secrets.isSuccess ? (
              <p className="text-sm text-muted-foreground">还没有配置秘密。</p>
            ) : null}
          </div>
        </Card>
      </div>
      <Card className="panel padded">
        <h2>声明状态</h2>
        {!manifests.data?.length ? (
          <Empty>尚未应用批量配置。</Empty>
        ) : (
          manifests.data.map((manifest) => (
            <section key={manifest.name} className="connection-row">
              <h3>
                {manifest.name} · {labels[manifest.status]}
              </h3>
              <small>版本 {manifest.revision}</small>
              <Action
                invalidate={false}
                action={async () => {
                  setText(
                    JSON.stringify(
                      {
                        declaration: manifest.declaration,
                        mappings: manifest.mappings,
                        mode: manifest.mode,
                        revision: manifest.revision,
                      },
                      null,
                      2,
                    ),
                  );
                  setPreview(undefined);
                  toast.success(`已载入声明「${manifest.name}」`);
                }}
              >
                载入声明
              </Action>
              {manifest.entries.map((entry) => (
                <div key={`${entry.kind}:${entry.name}`}>
                  <strong>
                    {entry.kind} · {entry.name}
                  </strong>{' '}
                  — {labels[entry.status]}
                  {entry.reason ? <p role="status">{entry.reason}</p> : null}
                </div>
              ))}
            </section>
          ))
        )}
      </Card>
    </>
  );
}
