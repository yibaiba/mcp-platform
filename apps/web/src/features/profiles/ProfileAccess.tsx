import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, CheckCircle2, Laptop, Send } from 'lucide-react';
import type { ClientAuthMode, ClientPreset } from '@platform/contracts';
import { api, json, type Device, type Profile } from '../../lib/api.js';
import {
  Action,
  Code,
  ErrorState,
  Feedback,
  Field,
  ListSkeleton,
} from '../../components/shared/Controls.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { ConfirmDialog } from '../../components/shared/ConfirmDialog.js';
import { ClientExportBody, ClientPicker, useClientPreset, type Export } from './ClientExport.js';
import { OriginNotice } from '../../components/shared/OriginNotice.js';
import { toast } from '../../components/shared/Toast.js';
import { useMe } from '../../lib/me.js';

type DirectPushClient = 'cursor' | 'claude' | 'codex' | 'pi';
const DIRECT_PUSH_CLIENTS: { value: DirectPushClient; label: string; file: string }[] = [
  { value: 'cursor', label: 'Cursor', file: '~/.cursor/mcp.json' },
  { value: 'claude', label: 'Claude Code', file: '~/.claude.json' },
  { value: 'codex', label: 'Codex', file: '~/.codex/config.toml' },
  { value: 'pi', label: 'Pi', file: '~/.pi/agent/mcp.json' },
];

function presetToPushClient(preset: ClientPreset): DirectPushClient | null {
  if (preset === 'cursor') return 'cursor';
  if (preset === 'claude-code') return 'claude';
  if (preset === 'codex') return 'codex';
  return null;
}

export type IssuedAccess = { profileId: string; exports?: Export[]; revoked?: string[] };
export type AccessKey = { id: string; profileId: string; revoked: boolean };

