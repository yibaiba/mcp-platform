import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  clientPresetInfo,
  connectionInput,
  connectorPresets,
  featuredClientPresets,
  type ClientPreset,
} from '@platform/contracts';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  Globe,
  KeyRound,
  LoaderCircle,
  ShieldCheck,
  Sparkles,
  Zap,
} from 'lucide-react';
import {
  api,
  json,
  profileUpdate,
  type Connection,
  type Profile,
  type Tool,
} from '../../lib/api.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { Input } from '../../components/ui/input.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { Feedback, ListSkeleton, Status } from '../../components/shared/Controls.js';
import { toast } from '../../components/shared/Toast.js';
import { ClientExportBody, useClientPreset, type Export } from '../profiles/ClientExport.js';

type WizardStep = 1 | 2 | 3;

type QuickPreset = {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly description: string;
  readonly badge: string;
};

const cloudflareDocsPreset = connectorPresets.find((item) => item.id === 'cloudflare-docs');

const QUICK_PRESETS: readonly QuickPreset[] = [
  {
    id: 'context7-docs',
    name: 'Context7 Docs',
    url: 'https://mcp.context7.com/mcp',
    description: '实时检索主流开发框架与开源库的最新官方文档与代码示例，免 Token 直接体验。',
    badge: '免认证 · 推荐',
  },
  {
    id: cloudflareDocsPreset?.id ?? 'cloudflare-docs',
    name: cloudflareDocsPreset?.name ?? 'Cloudflare Docs',
    url: cloudflareDocsPreset?.url ?? 'https://docs.mcp.cloudflare.com/mcp',
    description:
      cloudflareDocsPreset?.description ?? '搜索 Cloudflare 官方开发文档，无需账号授权。',
    badge: '免认证 · 官方',
  },
];

const CLIENT_CONFIG_HINTS: Partial<Record<ClientPreset, string>> = {
  cursor: '~/.cursor/mcp.json',
  vscode: 'VS Code MCP 设置',
  'claude-desktop': 'claude_desktop_config.json',
  'claude-code': 'claude mcp add',
  codex: '~/.codex/config.toml',
};

const STEP_LABELS: { step: WizardStep; title: string }[] = [
  { step: 1, title: '选择客户端' },
  { step: 2, title: '选择 MCP 服务' },
  { step: 3, title: '复制配置接入' },
];

type WizardResult = {
  profile: Profile;
  createdProfile: boolean;
  grantedToolCount: number;
  exports: Export[];
  warnings: { name: string; message: string }[];
};

const normalizeUrl = (value?: string) => value?.trim().replace(/\/+$/, '').toLowerCase() ?? '';

function defaultAgentName(client: ClientPreset): string {
  const short = clientPresetInfo[client].label.replace(/（.*）/, '').trim();
  return `${short} 助手`;
}

/**
 * 30-second 3-step quick start wizard:
 * 1. Choose client (Cursor / VS Code / Claude Desktop / Claude Code / Codex)
 * 2. Pick existing connections or 1-2 zero-auth featured presets + choose/create Agent
 * 3. Create/discover selected presets, bind tools to Agent, issue one-time Bearer key, and display copy-ready config
 */
