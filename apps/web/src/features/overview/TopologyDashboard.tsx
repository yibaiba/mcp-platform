import { useId, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  Activity,
  ArrowRight,
  Bot,
  FileCode,
  FolderSync,
  Globe,
  Monitor,
  Network,
  Radio,
  RefreshCw,
  Share2,
  ShieldCheck,
  Sparkles,
  Terminal,
  Zap,
} from 'lucide-react';
import { api } from '../../lib/api.js';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { ListSkeleton } from '../../components/shared/Controls.js';

export type OverviewTelemetry = {
  generatedAt: string;
  windowHours: number;
  summary: {
    agentsCount: number;
    optimizedAgentsCount: number;
    connectionsCount: number;
    connectedCount: number;
    devicesOnline: number;
    devicesTotal: number;
    toolsTotal: number;
    toolsPinnedCount: number;
    pendingDriftCount: number;
    calls24h: number;
    callsSucceeded24h: number;
    callsFailed24h: number;
    meanDurationMs24h: number | null;
    p95DurationMs24h: number | null;
    activeCallsNow: number;
  };
  guardrails?: {
    approvalEnabled: boolean;
    dlpEnabled: boolean;
    activeChannels: number;
    pendingApprovals: number;
    blockedCalls24h: number;
    dlpRedactions24h: number;
  };
  tokens: {
    encoding: 'o200k_base';
    referenceUsdPerMillion: number;
    totalFullTokensPerTurn: number;
    totalExposedTokensPerTurn: number;
    savedTokensPerTurn: number;
    savedPercent: number;
    potentialCodeModeTokensPerTurn: number;
    potentialSavedPercent: number;
    estimatedSavedTokens24h: number;
    estimatedSavedUsd24h: number;
    byAgent: {
      id: string;
      name: string;
      mode: 'direct' | 'search' | 'code';
      toolCount: number;
      fullTokens: number;
      exposedTokens: number;
      savedTokens: number;
      savedPercent: number;
      calls24h: number;
    }[];
  };
  topology: {
    agents: {
      id: string;
      name: string;
      mode: 'direct' | 'search' | 'code';
      toolCount: number;
      skillCount: number;
      activeKeys: number;
      calls24h: number;
      recentActive: boolean;
      connectionIds: string[];
    }[];
    upstreams: {
      id: string;
      name: string;
      kind: 'remote' | 'stdio' | 'sftp' | 'openapi' | 'ssh-stdio' | 'shared';
      status: 'connected' | 'error' | 'disconnected' | 'pending';
      deviceId: string | null;
      deviceName: string | null;
      deviceOnline: boolean | null;
      pinned: boolean;
      toolCount: number;
      calls24h: number;
      errorCalls24h: number;
      meanDurationMs: number | null;
      recentActive: boolean;
    }[];
    edges: {
      agentId: string;
      upstreamId: string;
      toolCount: number;
      calls24h: number;
      recentActive: boolean;
    }[];
  };
};

type SelectedNode = { side: 'agent' | 'upstream'; id: string } | null;

const MODE_LABELS: Record<'direct' | 'search' | 'code', string> = {
  direct: '直连',
  search: '智能发现',
  code: 'Code Mode',
};

const UPSTREAM_KIND_LABELS: Record<
  OverviewTelemetry['topology']['upstreams'][number]['kind'],
  string
> = {
  remote: '云端 MCP',
  stdio: '本地设备',
  sftp: '内置 SFTP',
  openapi: 'OpenAPI',
  'ssh-stdio': 'SSH 远端',
  shared: '团队共享',
};

function UpstreamIcon({
  kind,
}: {
  kind: OverviewTelemetry['topology']['upstreams'][number]['kind'];
}) {
  if (kind === 'stdio') return <Monitor size={14} aria-hidden="true" />;
  if (kind === 'sftp') return <FolderSync size={14} aria-hidden="true" />;
  if (kind === 'openapi') return <FileCode size={14} aria-hidden="true" />;
  if (kind === 'ssh-stdio') return <Terminal size={14} aria-hidden="true" />;
  if (kind === 'shared') return <Share2 size={14} aria-hidden="true" />;
  return <Globe size={14} aria-hidden="true" />;
}

function formatCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString();
}

function statusDotClass(status: OverviewTelemetry['topology']['upstreams'][number]['status']) {
  if (status === 'connected') return 'bg-emerald-500';
  if (status === 'error') return 'bg-destructive';
  if (status === 'pending') return 'bg-amber-500';
  return 'bg-muted-foreground/50';
}

export function TopologyDashboard() {
  const gradId = useId();
  const [live, setLive] = useState(true);
  const [selected, setSelected] = useState<SelectedNode>(null);

  const telemetry = useQuery({
    queryKey: ['overview-telemetry'],
    queryFn: () => api<OverviewTelemetry>('/overview/telemetry'),
    refetchInterval: live ? 5_000 : false,
  });

  const data = telemetry.data;

  const visibleAgents = useMemo(() => (data?.topology.agents ?? []).slice(0, 7), [data]);
  const visibleUpstreams = useMemo(() => (data?.topology.upstreams ?? []).slice(0, 7), [data]);

  const highlighted = useMemo(() => {
    if (!selected || !data) return null;
    const agentIds = new Set<string>();
    const upstreamIds = new Set<string>();
    if (selected.side === 'agent') {
      agentIds.add(selected.id);
      for (const edge of data.topology.edges) {
        if (edge.agentId === selected.id) upstreamIds.add(edge.upstreamId);
      }
    } else {
      upstreamIds.add(selected.id);
      for (const edge of data.topology.edges) {
        if (edge.upstreamId === selected.id) agentIds.add(edge.agentId);
      }
    }
    return { agentIds, upstreamIds };
  }, [selected, data]);

  const rows = Math.max(visibleAgents.length, visibleUpstreams.length, 3);
  const canvasHeight = Math.max(248, rows * 68 + 20);
  const centerY = canvasHeight / 2;

  const agentY = (index: number, total: number) => {
    if (total <= 1) return centerY;
    const top = 40;
    const bottom = canvasHeight - 40;
    return top + ((bottom - top) * index) / (total - 1);
  };

  if (telemetry.isPending) {
    return (
      <Card className="panel padded mb-4">
        <ListSkeleton rows={4} />
      </Card>
    );
  }

  if (telemetry.isError || !data) return null;

  const { summary, tokens } = data;
  const hasAnyNodes = visibleAgents.length > 0 || visibleUpstreams.length > 0;
  const fullPerTurn = tokens.totalFullTokensPerTurn;
  const exposedRatio =
    fullPerTurn > 0 ? Math.min(100, Math.round((tokens.totalExposedTokensPerTurn / fullPerTurn) * 100)) : 0;
  const potentialRatio =
    fullPerTurn > 0
      ? Math.min(100, Math.round((tokens.potentialCodeModeTokensPerTurn / fullPerTurn) * 100))
      : 0;

  return (
    <Card className="panel padded mb-5 overflow-hidden">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex size-7 items-center justify-center rounded-md bg-primary/15 text-primary">
            <Network size={16} aria-hidden="true" />
          </div>
          <div>
            <h2 className="m-0 text-sm font-semibold">实时全景拓扑与 Token 省钱大盘</h2>
            <p className="m-0 text-xs text-muted-foreground">
              点击任意 Agent 或上游节点，高亮查看权限边界与实时流量路径
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {selected ? (
            <Button type="button" variant="ghost" size="xs" onClick={() => setSelected(null)}>
              取消选中
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="xs"
            className={
              live
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/15 dark:text-emerald-300'
                : undefined
            }
            onClick={() => setLive((prev) => !prev)}
          >
            <Radio
              size={12}
              className={live ? 'text-emerald-600 dark:text-emerald-400 animate-pulse' : 'text-muted-foreground'}
              aria-hidden="true"
            />
            {live ? '实时 5s' : '已暂停'}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={telemetry.isFetching}
            onClick={() => void telemetry.refetch()}
            aria-label="刷新全景大盘"
          >
            <RefreshCw
              size={13}
              className={telemetry.isFetching ? 'animate-spin' : undefined}
              aria-hidden="true"
            />
          </Button>
        </div>
      </div>

      {/* 4 War-Room KPI Strip */}
      <div className="mt-3.5 grid divide-y overflow-hidden rounded-lg border bg-muted/20 sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
        <div className="p-3.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Zap size={13} className="text-primary" aria-hidden="true" />
              Token 压缩节省
            </span>
            <Badge variant={tokens.savedPercent > 0 ? 'default' : 'outline'} className="text-[10px]">
              {tokens.savedPercent > 0
                ? `已省 ${tokens.savedPercent}%`
                : tokens.potentialSavedPercent > 0
                  ? `可省 ${tokens.potentialSavedPercent}%`
                  : 'o200k_base'}
            </Badge>
          </div>
          <div className="mt-1.5 text-lg font-semibold tracking-tight tabular-nums">
            {tokens.savedTokensPerTurn > 0
              ? `-${formatCompact(tokens.savedTokensPerTurn)} / 轮`
              : fullPerTurn > 0
                ? `${formatCompact(fullPerTurn)} / 轮`
                : '0 tokens'}
          </div>
          <p className="m-0 mt-0.5 text-[11px] text-muted-foreground">
            {tokens.estimatedSavedTokens24h > 0
              ? `24h 累计省 ${formatCompact(tokens.estimatedSavedTokens24h)} tokens（≈ $${tokens.estimatedSavedUsd24h}）`
              : `${summary.optimizedAgentsCount}/${summary.agentsCount} 个 Agent 已启用压缩`}
          </p>
        </div>

        <div className="p-3.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Activity size={13} className="text-primary" aria-hidden="true" />
              24h 网关流量
            </span>
            {summary.activeCallsNow > 0 ? (
              <Badge variant="default" className="text-[10px]">
                {summary.activeCallsNow} 进行中
              </Badge>
            ) : null}
          </div>
          <div className="mt-1.5 text-lg font-semibold tracking-tight tabular-nums">
            {summary.calls24h.toLocaleString()} 次
          </div>
          <p className="m-0 mt-0.5 text-[11px] text-muted-foreground">
            成功 {summary.callsSucceeded24h} · 异常 {summary.callsFailed24h}
            {summary.p95DurationMs24h !== null ? ` · P95 ${summary.p95DurationMs24h}ms` : ''}
          </p>
        </div>

        <div className="p-3.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Monitor size={13} className="text-primary" aria-hidden="true" />
              云端与跨设备通道
            </span>
          </div>
          <div className="mt-1.5 text-lg font-semibold tracking-tight tabular-nums">
            {summary.connectedCount} / {summary.connectionsCount} 在线
          </div>
          <p className="m-0 mt-0.5 text-[11px] text-muted-foreground">
            设备 {summary.devicesOnline}/{summary.devicesTotal} 在线 · 共 {summary.toolsTotal} 个工具
          </p>
        </div>

        <div className="p-3.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <Link
              to="/tools"
              search={{ tab: 'guardrails' }}
              className="inline-flex items-center gap-1.5 font-medium hover:text-primary"
            >
              <ShieldCheck size={13} className="text-primary" aria-hidden="true" />
              安全防火墙与防投毒
            </Link>
            {(data.guardrails?.pendingApprovals ?? 0) > 0 ? (
              <Badge variant="destructive" className="text-[10px]">
                {data.guardrails?.pendingApprovals} 待审批
              </Badge>
            ) : summary.pendingDriftCount > 0 ? (
              <Badge variant="destructive" className="text-[10px]">
                {summary.pendingDriftCount} 变更待审
              </Badge>
            ) : data.guardrails?.approvalEnabled || data.guardrails?.dlpEnabled ? (
              <Badge variant="default" className="text-[10px]">
                防护中
              </Badge>
            ) : (
              <Badge variant="secondary" className="text-[10px]">
                就绪
              </Badge>
            )}
          </div>
          <div className="mt-1.5 text-lg font-semibold tracking-tight tabular-nums">
            {data.guardrails &&
            (data.guardrails.blockedCalls24h > 0 || data.guardrails.dlpRedactions24h > 0)
              ? `拦截 ${data.guardrails.blockedCalls24h} · 脱敏 ${data.guardrails.dlpRedactions24h}`
              : `${summary.toolsPinnedCount} 个指纹锁定`}
          </div>
          <p className="m-0 mt-0.5 text-[11px] text-muted-foreground">
            {summary.pendingDriftCount > 0
              ? '检测到上游工具定义漂移，请及时审核'
              : data.guardrails
                ? `审批${data.guardrails.approvalEnabled ? '开' : '关'} · DLP ${data.guardrails.dlpEnabled ? '开' : '关'} · 告警通道 ${data.guardrails.activeChannels}`
                : '权限隔离 · 无隐式重放 · Rug-Pull 校验就绪'}
          </p>
        </div>
      </div>

      {/* Live 3-Column Interactive Topology */}
      <div className="mt-4 rounded-lg border bg-muted/20 p-3">
        {!hasAnyNodes ? (
          <div className="flex flex-col items-center justify-center gap-3 py-8 text-center">
            <div className="flex flex-wrap items-center justify-center gap-3 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 rounded-md border bg-background px-3 py-1.5">
                <Bot size={14} className="text-primary" /> Cursor / Claude / Codex
              </span>
              <ArrowRight size={14} />
              <span className="inline-flex items-center gap-1.5 rounded-md border border-primary/50 bg-primary/10 px-3 py-1.5 font-medium text-foreground">
                <ShieldCheck size={14} className="text-primary" /> MCP Platform 网关
              </span>
              <ArrowRight size={14} />
              <span className="inline-flex items-center gap-1.5 rounded-md border bg-background px-3 py-1.5">
                <Globe size={14} className="text-primary" /> 云端 MCP / 本地设备 / SFTP
              </span>
            </div>
            <p className="m-0 max-w-md text-xs text-muted-foreground">
              添加第一个连接并创建 Agent 后，这里会实时展示 Agent 到云端服务与本地设备的权限拓扑与脉冲流量。
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" render={<Link to="/market" />}>
                去市场一键添加
              </Button>
              <Button size="sm" variant="outline" render={<Link to="/profiles" hash="create-profile" />}>
                新建 Agent
              </Button>
            </div>
          </div>
        ) : (
          <div className="relative" style={{ minHeight: `${canvasHeight}px` }}>
            {/* Desktop SVG Bezier Flow Overlay */}
            <svg
              className="pointer-events-none absolute inset-0 hidden h-full w-full md:block"
              viewBox={`0 0 1000 ${canvasHeight}`}
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <defs>
                <linearGradient id={`${gradId}-active`} x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="var(--primary)" stopOpacity="0.95" />
                  <stop offset="100%" stopColor="var(--primary)" stopOpacity="0.55" />
                </linearGradient>
                <linearGradient id={`${gradId}-idle`} x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="var(--border)" stopOpacity="0.9" />
                  <stop offset="100%" stopColor="var(--primary)" stopOpacity="0.35" />
                </linearGradient>
              </defs>

              {/* Left: Agent -> Center Gateway */}
              {visibleAgents.map((agent, idx) => {
                const y = agentY(idx, visibleAgents.length);
                const isSelected = highlighted ? highlighted.agentIds.has(agent.id) : true;
                const active = agent.recentActive || (highlighted !== null && isSelected);
                const opacity = highlighted ? (isSelected ? 0.95 : 0.14) : 0.72;
                const d = `M 285 ${y} C 365 ${y}, 375 ${centerY}, 425 ${centerY}`;
                return (
                  <g key={`a-${agent.id}`} opacity={opacity}>
                    <path
                      d={d}
                      fill="none"
                      stroke={active ? `url(#${gradId}-active)` : `url(#${gradId}-idle)`}
                      strokeWidth={active ? 2.2 : 1.5}
                    />
                    {active ? (
                      <path
                        d={d}
                        fill="none"
                        stroke="var(--primary)"
                        strokeWidth={2.4}
                        className="topology-flow-line"
                      />
                    ) : null}
                  </g>
                );
              })}

              {/* Right: Center Gateway -> Upstream */}
              {visibleUpstreams.map((up, idx) => {
                const y = agentY(idx, visibleUpstreams.length);
                const isSelected = highlighted ? highlighted.upstreamIds.has(up.id) : true;
                const active =
                  up.recentActive ||
                  up.status === 'connected' && highlighted !== null && isSelected;
                const isErr = up.status === 'error';
                const opacity = highlighted ? (isSelected ? 0.95 : 0.14) : 0.72;
                const d = `M 575 ${centerY} C 625 ${centerY}, 635 ${y}, 715 ${y}`;
                return (
                  <g key={`u-${up.id}`} opacity={opacity}>
                    <path
                      d={d}
                      fill="none"
                      stroke={
                        isErr
                          ? 'var(--destructive)'
                          : active
                            ? `url(#${gradId}-active)`
                            : `url(#${gradId}-idle)`
                      }
                      strokeWidth={active ? 2.2 : 1.5}
                    />
                    {active && !isErr ? (
                      <path
                        d={d}
                        fill="none"
                        stroke="var(--primary)"
                        strokeWidth={2.4}
                        className="topology-flow-line"
                      />
                    ) : null}
                  </g>
                );
              })}
            </svg>

            {/* 3-Column Interactive Nodes */}
            <div className="relative z-10 grid items-center gap-4 md:grid-cols-[28%_16%_12%_16%_28%]">
              {/* Column 1: Agents */}
              <div className="flex flex-col justify-center gap-2.5">
                <div className="flex items-center justify-between px-1 text-[11px] font-medium text-muted-foreground">
                  <span>AGENT 接入入口（{data.topology.agents.length}）</span>
                  <Link to="/profiles" className="text-primary hover:underline">
                    全部
                  </Link>
                </div>
                {visibleAgents.length ? (
                  visibleAgents.map((agent) => {
                    const isPicked = selected?.side === 'agent' && selected.id === agent.id;
                    const dimmed = highlighted !== null && !highlighted.agentIds.has(agent.id);
                    return (
                      <button
                        key={agent.id}
                        type="button"
                        onClick={() =>
                          setSelected(isPicked ? null : { side: 'agent', id: agent.id })
                        }
                        className={`flex w-full items-center justify-between gap-2 rounded-md border bg-card p-2.5 text-left transition-all ${
                          isPicked
                            ? 'border-primary ring-1 ring-primary/40'
                            : 'hover:border-primary/50'
                        } ${dimmed ? 'opacity-35' : ''}`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <Bot size={14} className="shrink-0 text-primary" aria-hidden="true" />
                            <span className="truncate text-xs font-semibold">{agent.name}</span>
                            {agent.recentActive ? (
                              <span
                                className="size-2 shrink-0 rounded-full bg-emerald-500 animate-pulse"
                                title="最近 5 分钟活跃"
                              />
                            ) : null}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                            <Badge
                              variant={agent.mode === 'direct' ? 'outline' : 'secondary'}
                              className="h-4 px-1.5 text-[10px]"
                            >
                              {MODE_LABELS[agent.mode]}
                            </Badge>
                            <span>{agent.toolCount} 工具</span>
                            {agent.calls24h > 0 ? <span>· {agent.calls24h} 次</span> : null}
                          </div>
                        </div>
                        <Link
                          to="/profiles"
                          search={{ workspace: agent.id }}
                          onClick={(e) => e.stopPropagation()}
                          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                          title={`打开 ${agent.name}`}
                          aria-label={`打开 ${agent.name}`}
                        >
                          <ArrowRight size={13} aria-hidden="true" />
                        </Link>
                      </button>
                    );
                  })
                ) : (
                  <div className="rounded-md border border-dashed p-3 text-center text-xs text-muted-foreground">
                    尚未创建 Agent ·{' '}
                    <Link to="/profiles" hash="create-profile" className="text-primary hover:underline">
                      新建
                    </Link>
                  </div>
                )}
              </div>

              <div className="hidden md:block" />

              {/* Center Hub: MCP Platform Control Plane */}
              <div className="flex flex-col items-center justify-center">
                <div className="flex w-full max-w-44 flex-col items-center gap-1.5 rounded-xl border border-primary/50 bg-card/95 p-3 text-center shadow-sm">
                  <div className="flex size-9 items-center justify-center rounded-lg bg-primary/15 text-primary">
                    <ShieldCheck size={20} aria-hidden="true" />
                  </div>
                  <div className="text-xs font-semibold">MCP 网关</div>
                  <div className="text-[10px] text-muted-foreground">
                    权限隔离 · 沙箱路由
                  </div>
                  {summary.activeCallsNow > 0 ? (
                    <Badge variant="default" className="mt-0.5 text-[10px]">
                      {summary.activeCallsNow} 活跃调用
                    </Badge>
                  ) : (
                    <Badge variant="secondary" className="mt-0.5 text-[10px]">
                      在线护航
                    </Badge>
                  )}
                </div>
              </div>

              <div className="hidden md:block" />

              {/* Column 3: Upstream Services & Devices */}
              <div className="flex flex-col justify-center gap-2.5">
                <div className="flex items-center justify-between px-1 text-[11px] font-medium text-muted-foreground">
                  <span>上游服务与设备（{data.topology.upstreams.length}）</span>
                  <Link to="/connections" className="text-primary hover:underline">
                    全部
                  </Link>
                </div>
                {visibleUpstreams.length ? (
                  visibleUpstreams.map((up) => {
                    const isPicked = selected?.side === 'upstream' && selected.id === up.id;
                    const dimmed = highlighted !== null && !highlighted.upstreamIds.has(up.id);
                    return (
                      <button
                        key={up.id}
                        type="button"
                        onClick={() =>
                          setSelected(isPicked ? null : { side: 'upstream', id: up.id })
                        }
                        className={`flex w-full items-center justify-between gap-2 rounded-md border bg-card p-2.5 text-left transition-all ${
                          isPicked
                            ? 'border-primary ring-1 ring-primary/40'
                            : 'hover:border-primary/50'
                        } ${dimmed ? 'opacity-35' : ''}`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`size-2 shrink-0 rounded-full ${statusDotClass(up.status)}`}
                              title={up.status}
                            />
                            <span className="text-muted-foreground">
                              <UpstreamIcon kind={up.kind} />
                            </span>
                            <span className="truncate text-xs font-semibold">{up.name}</span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                            <span>
                              {up.deviceName
                                ? `${up.deviceName}${up.deviceOnline === false ? '（离线）' : ''}`
                                : UPSTREAM_KIND_LABELS[up.kind]}
                            </span>
                            <span>· {up.toolCount} 工具</span>
                            {up.pinned ? (
                              <span className="text-primary" title="已开启 Rug-Pull 定义指纹锁定">
                                · 已锁定
                              </span>
                            ) : null}
                            {up.meanDurationMs !== null ? <span>· {up.meanDurationMs}ms</span> : null}
                          </div>
                        </div>
                        <Link
                          to="/connections"
                          hash={`connection-${up.id}`}
                          onClick={(e) => e.stopPropagation()}
                          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                          title={`管理 ${up.name}`}
                          aria-label={`管理 ${up.name}`}
                        >
                          <ArrowRight size={13} aria-hidden="true" />
                        </Link>
                      </button>
                    );
                  })
                ) : (
                  <div className="rounded-md border border-dashed p-3 text-center text-xs text-muted-foreground">
                    尚未接入服务 ·{' '}
                    <Link to="/market" className="text-primary hover:underline">
                      去市场添加
                    </Link>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Token Savings Visual Comparison */}
      {fullPerTurn > 0 ? (
        <div className="mt-4 grid gap-4 rounded-lg border bg-background/60 p-3.5 lg:grid-cols-[1.2fr_1fr]">
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold">
                <Sparkles size={14} className="text-primary" aria-hidden="true" />
                上下文 Token 消耗对比（每轮工具列表 · {tokens.encoding}）
              </div>
              <span className="text-[11px] text-muted-foreground">估算值，按真实工具 Schema 计算</span>
            </div>

            <div className="space-y-2.5 text-xs">
              <div>
                <div className="mb-1 flex justify-between text-muted-foreground">
                  <span>传统全量直连（所有工具 Schema 全塞进上下文）</span>
                  <strong className="font-mono text-foreground">
                    {fullPerTurn.toLocaleString()} tokens
                  </strong>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div className="h-full w-full rounded-full bg-muted-foreground/45" />
                </div>
              </div>

              <div>
                <div className="mb-1 flex justify-between text-muted-foreground">
                  <span>当前平台实际暴露</span>
                  <strong className="font-mono text-foreground">
                    {tokens.totalExposedTokensPerTurn.toLocaleString()} tokens
                    {tokens.savedPercent > 0 ? `（-${tokens.savedPercent}%）` : ''}
                  </strong>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary transition-all"
                    style={{ width: `${Math.max(exposedRatio, 3)}%` }}
                  />
                </div>
              </div>

              {tokens.potentialSavedPercent > tokens.savedPercent ? (
                <div>
                  <div className="mb-1 flex justify-between text-muted-foreground">
                    <span>全部切换至 Code Mode 沙箱（预计最优）</span>
                    <strong className="font-mono text-emerald-600 dark:text-emerald-400">
                      {tokens.potentialCodeModeTokensPerTurn.toLocaleString()} tokens（立省{' '}
                      {tokens.potentialSavedPercent}%）
                    </strong>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-emerald-500 transition-all"
                      style={{ width: `${Math.max(potentialRatio, 3)}%` }}
                    />
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          <div className="space-y-2 border-t pt-3 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-4">
            <div className="flex items-center justify-between text-xs font-semibold">
              <span>各 Agent 压缩明细</span>
              <Link to="/profiles" className="text-xs font-normal text-primary hover:underline">
                管理 Agent →
              </Link>
            </div>
            {tokens.byAgent.length > 0 ? (
              <div className="space-y-1.5">
                {tokens.byAgent.slice(0, 4).map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-2 rounded border bg-card/60 px-2.5 py-1.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <Link
                        to="/profiles"
                        search={{ workspace: item.id }}
                        className="truncate font-medium hover:underline"
                      >
                        {item.name}
                      </Link>
                      <span className="ml-1.5 text-[11px] text-muted-foreground">
                        {MODE_LABELS[item.mode]} · {item.toolCount} 工具
                      </span>
                    </div>
                    {item.savedPercent > 0 ? (
                      <Badge variant="default" className="shrink-0 font-mono text-[10px]">
                        -{item.savedPercent}%
                      </Badge>
                    ) : item.toolCount >= 3 ? (
                      <Link
                        to="/profiles"
                        search={{ workspace: item.id }}
                        className="shrink-0 text-[11px] font-medium text-primary hover:underline"
                      >
                        开启 Code Mode
                      </Link>
                    ) : (
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        {item.exposedTokens} tok
                      </span>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="m-0 text-xs text-muted-foreground">
                当前共有 {summary.toolsTotal} 个工具；创建 Agent 并开启 Code Mode 即可将每轮工具上下文压缩约{' '}
                <strong>{tokens.potentialSavedPercent}%</strong>。
              </p>
            )}
          </div>
        </div>
      ) : null}
    </Card>
  );
}
