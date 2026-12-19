import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  FileDiff,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Wand2,
} from 'lucide-react';
import { api } from '../../lib/api.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { Card } from '../../components/ui/card.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';

export type TakeoverClientId = 'cursor' | 'claude-desktop' | 'codex' | 'vscode';
export type TakeoverMode = 'append' | 'replace';

export type TakeoverBackupRecord = {
  id: string;
  client: TakeoverClientId;
  targetPath: string;
  backupPath: string;
  existed: boolean;
  originalMode: number;
  originalSha256: string;
  appliedSha256: string;
  mode: TakeoverMode;
  serverName: string;
  gatewayUrl: string;
  createdAt: string;
  restoredAt?: string;
};

export type TakeoverClientStatus = {
  client: TakeoverClientId;
  label: string;
  path: string;
  format: 'json' | 'jsonc' | 'toml';
  pointer: string[];
  exists: boolean;
  serverCount: number;
  serverNames: string[];
  takenOver: boolean;
  activeBackup?: TakeoverBackupRecord;
  issue?: string;
};

export type TakeoverStatusResult = {
  clients: TakeoverClientStatus[];
  backups: TakeoverBackupRecord[];
};

export type TakeoverPreviewResult = {
  client: TakeoverClientId;
  label: string;
  path: string;
  format: string;
  mode: TakeoverMode;
  serverName: string;
  exists: boolean;
  before: string;
  after: string;
  beforeSha256: string;
  afterSha256: string;
  existingServers: string[];
  removedServers: string[];
  addedServer: string;
};

export type TakeoverApplyResult = {
  client: TakeoverClientId;
  path: string;
  mode: TakeoverMode;
  serverName: string;
  backupId: string;
  backupPath: string;
  originalSha256: string;
  appliedSha256: string;
  reloadRequired: boolean;
};

export type TakeoverRestoreResult = {
  restored: boolean;
  client: TakeoverClientId;
  path: string;
  backupId: string;
  verifiedSha256: string;
  existed: boolean;
  reloadRequired: boolean;
};

export type TakeoverAction =
  | 'takeover.status'
  | 'takeover.preview'
  | 'takeover.apply'
  | 'takeover.restore';

export type ClientTakeoverPanelProps = {
  deviceId?: string;
  localCsrf?: string;
  executeTakeover?: <T>(action: TakeoverAction, content?: Record<string, unknown>) => Promise<T>;
  defaultExpanded?: boolean;
};

const KNOWN_CLIENTS: readonly {
  id: TakeoverClientId;
  label: string;
  fileHint: string;
  format: 'json' | 'jsonc' | 'toml';
}[] = [
  { id: 'cursor', label: 'Cursor', fileHint: '~/.cursor/mcp.json', format: 'jsonc' },
  {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    fileHint: 'claude_desktop_config.json',
    format: 'json',
  },
  { id: 'codex', label: 'Codex', fileHint: '~/.codex/config.toml', format: 'toml' },
  { id: 'vscode', label: 'VS Code', fileHint: 'Code/User/mcp.json', format: 'jsonc' },
];

async function callLocalTakeover<T>(
  csrf: string,
  action: TakeoverAction,
  content?: Record<string, unknown>,
): Promise<T> {
  const response = await fetch('/local-api/v1/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify(content ? { action, content } : { action }),
  });
  const raw = await response.text();
  let data: Record<string, unknown> = {};
  if (raw) {
    try {
      data = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new Error(`请求失败 (${response.status})`);
    }
  }
  if (!response.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `请求失败 (${response.status})`);
  }
  return data as T;
}