export function QuickStartWizard({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [storedClient, setStoredClient] = useClientPreset();
  const initialClient: ClientPreset = (featuredClientPresets as readonly string[]).includes(
    storedClient,
  )
    ? storedClient
    : 'cursor';
  const [client, setClient] = useState<ClientPreset>(initialClient);
  const [step, setStep] = useState<WizardStep>(1);

  const [selectedConnectionIds, setSelectedConnectionIds] = useState<string[]>([]);
  const [selectedPresetIds, setSelectedPresetIds] = useState<string[]>([]);
  const [selectionSeeded, setSelectionSeeded] = useState(false);

  const [agentMode, setAgentMode] = useState<'reuse' | 'create'>('create');
  const [reuseProfileId, setReuseProfileId] = useState('');
  const [newAgentName, setNewAgentName] = useState(() => defaultAgentName(initialClient));
  const [agentNameEdited, setAgentNameEdited] = useState(false);

  const [running, setRunning] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [runError, setRunError] = useState<Error | null>(null);
  const [result, setResult] = useState<WizardResult | null>(null);

  const connectionsQuery = useQuery({
    queryKey: ['connections'],
    queryFn: () => api<Connection[]>('/connections'),
    enabled: open,
    select: (rows) => rows.filter((row) => row.source !== 'library'),
  });
  const toolsQuery = useQuery({
    queryKey: ['tools'],
    queryFn: () => api<Tool[]>('/tools'),
    enabled: open,
  });
  const profilesQuery = useQuery({
    queryKey: ['profiles'],
    queryFn: () => api<Profile[]>('/profiles'),
    enabled: open,
  });

  const existingConnections = useMemo(
    () => connectionsQuery.data ?? [],
    [connectionsQuery.data],
  );
  const existingProfiles = useMemo(() => profilesQuery.data ?? [], [profilesQuery.data]);
  const toolCountByConnection = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tool of toolsQuery.data ?? []) {
      if (tool.unavailable) continue;
      counts.set(tool.connectionId, (counts.get(tool.connectionId) ?? 0) + 1);
    }
    return counts;
  }, [toolsQuery.data]);

  const existingPresetMatch = useMemo(() => {
    const map = new Map<string, Connection>();
    for (const preset of QUICK_PRESETS) {
      const targetUrl = normalizeUrl(preset.url);
      const found = existingConnections.find(
        (conn) => conn.presetId === preset.id || normalizeUrl(conn.url) === targetUrl,
      );
      if (found) map.set(preset.id, found);
    }
    return map;
  }, [existingConnections]);

  // Reset wizard state and clear one-time Bearer key output when dialog closes.
  useEffect(() => {
    if (open) return;
    setStep(1);
    setSelectionSeeded(false);
    setSelectedConnectionIds([]);
    setSelectedPresetIds([]);
    setAgentNameEdited(false);
    setRunning(false);
    setProgressText('');
    setRunError(null);
    setResult(null);
  }, [open]);

  // Seed sensible defaults once data loads after opening.
  useEffect(() => {
    if (!open || selectionSeeded) return;
    if (!connectionsQuery.isSuccess || !profilesQuery.isSuccess) return;

    const connected = existingConnections.filter(
      (conn) => conn.status === 'connected' && !conn.deviceOffline,
    );
    if (connected.length > 0) {
      setSelectedConnectionIds(connected.slice(0, 3).map((conn) => conn.id));
      setSelectedPresetIds([]);
    } else if (existingConnections.length > 0) {
      setSelectedConnectionIds([existingConnections[0]!.id]);
      setSelectedPresetIds([]);
    } else {
      setSelectedConnectionIds([]);
      setSelectedPresetIds([QUICK_PRESETS[0]!.id]);
    }

    if (existingProfiles.length > 0) {
      setAgentMode('reuse');
      setReuseProfileId(existingProfiles[0]!.id);
    } else {
      setAgentMode('create');
      setReuseProfileId('');
    }
    setSelectionSeeded(true);
  }, [
    open,
    selectionSeeded,
    connectionsQuery.isSuccess,
    profilesQuery.isSuccess,
    existingConnections,
    existingProfiles,
  ]);

  const selectClient = (next: ClientPreset) => {
    setClient(next);
    setStoredClient(next);
    if (!agentNameEdited) {
      setNewAgentName(defaultAgentName(next));
    }
  };

  const toggleConnection = (id: string) => {
    setSelectedConnectionIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const togglePreset = (id: string) => {
    setSelectedPresetIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleGenerate = async () => {
    if (running) return;
    const trimmedName = newAgentName.trim();
    if (agentMode === 'create' && !trimmedName) {
      setRunError(new Error('请填写要创建的 Agent 名称'));
      return;
    }
    if (agentMode === 'reuse' && !reuseProfileId) {
      setRunError(new Error('请选择要复用的已有 Agent'));
      return;
    }

    setRunning(true);
    setRunError(null);
    const warnings: { name: string; message: string }[] = [];

    try {
      const targetConnectionIds = new Set<string>(selectedConnectionIds);

      // 1. Create & discover any selected zero-auth quick presets that don't already exist.
      const presetsToCreate = QUICK_PRESETS.filter(
        (preset) => selectedPresetIds.includes(preset.id) && !existingPresetMatch.has(preset.id),
      );
      for (const preset of presetsToCreate) {
        setProgressText(`正在接入 ${preset.name}…`);
        const payload = connectionInput.parse({
          name: preset.name,
          adapter: 'direct',
          transport: 'http',
          mode: 'existing',
          url: preset.url,
          headers: {},
          credentialHeaders: [],
        });
        const created = await api<{ id: string }>('/connections', {
          method: 'POST',
          body: json(payload),
        });
        targetConnectionIds.add(created.id);
        try {
          setProgressText(`正在发现 ${preset.name} 的工具…`);
          await api(`/connections/${created.id}/discover`, { method: 'POST' });
        } catch (err) {
          warnings.push({
            name: preset.name,
            message: err instanceof Error ? err.message : '连接发现失败，请稍后在连接页重试',
          });
        }
      }

      // 2. Discover any selected existing connections that are not currently connected.
      for (const connId of selectedConnectionIds) {
        const conn = existingConnections.find((item) => item.id === connId);
        if (!conn || conn.status === 'connected' || conn.deviceOffline) continue;
        try {
          setProgressText(`正在刷新「${conn.name}」的工具列表…`);
          await api(`/connections/${conn.id}/discover`, { method: 'POST' });
        } catch (err) {
          warnings.push({
            name: conn.name,
            message: err instanceof Error ? err.message : '连接暂不可用，请前往连接页检查',
          });
        }
      }

      // 3. Read fresh tool list and collect tool IDs for selected connections.
      setProgressText('正在汇总可授权工具…');
      const freshTools = await api<Tool[]>('/tools');
      const selectedToolIds = freshTools
        .filter((tool) => targetConnectionIds.has(tool.connectionId) && !tool.unavailable)
        .map((tool) => tool.id);

      // 4. Create or reuse Agent and merge selected tools.
      let profile: Profile;
      let createdProfile = false;
      if (agentMode === 'reuse') {
        const freshProfiles = await api<Profile[]>('/profiles');
        const currentProfile = freshProfiles.find((item) => item.id === reuseProfileId);
        if (!currentProfile) {
          throw new Error('所选 Agent 已不存在，请改为新建 Agent');
        }
        const mergedToolIds = [...new Set([...currentProfile.toolIds, ...selectedToolIds])];
        const hasNewTools = mergedToolIds.length !== currentProfile.toolIds.length;
        if (hasNewTools) {
          setProgressText(`正在为「${currentProfile.name}」更新工具授权…`);
          profile = await api<Profile>(`/profiles/${currentProfile.id}`, {
            method: 'PUT',
            body: json(profileUpdate(currentProfile, { toolIds: mergedToolIds })),
          });
        } else {
          profile = currentProfile;
        }
      } else {
        setProgressText(`正在创建 Agent「${trimmedName}」…`);
        profile = await api<Profile>('/profiles', {
          method: 'POST',
          body: json({
            name: trimmedName,
            toolIds: selectedToolIds,
            contentIds: [],
            skillVersionIds: [],
            artifactIds: [],
          }),
        });
        createdProfile = true;
      }

      // 5. Issue a one-time Bearer key (preserve existing keys so active clients stay online).
      setProgressText('正在生成一次性接入密钥与客户端配置…');
      const issued = await api<{ id: string; exports: Export[] }>(`/profiles/${profile.id}/keys`, {
        method: 'POST',
        body: json({ replace: false }),
      });

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['connections'] }),
        queryClient.invalidateQueries({ queryKey: ['tools'] }),
        queryClient.invalidateQueries({ queryKey: ['profiles'] }),
        queryClient.invalidateQueries({ queryKey: ['keys'] }),
        queryClient.invalidateQueries({ queryKey: ['overview-telemetry'] }),
      ]);

      setResult({
        profile,
        createdProfile,
        grantedToolCount: profile.toolIds.length,
        exports: issued.exports,
        warnings,
      });
      setStep(3);
      toast.success('接入配置已生成，可直接复制到客户端');
    } catch (error) {
      setRunError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      setRunning(false);
      setProgressText('');
    }
  };

  const totalSelectedServices =
    selectedConnectionIds.length +
    selectedPresetIds.filter((id) => !existingPresetMatch.has(id)).length;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Zap size={17} className="text-primary" aria-hidden="true" />
            30 秒一键接入向导
          </DialogTitle>
          <DialogDescription>
            选好客户端与 MCP 服务，自动创建或复用 Agent 并生成开箱即用的客户端配置。
          </DialogDescription>
        </DialogHeader>

        {/* Stepper */}
        <ol
          aria-label="向导步骤"
          className="m-0 grid list-none grid-cols-3 gap-2 rounded-lg border bg-muted/30 p-2"
        >
          {STEP_LABELS.map((item) => {
            const done = step > item.step;
            const current = step === item.step;
            return (
              <li
                key={item.step}
                aria-current={current ? 'step' : undefined}
                className={`flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs transition-colors ${
                  current
                    ? 'bg-background font-medium text-foreground shadow-xs'
                    : done
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-muted-foreground'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${
                    done
                      ? 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-400'
                      : current
                        ? 'bg-primary text-primary-foreground'
                        : 'border border-border text-muted-foreground'
                  }`}
                >
                  {done ? <Check size={12} /> : item.step}
                </span>
                <span className="truncate">{item.title}</span>
              </li>
            );
          })}
        </ol>

        {/* Step 1: Choose Client */}
        {step === 1 ? (
          <div className="grid gap-4">
            <div className="space-y-2">
              <div className="text-sm font-medium">你正在使用哪款 AI 客户端？</div>
              <div
                className="grid gap-2.5 sm:grid-cols-2"
                role="radiogroup"
                aria-label="选择 AI 客户端"
              >
                {featuredClientPresets.map((preset) => {
                  const selected = client === preset;
                  const info = clientPresetInfo[preset];
                  return (
                    <button
                      key={preset}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => selectClient(preset)}
                      className={`flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors ${
                        selected
                          ? 'border-primary bg-primary/8 ring-1 ring-primary/40'
                          : 'border-border bg-background/60 hover:border-primary/40 hover:bg-muted/30'
                      }`}
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <strong className="text-sm font-medium">{info.label}</strong>
                        {CLIENT_CONFIG_HINTS[preset] ? (
                          <code className="text-[10px] text-muted-foreground">
                            {CLIENT_CONFIG_HINTS[preset]}
                          </code>
                        ) : null}
                      </div>
                      <span className="text-xs text-muted-foreground">{info.description}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between border-t pt-3">
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
                取消
              </Button>
              <Button type="button" onClick={() => setStep(2)}>
                下一步：选择 MCP 服务
                <ArrowRight size={14} aria-hidden="true" />
              </Button>
            </div>
          </div>
        ) : null}

        {/* Step 2: Select Connections / Quick Presets & Target Agent */}
        {step === 2 ? (
          <div className="grid gap-4">
            <Feedback
              error={runError ?? connectionsQuery.error ?? profilesQuery.error ?? toolsQuery.error}
            />

            {connectionsQuery.isPending || profilesQuery.isPending ? (
              <ListSkeleton rows={3} />
            ) : (
              <>
                {existingConnections.length > 0 ? (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium">勾选已有连接</span>
                      <span className="text-xs text-muted-foreground">
                        已选 {selectedConnectionIds.length} / {existingConnections.length}
                      </span>
                    </div>
                    <div className="max-h-44 divide-y overflow-y-auto rounded-lg border">
                      {existingConnections.map((conn) => {
                        const checked = selectedConnectionIds.includes(conn.id);
                        const toolCount = toolCountByConnection.get(conn.id) ?? 0;
                        return (
                          <label
                            key={conn.id}
                            className={`flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm transition-colors ${
                              checked ? 'bg-primary/5' : 'hover:bg-muted/40'
                            }`}
                          >
                            <input
                              type="checkbox"
                              className="size-4 shrink-0 accent-primary"
                              checked={checked}
                              disabled={running}
                              onChange={() => toggleConnection(conn.id)}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className="truncate font-medium">{conn.name}</span>
                                <Status value={conn.deviceOffline ? 'error' : conn.status} />
                              </div>
                              <div className="text-xs text-muted-foreground">
                                {toolCount > 0
                                  ? `${toolCount} 个可用工具`
                                  : '将在生成时自动尝试同步工具'}
                              </div>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-sm font-medium">
                      <Sparkles size={14} className="text-primary" aria-hidden="true" />
                      精选开箱即用 MCP（免认证）
                    </span>
                    <span className="text-xs text-muted-foreground">自动创建并发现工具</span>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {QUICK_PRESETS.map((preset) => {
                      const alreadyAdded = existingPresetMatch.get(preset.id);
                      const checked = alreadyAdded
                        ? selectedConnectionIds.includes(alreadyAdded.id)
                        : selectedPresetIds.includes(preset.id);
                      return (
                        <label
                          key={preset.id}
                          className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors ${
                            checked
                              ? 'border-primary bg-primary/5'
                              : 'border-border bg-background/50 hover:border-primary/40'
                          }`}
                        >
                          <input
                            type="checkbox"
                            className="mt-0.5 size-4 shrink-0 accent-primary"
                            checked={checked}
                            disabled={running}
                            onChange={() =>
                              alreadyAdded
                                ? toggleConnection(alreadyAdded.id)
                                : togglePreset(preset.id)
                            }
                          />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Globe size={13} className="shrink-0 text-primary" aria-hidden="true" />
                              <strong className="text-xs font-semibold">{preset.name}</strong>
                              <Badge variant="secondary" className="text-[10px]">
                                {alreadyAdded ? '已在连接中' : preset.badge}
                              </Badge>
                            </div>
                            <p className="m-0 text-[11px] leading-relaxed text-muted-foreground">
                              {preset.description}
                            </p>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>

                {/* Target Agent Selection */}
                <div className="space-y-2.5 rounded-lg border bg-muted/20 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-sm font-medium">
                      <Bot size={14} className="text-primary" aria-hidden="true" />
                      目标 Agent
                    </span>
                    {existingProfiles.length > 0 ? (
                      <div className="segmented !mb-0" role="group" aria-label="Agent 模式">
                        <Button
                          type="button"
                          size="xs"
                          variant={agentMode === 'reuse' ? 'secondary' : 'ghost'}
                          aria-pressed={agentMode === 'reuse'}
                          disabled={running}
                          onClick={() => setAgentMode('reuse')}
                        >
                          复用已有 Agent
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={agentMode === 'create' ? 'secondary' : 'ghost'}
                          aria-pressed={agentMode === 'create'}
                          disabled={running}
                          onClick={() => setAgentMode('create')}
                        >
                          新建 Agent
                        </Button>
                      </div>
                    ) : null}
                  </div>

                  {agentMode === 'reuse' && existingProfiles.length > 0 ? (
                    <SelectControl
                      aria-label="选择已有 Agent"
                      value={reuseProfileId}
                      onValueChange={setReuseProfileId}
                    >
                      {existingProfiles.map((item) => (
                        <SelectItem key={item.id} value={item.id}>
                          {item.name}（当前 {item.toolIds.length} 个工具）
                        </SelectItem>
                      ))}
                    </SelectControl>
                  ) : (
                    <Input
                      aria-label="新 Agent 名称"
                      value={newAgentName}
                      disabled={running}
                      placeholder="例如：Cursor 助手"
                      onChange={(event) => {
                        setAgentNameEdited(true);
                        setNewAgentName(event.target.value);
                      }}
                    />
                  )}
                  <p className="m-0 text-xs text-muted-foreground">
                    将所选服务的工具自动授权给此 Agent，并签发一把一次性 Bearer 接入密钥（不会撤销已有密钥）。
                  </p>
                </div>
              </>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
              <Button
                type="button"
                variant="outline"
                disabled={running}
                onClick={() => {
                  setRunError(null);
                  setStep(1);
                }}
              >
                <ArrowLeft size={14} aria-hidden="true" />
                上一步
              </Button>
              <div className="flex items-center gap-2">
                {totalSelectedServices === 0 ? (
                  <span className="text-xs text-muted-foreground">未选服务，将仅生成空 Agent 配置</span>
                ) : null}
                <Button
                  type="button"
                  disabled={running || connectionsQuery.isPending || profilesQuery.isPending}
                  onClick={() => void handleGenerate()}
                >
                  {running ? (
                    <>
                      <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                      {progressText || '正在配置…'}
                    </>
                  ) : (
                    <>
                      <KeyRound size={14} aria-hidden="true" />
                      生成配置并获取密钥
                    </>
                  )}
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {/* Step 3: Copy-ready client config */}
        {step === 3 && result ? (
          <div className="grid gap-4">
            <div className="flex items-start gap-2.5 rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3 text-sm">
              <CheckCircle2
                size={18}
                className="mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="font-medium">
                  {result.createdProfile ? '已创建' : '已更新'} Agent「{result.profile.name}」并生成一次性接入密钥
                </div>
                <p className="m-0 text-xs text-muted-foreground">
                  当前已授权 {result.grantedToolCount} 个可用工具。密钥仅本次显示，关闭向导后不可再次查看，请立即复制配置粘贴到{' '}
                  <strong>{clientPresetInfo[client].label}</strong>。
                </p>
              </div>
            </div>

            {result.warnings.length > 0 ? (
              <div
                role="status"
                className="flex items-start gap-2.5 rounded-lg border border-amber-500/35 bg-amber-500/8 p-3 text-xs"
              >
                <AlertTriangle
                  size={15}
                  className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="font-medium text-foreground">部分上游服务暂未完成发现</div>
                  <ul className="m-0 list-disc space-y-0.5 pl-4 text-muted-foreground">
                    {result.warnings.map((w) => (
                      <li key={w.name}>
                        <strong>{w.name}</strong>：{w.message}
                      </li>
                    ))}
                  </ul>
                  <Link
                    to="/connections"
                    onClick={() => onOpenChange(false)}
                    className="inline-block text-primary hover:underline"
                  >
                    前往连接页检查并重试 →
                  </Link>
                </div>
              </div>
            ) : null}

            {/* Quick client switcher using the already-issued key */}
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="切换客户端配置格式">
              {featuredClientPresets.map((preset) => (
                <Button
                  key={preset}
                  type="button"
                  size="xs"
                  variant={client === preset ? 'secondary' : 'outline'}
                  aria-pressed={client === preset}
                  onClick={() => selectClient(preset)}
                >
                  {clientPresetInfo[preset].label}
                </Button>
              ))}
            </div>

            <ClientExportBody issued={result.exports} preset={client} />

            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  render={
                    <Link
                      to="/tools"
                      search={{ tab: 'guardrails' }}
                      onClick={() => onOpenChange(false)}
                    />
                  }
                >
                  <ShieldCheck size={14} aria-hidden="true" />
                  去配置安全防火墙
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  render={
                    <Link
                      to="/profiles"
                      search={{ workspace: result.profile.id }}
                      onClick={() => onOpenChange(false)}
                    />
                  }
                >
                  打开 Agent 详情
                </Button>
              </div>
              <Button type="button" onClick={() => onOpenChange(false)}>
                完成
              </Button>
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