export function ProfileAccess({
  profile,
  permissionsSaved,
  connectionId,
  onIssued,
}: {
  profile: Profile;
  permissionsSaved?: boolean;
  connectionId?: string;
  onIssued: (result: IssuedAccess) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (permissionsSaved) heading.current?.focus();
  }, [permissionsSaved, profile.id]);
  const queryClient = useQueryClient();
  const keys = useQuery({
    queryKey: ['keys'],
    queryFn: () => api<AccessKey[]>('/profiles/keys/all'),
  });
  const devices = useQuery({
    queryKey: ['devices'],
    queryFn: () => api<Device[]>('/devices'),
  });
  const onlineDevices = useMemo(
    () => (devices.data ?? []).filter((d) => !d.revoked && d.online),
    [devices.data],
  );
  const active = keys.data?.filter((key) => key.profileId === profile.id && !key.revoked);
  // Client configs must point at PUBLIC_URL, not whatever origin this page was opened from.
  const platformOrigin = useMe().data?.platformOrigin;
  const [preset, setPreset] = useClientPreset();
  const [auth, setAuth] = useState<ClientAuthMode>('oauth');
  const [pushDeviceId, setPushDeviceId] = useState('');
  const [pushClient, setPushClient] = useState<DirectPushClient>(
    () => presetToPushClient(preset) ?? 'cursor',
  );
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [pushResult, setPushResult] = useState<{
    client: string;
    serverName: string;
    path: string | null;
    replaced: boolean;
  } | null>(null);
  const [confirmingKey, setConfirmingKey] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [issueError, setIssueError] = useState<Error | null>(null);

  useEffect(() => {
    const matched = presetToPushClient(preset);
    if (matched) setPushClient(matched);
  }, [preset]);

  useEffect(() => {
    if (!onlineDevices.length) {
      setPushDeviceId('');
      return;
    }
    if (!pushDeviceId || !onlineDevices.some((d) => d.id === pushDeviceId)) {
      setPushDeviceId(onlineDevices[0]!.id);
    }
  }, [onlineDevices, pushDeviceId]);

  const pushConfigMutation = useMutation({
    mutationFn: (overwrite: boolean) =>
      api<{
        pushed: boolean;
        client: string;
        serverName: string;
        path: string | null;
        replaced: boolean;
        issuedKeyId: string | null;
      }>(`/profiles/${profile.id}/push-client-config`, {
        method: 'POST',
        body: json({
          deviceId: pushDeviceId,
          client: pushClient,
          auth,
          issueKey: auth === 'key',
          overwrite,
        }),
      }),
    onSuccess: (res) => {
      setConfirmOverwrite(false);
      setPushResult({
        client: res.client,
        serverName: res.serverName,
        path: res.path,
        replaced: res.replaced,
      });
      if (res.issuedKeyId) void queryClient.invalidateQueries({ queryKey: ['keys'] });
      toast.success(
        `已写入本机 ${res.client} 配置（${res.serverName}），请在客户端刷新 MCP 列表生效`,
      );
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('已存在名为') || msg.includes('CONFLICT')) {
        setConfirmOverwrite(true);
        return;
      }
      toast.error(msg || '写入本机配置失败');
    },
  });
  const issue = async (replace: boolean) => {
    if (issuing) return;
    setIssuing(true);
    setIssueError(null);
    try {
      const issued = await api<{ exports?: Export[]; revoked?: string[] }>(
        `/profiles/${profile.id}/keys`,
        { method: 'POST', body: json({ replace }) },
      );
      setConfirmingKey(false);
      await queryClient.invalidateQueries({ queryKey: ['keys'] });
      toast.success('接入密钥已生成');
      onIssued({ ...issued, profileId: profile.id });
    } catch (error) {
      setIssueError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      setIssuing(false);
    }
  };
  return (
    <div className="grid gap-5">
      {permissionsSaved ? (
        <p role="status" className="rounded-lg border p-3 text-sm">
          「{profile.name}
          」的权限已保存。已接入的客户端刷新工具列表即可；还没接入的，在下面选择客户端。
        </p>
      ) : null}
      <section className="grid gap-3" aria-label="连接客户端">
        <h3 ref={heading} tabIndex={-1} className="outline-none">
          接入客户端
        </h3>
        <ClientPicker value={preset} onChange={setPreset} />
        <div className="segmented" role="group" aria-label="认证方式">
          <Button
            size="sm"
            variant={auth === 'oauth' ? 'secondary' : 'ghost'}
            aria-pressed={auth === 'oauth'}
            onClick={() => setAuth('oauth')}
          >
            浏览器授权（推荐）
          </Button>
          <Button
            size="sm"
            variant={auth === 'key' ? 'secondary' : 'ghost'}
            aria-pressed={auth === 'key'}
            onClick={() => setAuth('key')}
          >
            接入密钥
          </Button>
        </div>
        {auth === 'oauth' ? (
          <>
            <p className="text-sm text-muted-foreground">
              配置里只有地址，不含密钥。客户端第一次连接时会打开浏览器，登录平台后点「允许」即可；随时可在{' '}
              <Link to="/authorizations" className="underline">
                服务授权
              </Link>{' '}
              里撤销。
            </p>
            <OriginNotice platformOrigin={platformOrigin} />
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Streamable HTTP 地址（推荐）">
                <Code value={`${platformOrigin ?? ''}/mcp/${profile.id}`} />
              </Field>
              <Field
                label="Legacy SSE 地址（Dify / FastGPT / n8n）"
                hint="兼容旧版 MCP 2024-11-05 HTTP+SSE 协议"
              >
                <Code value={`${platformOrigin ?? ''}/mcp/${profile.id}/sse`} />
              </Field>
            </div>
            <ClientExportBody profileId={profile.id} auth="oauth" preset={preset} />
          </>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              给不支持浏览器授权的客户端或脚本使用。密钥只在生成时显示一次。
            </p>
            {confirmingKey ? (
              <div role="alertdialog" aria-label="已有有效密钥" className="attention">
                <div className="grow">
                  <strong>这个 Agent 已有 {active?.length} 把有效密钥。</strong>
                  <p>
                    撤销旧密钥后，仍在用旧密钥的客户端会立即失效。不确定旧密钥是否还在用时，可以先保留。
                  </p>
                </div>
                <div className="flex shrink-0 flex-col gap-2">
                  <Button disabled={issuing} onClick={() => void issue(true)}>
                    {issuing ? '正在生成…' : '撤销旧密钥并生成'}
                  </Button>
                  <Button variant="outline" disabled={issuing} onClick={() => void issue(false)}>
                    保留旧密钥，再生成一把
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={issuing}
                    onClick={() => setConfirmingKey(false)}
                  >
                    取消
                  </Button>
                </div>
              </div>
            ) : (
              <div>
                <Button
                  disabled={issuing}
                  onClick={() => (active?.length ? setConfirmingKey(true) : void issue(false))}
                >
                  {issuing ? '正在生成…' : '生成接入密钥'}
                </Button>
              </div>
            )}
            <Feedback error={issueError} />
            <Disclosure title="已有密钥？查看客户端配置（不含密钥）">
              <p className="my-3 text-sm text-muted-foreground">
                模板使用凭证占位符，请填入你保存的接入密钥。
              </p>
              <ClientExportBody profileId={profile.id} auth="key" preset={preset} />
            </Disclosure>
          </>
        )}

        {/* 1-click direct push to local IDE config via paired Go Connector */}
        <div className="rounded-lg border bg-background/60 p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Laptop size={15} className="text-primary shrink-0" aria-hidden="true" />
              <strong className="text-xs font-semibold">一键写入本机 IDE 配置文件</strong>
              <Badge variant="secondary" className="text-[10px]">
                自动备份原文件
              </Badge>
            </div>
            {onlineDevices.length > 0 ? (
              <span className="text-[11px] text-muted-foreground">
                {onlineDevices.length} 台设备在线
              </span>
            ) : null}
          </div>
          {onlineDevices.length > 0 ? (
            <>
              <p className="m-0 text-xs text-muted-foreground">
                通过本机已配对的桌面/CLI 连接器直接把「{profile.name}」写入目标 IDE 配置（
                {auth === 'oauth' ? '浏览器 OAuth 无密钥模式' : '自动签发专用接入密钥并直接写入'}
                ），保留已有注释与其他服务。
              </p>
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-[170px] flex-1">
                  <Field label="目标设备">
                    <SelectControl value={pushDeviceId} onValueChange={setPushDeviceId}>
                      {onlineDevices.map((d) => (
                        <SelectItem key={d.id} value={d.id}>
                          {d.name}（在线）
                        </SelectItem>
                      ))}
                    </SelectControl>
                  </Field>
                </div>
                <div className="min-w-[190px] flex-1">
                  <Field label="目标客户端">
                    <SelectControl
                      value={pushClient}
                      onValueChange={(v) => setPushClient(v as DirectPushClient)}
                    >
                      {DIRECT_PUSH_CLIENTS.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label} · {item.file}
                        </SelectItem>
                      ))}
                    </SelectControl>
                  </Field>
                </div>
                <Button
                  type="button"
                  size="sm"
                  disabled={!pushDeviceId || pushConfigMutation.isPending}
                  onClick={() => pushConfigMutation.mutate(false)}
                >
                  <Send size={13} aria-hidden="true" />
                  {pushConfigMutation.isPending ? '正在写入…' : '一键写入本机配置'}
                </Button>
              </div>
              {pushResult ? (
                <div className="flex flex-wrap items-center gap-1.5 rounded border border-emerald-500/30 bg-emerald-500/5 px-2.5 py-2 text-xs">
                  <CheckCircle2 size={14} className="text-emerald-500 shrink-0" aria-hidden="true" />
                  <span>
                    已{pushResult.replaced ? '更新' : '写入'} <code>{pushResult.serverName}</code> 到{' '}
                    <code>{pushResult.path ?? pushResult.client}</code>，请在客户端刷新或重启以加载工具。
                  </span>
                </div>
              ) : null}
            </>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                配对并启动本机 Go 桌面端 / CLI 连接器后，可直接一键写入 Cursor、Claude Code、Codex、Pi 的配置文件，免手动复制粘贴。
              </span>
              <Link
                to="/devices"
                hash="download-client"
                className="inline-flex items-center gap-1 text-primary hover:underline shrink-0"
              >
                下载桌面端 / 配对设备
                <ArrowRight size={12} aria-hidden="true" />
              </Link>
            </div>
          )}
        </div>

        <ConfirmDialog
          open={confirmOverwrite}
          onOpenChange={setConfirmOverwrite}
          title="覆盖本机同名 MCP 配置？"
          description="目标客户端配置文件中已存在同名的 MCP 服务条目。确认后将先自动备份原文件，再用当前 Agent 配置覆盖更新。"
          confirmLabel="备份并覆盖写入"
          onConfirm={() => pushConfigMutation.mutate(true)}
        />
      </section>
      <Button
        variant="outline"
        render={<Link to="/tools" search={{ profileId: profile.id, connectionId }} />}
      >
        以此 Agent 测试工具
      </Button>
      <p className="text-sm text-muted-foreground">
        复制配置不代表客户端已经接通。请在客户端刷新工具列表；平台测试需选择工具并主动点击执行。
      </p>
      <Disclosure title={`管理已有接入密钥${active ? `（${active.length}）` : ''}`}>
        <ErrorState title="接入密钥加载失败" error={keys.error} onRetry={() => keys.refetch()} />
        {keys.isPending ? <ListSkeleton rows={2} /> : null}
        {active?.map((key) => (
          <div className="row" key={key.id}>
            <code className="grow">{key.id.slice(0, 8)}…</code>
            <Action
              danger
              confirmation={{
                title: `撤销密钥 ${key.id.slice(0, 8)}…？`,
                description: '使用它的客户端会立即失效。',
                confirmLabel: '撤销',
              }}
              action={async () => {
                await api(`/profiles/keys/${key.id}`, { method: 'DELETE' });
                toast.success('接入密钥已撤销');
              }}
            >
              撤销密钥
            </Action>
          </div>
        ))}
        {active?.length === 0 ? (
          <p className="text-sm text-muted-foreground">还没有有效的接入密钥。</p>
        ) : null}
      </Disclosure>
    </div>
  );
}