function buildClientSnippet(input: {
  client: TakeoverClientId;
  gatewayUrl: string;
  token: string;
  serverName: string;
}): string {
  const name = input.serverName.trim() || 'mcp-platform';
  const url = input.gatewayUrl.trim() || 'https://<your-platform>/mcp/<agent-id>';
  const token = input.token.trim();
  const authHeader = token ? `Bearer ${token}` : undefined;

  if (input.client === 'codex') {
    const key = /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
    const lines = [`[mcp_servers.${key}]`, `url = ${JSON.stringify(url)}`];
    if (authHeader) {
      lines.push(`http_headers = { Authorization = ${JSON.stringify(authHeader)} }`);
    }
    return `${lines.join('\n')}\n`;
  }
  if (input.client === 'claude-desktop') {
    const entry = authHeader
      ? {
          command: 'npx',
          args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${AUTH_HEADER}'],
          env: { AUTH_HEADER: authHeader },
        }
      : {
          command: 'npx',
          args: ['-y', 'mcp-remote', url],
        };
    return `${JSON.stringify({ mcpServers: { [name]: entry } }, null, 2)}\n`;
  }
  if (input.client === 'vscode') {
    const entry = {
      type: 'http',
      url,
      ...(authHeader ? { headers: { Authorization: authHeader } } : {}),
    };
    return `${JSON.stringify({ servers: { [name]: entry } }, null, 2)}\n`;
  }
  const entry = {
    url,
    ...(authHeader ? { headers: { Authorization: authHeader } } : {}),
  };
  return `${JSON.stringify({ mcpServers: { [name]: entry } }, null, 2)}\n`;
}

export function ClientTakeoverPanel({
  deviceId,
  localCsrf,
  executeTakeover,
  defaultExpanded = false,
}: ClientTakeoverPanelProps) {
  const canExecuteLocal = Boolean(localCsrf || executeTakeover);
  const [expanded, setExpanded] = useState(defaultExpanded || canExecuteLocal);
  const [client, setClient] = useState<TakeoverClientId>('cursor');
  const [mode, setMode] = useState<TakeoverMode>('append');
  const [serverName, setServerName] = useState('mcp-platform');
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [gatewayUrl, setGatewayUrl] = useState('');
  const [token, setToken] = useState('');
  const [showToken, setShowToken] = useState(false);

  const [status, setStatus] = useState<TakeoverStatusResult | null>(null);
  const [preview, setPreview] = useState<TakeoverPreviewResult | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [copied, setCopied] = useState(false);

  const runLocal = useCallback(
    async <T,>(action: TakeoverAction, content?: Record<string, unknown>): Promise<T> => {
      if (executeTakeover) return executeTakeover<T>(action, content);
      if (!localCsrf) throw new Error('本地连接器 CSRF 会话不可用');
      return callLocalTakeover<T>(localCsrf, action, content);
    },
    [executeTakeover, localCsrf],
  );

  // When mounted inside the platform web console, load Agents + origin to auto-fill gatewayUrl.
  const platformMe = useQuery({
    queryKey: ['me'],
    queryFn: () => api<{ platformOrigin: string }>('/me'),
    enabled: !canExecuteLocal && expanded,
  });
  const profilesQuery = useQuery({
    queryKey: ['profiles'],
    queryFn: () => api<{ id: string; name: string }[]>('/profiles'),
    enabled: !canExecuteLocal && expanded,
  });

  useEffect(() => {
    if (canExecuteLocal || gatewayUrl || !platformMe.data?.platformOrigin) return;
    const first = profilesQuery.data?.[0];
    if (first) {
      setSelectedProfileId(first.id);
      setGatewayUrl(`${platformMe.data.platformOrigin.replace(/\/+$/, '')}/mcp/${first.id}`);
    }
  }, [canExecuteLocal, gatewayUrl, platformMe.data?.platformOrigin, profilesQuery.data]);

  const refreshStatus = useCallback(async () => {
    if (!canExecuteLocal) return;
    setBusy('refresh');
    setError('');
    try {
      const next = await runLocal<TakeoverStatusResult>('takeover.status');
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取客户端接管状态失败');
    } finally {
      setBusy(null);
    }
  }, [canExecuteLocal, runLocal]);

  useEffect(() => {
    if (canExecuteLocal && expanded) {
      void refreshStatus();
    }
  }, [canExecuteLocal, expanded, refreshStatus]);

  const selectedClientStatus = useMemo(
    () => status?.clients.find((item) => item.client === client),
    [status, client],
  );

  const remoteSnippet = useMemo(
    () => buildClientSnippet({ client, gatewayUrl, token, serverName }),
    [client, gatewayUrl, token, serverName],
  );

  async function handlePreview() {
    setBusy('preview');
    setError('');
    setNotice('');
    try {
      const result = await runLocal<TakeoverPreviewResult>('takeover.preview', {
        client,
        mode,
        gatewayUrl: gatewayUrl.trim(),
        token: token.trim() || undefined,
        serverName: serverName.trim() || 'mcp-platform',
      });
      setPreview(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成接管预览失败');
    } finally {
      setBusy(null);
    }
  }

  async function handleApply() {
    setBusy('apply');
    setError('');
    setNotice('');
    try {
      const result = await runLocal<TakeoverApplyResult>('takeover.apply', {
        client,
        mode,
        gatewayUrl: gatewayUrl.trim(),
        token: token.trim() || undefined,
        serverName: serverName.trim() || 'mcp-platform',
      });
      setPreview(null);
      setNotice(
        `已完成接管并原子备份原配置（备份 ID：${result.backupId}，原始 SHA-256：${result.originalSha256.slice(0, 12)}…）。请重启客户端使配置生效。`,
      );
      await refreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : '执行接管失败');
    } finally {
      setBusy(null);
    }
  }

  async function handleRestore(targetClient: TakeoverClientId, backupId?: string) {
    setBusy('restore');
    setError('');
    setNotice('');
    try {
      const result = await runLocal<TakeoverRestoreResult>('takeover.restore', {
        client: targetClient,
        ...(backupId ? { backupId } : {}),
      });
      setPreview(null);
      setNotice(
        `已 100% 无损还原配置并校验 SHA-256（${result.verifiedSha256.slice(0, 12)}…）。请重启客户端生效。`,
      );
      await refreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : '无损还原失败');
    } finally {
      setBusy(null);
    }
  }

  async function handleCopySnippet() {
    setError('');
    try {
      await copyToClipboard(remoteSnippet);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : '复制失败');
    }
  }

  return (
    <Card className="mb-5 p-4 sm:p-5" aria-label="本机客户端一键接管与无损还原">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Wand2 size={16} aria-hidden="true" className="text-primary shrink-0" />
            <strong className="text-sm font-semibold">一键接管本机客户端 & 无损还原</strong>
            <Badge variant="outline">Cursor · Claude Desktop · Codex · VS Code</Badge>
            {canExecuteLocal ? (
              <Badge variant="secondary">
                <ShieldCheck size={12} aria-hidden="true" className="mr-1" />
                本机 CSRF 保护
              </Badge>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            写入前自动以 0600 权限原子备份原始配置文件并登记 SHA-256，支持「追加网关」或「全量接管」，随时一键无损还原。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canExecuteLocal && expanded ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy !== null}
              onClick={() => void refreshStatus()}
            >
              <RefreshCw
                size={14}
                aria-hidden="true"
                className={busy === 'refresh' ? 'animate-spin' : undefined}
              />
              刷新检测
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? (
              <>
                收起 <ChevronUp size={14} aria-hidden="true" />
              </>
            ) : (
              <>
                展开配置 <ChevronDown size={14} aria-hidden="true" />
              </>
            )}
          </Button>
        </div>
      </div>

      {expanded ? (
        <div className="mt-4 space-y-4 border-t border-border pt-4">
          {!canExecuteLocal ? (
            <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
              <p className="font-medium text-foreground">
                安全边界说明{deviceId ? `（设备 ${deviceId.slice(0, 8)}…）` : ''}
              </p>
              <p className="mt-1">
                本机客户端接管会直接改写目标电脑的配置文件并写入接入密钥。为避免凭证明文经过远程通道，实际「一键接管 /
                无损还原」仅在目标电脑的本机连接器管理页（CSRF 保护的回环地址）执行；你可在此先选好 Agent 并预览/复制对应客户端片段。
              </p>
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-destructive/50 bg-destructive/10 p-3 text-xs text-destructive"
            >
              <AlertTriangle size={14} aria-hidden="true" className="mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}

          {notice ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-lg border border-primary/40 bg-primary/10 p-3 text-xs text-foreground"
            >
              <Check size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-primary" />
              <span>{notice}</span>
            </div>
          ) : null}

          {/* Client selector cards */}
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4" role="radiogroup" aria-label="选择目标客户端">
            {KNOWN_CLIENTS.map((item) => {
              const info = status?.clients.find((c) => c.client === item.id);
              const selected = client === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => {
                    setClient(item.id);
                    setPreview(null);
                  }}
                  className={`rounded-lg border p-3 text-left transition-colors ${
                    selected
                      ? 'border-primary bg-primary/5'
                      : 'border-border bg-card hover:border-primary/50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <strong className="text-sm">{item.label}</strong>
                    {info ? (
                      info.takenOver ? (
                        <Badge variant="default">已接管</Badge>
                      ) : info.exists ? (
                        <Badge variant="secondary">{info.serverCount} 个条目</Badge>
                      ) : (
                        <Badge variant="outline">未发现文件</Badge>
                      )
                    ) : (
                      <Badge variant="outline">{item.format.toUpperCase()}</Badge>
                    )}
                  </div>
                  <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
                    {info?.path ?? item.fileHint}
                  </p>
                  {info?.activeBackup ? (
                    <p className="mt-1 text-[11px] text-primary">
                      可无损还原（{info.activeBackup.originalSha256.slice(0, 8)}）
                    </p>
                  ) : null}
                  {info?.issue ? (
                    <p className="mt-1 text-[11px] text-destructive">{info.issue}</p>
                  ) : null}
                </button>
              );
            })}
          </div>

          {/* Configuration inputs */}
          <div className="grid gap-3 sm:grid-cols-2">
            {!canExecuteLocal && profilesQuery.data?.length ? (
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="takeover-profile-select">选择平台 Agent（自动填充网关地址）</Label>
                <select
                  id="takeover-profile-select"
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                  value={selectedProfileId}
                  onChange={(event) => {
                    const id = event.target.value;
                    setSelectedProfileId(id);
                    if (id && platformMe.data?.platformOrigin) {
                      setGatewayUrl(
                        `${platformMe.data.platformOrigin.replace(/\/+$/, '')}/mcp/${id}`,
                      );
                    }
                  }}
                >
                  <option value="">手动输入网关地址…</option>
                  {profilesQuery.data.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name} ({profile.id.slice(0, 8)}…)
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <Label htmlFor="takeover-gateway-url">MCP Platform Agent 网关地址</Label>
              <Input
                id="takeover-gateway-url"
                type="url"
                placeholder="https://mcp.example.com/mcp/<agent-id>"
                value={gatewayUrl}
                onChange={(event) => {
                  setGatewayUrl(event.target.value);
                  setPreview(null);
                }}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="takeover-server-name">写入客户端的条目名称</Label>
              <Input
                id="takeover-server-name"
                value={serverName}
                placeholder="mcp-platform"
                onChange={(event) => {
                  setServerName(event.target.value);
                  setPreview(null);
                }}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="takeover-token">Agent Bearer 密钥（可选，留空走 OAuth）</Label>
              <div className="flex gap-1.5">
                <Input
                  id="takeover-token"
                  type={showToken ? 'text' : 'password'}
                  autoComplete="off"
                  placeholder="粘贴一次性密钥（绝不落日志或备份清单）"
                  value={token}
                  onChange={(event) => {
                    setToken(event.target.value);
                    setPreview(null);
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label={showToken ? '隐藏密钥' : '显示密钥'}
                  onClick={() => setShowToken((value) => !value)}
                >
                  {showToken ? <EyeOff size={15} /> : <Eye size={15} />}
                </Button>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label>接管模式</Label>
              <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="接管模式">
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === 'append'}
                  onClick={() => {
                    setMode('append');
                    setPreview(null);
                  }}
                  className={`rounded-md border px-3 py-2 text-left text-xs ${
                    mode === 'append'
                      ? 'border-primary bg-primary/5 text-foreground'
                      : 'border-border text-muted-foreground'
                  }`}
                >
                  <strong className="block text-foreground">追加网关（推荐）</strong>
                  保留原有条目，仅新增/更新网关
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === 'replace'}
                  onClick={() => {
                    setMode('replace');
                    setPreview(null);
                  }}
                  className={`rounded-md border px-3 py-2 text-left text-xs ${
                    mode === 'replace'
                      ? 'border-primary bg-primary/5 text-foreground'
                      : 'border-border text-muted-foreground'
                  }`}
                >
                  <strong className="block text-foreground">全量接管</strong>
                  替换为单一网关入口（备份可还原）
                </button>
              </div>
            </div>
          </div>

          {/* Action bar */}
          {canExecuteLocal ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={busy !== null || !gatewayUrl.trim()}
                onClick={() => void handlePreview()}
              >
                {busy === 'preview' ? (
                  <LoaderCircle size={14} className="animate-spin" />
                ) : (
                  <FileDiff size={14} />
                )}
                预览 Diff
              </Button>
              <Button
                type="button"
                disabled={busy !== null || !gatewayUrl.trim()}
                onClick={() => void handleApply()}
              >
                {busy === 'apply' ? (
                  <LoaderCircle size={14} className="animate-spin" />
                ) : (
                  <Wand2 size={14} />
                )}
                一键接管 {selectedClientStatus?.label ?? client}
              </Button>
              {selectedClientStatus?.activeBackup ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() =>
                    void handleRestore(client, selectedClientStatus.activeBackup?.id)
                  }
                >
                  {busy === 'restore' ? (
                    <LoaderCircle size={14} className="animate-spin" />
                  ) : (
                    <RotateCcw size={14} />
                  )}
                  一键无损还原
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  生成的统一网关配置预览（{mode === 'append' ? '追加模式' : '全量接管模式'}）
                </span>
                <Button type="button" variant="outline" size="sm" onClick={() => void handleCopySnippet()}>
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                  {copied ? '已复制' : '复制配置片段'}
                </Button>
              </div>
              <pre className="max-h-56 overflow-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-xs">
                {remoteSnippet}
              </pre>
            </div>
          )}

          {/* Local diff preview */}
          {preview ? (
            <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <strong>
                  接管 Diff 预览 · {preview.label}（{preview.path}）
                </strong>
                <span className="font-mono text-muted-foreground">
                  SHA-256: {preview.beforeSha256.slice(0, 10)} → {preview.afterSha256.slice(0, 10)}
                </span>
              </div>
              {preview.removedServers.length > 0 ? (
                <p className="text-xs text-warning">
                  全量接管将暂时移出以下原有条目（均已包含在 0600 备份中，可随时无损还原）：
                  {preview.removedServers.join('、')}
                </p>
              ) : null}
              <div className="grid gap-3 md:grid-cols-2">
                <div>
                  <span className="mb-1 block text-xs text-muted-foreground">接管前（脱敏）</span>
                  <pre className="max-h-56 overflow-auto rounded-md border border-border bg-background p-2.5 font-mono text-xs">
                    {preview.before || '（原文件不存在，将新建）'}
                  </pre>
                </div>
                <div>
                  <span className="mb-1 block text-xs text-muted-foreground">接管后（脱敏）</span>
                  <pre className="max-h-56 overflow-auto rounded-md border border-border bg-background p-2.5 font-mono text-xs">
                    {preview.after}
                  </pre>
                </div>
              </div>
            </div>
          ) : null}

          {/* Local backup history */}
          {canExecuteLocal && status && status.backups.length > 0 ? (
            <div className="space-y-2 border-t border-border pt-3">
              <strong className="text-xs font-medium text-muted-foreground">
                接管备份记录（0600 权限 + SHA-256 校验）
              </strong>
              <div className="space-y-1.5">
                {status.backups.slice(0, 6).map((backup) => (
                  <div
                    key={backup.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong>{backup.client}</strong>
                        <Badge variant="outline">
                          {backup.mode === 'replace' ? '全量接管' : '追加网关'}
                        </Badge>
                        {backup.restoredAt ? (
                          <Badge variant="secondary">已还原</Badge>
                        ) : (
                          <Badge variant="default">当前生效</Badge>
                        )}
                      </div>
                      <p className="truncate font-mono text-[11px] text-muted-foreground">
                        {backup.id} · SHA-256 {backup.originalSha256.slice(0, 12)}… ·{' '}
                        {new Date(backup.createdAt).toLocaleString()}
                      </p>
                    </div>
                    {!backup.restoredAt ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy !== null}
                        onClick={() => void handleRestore(backup.client, backup.id)}
                      >
                        <RotateCcw size={13} />
                        无损还原
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
