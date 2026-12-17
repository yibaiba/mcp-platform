import { PageHeader } from '../../components/shared/PageHeader.js';
import { useCallback, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ChevronRight, Wrench } from 'lucide-react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Empty, Feedback, ListSkeleton, Status } from '../../components/shared/Controls.js';
import { api, type Tool, type Connection, type Device, type Profile } from '../../lib/api.js';
import { ContentCatalog } from './ContentCatalog.js';
import { ToolFilters } from './ToolFilters.js';
import { ToolRunner } from './ToolRunner.js';
import { ToolDefinitionReview } from './ToolDefinitionReview.js';
import { GuardrailsPanel } from './GuardrailsPanel.js';
import { executionLocation, filterTools, identityLabel, type ToolSearch } from './toolCatalog.js';
import { useConnectionNames } from '../connections/useConnectionNames.js';
export default function ToolsPage() {
  const filters = useSearch({ from: '/tools' });
  const navigate = useNavigate({ from: '/tools' });
  const { profileId } = filters;
  const profiles = useQuery({ queryKey: ['profiles'], queryFn: () => api<Profile[]>('/profiles') });
  const tools = useQuery({
    queryKey: profileId ? ['tools', profileId] : ['tools'],
    queryFn: ({ signal }) =>
      profileId
        ? api<{ tools: Tool[] }>(`/profiles/${profileId}/agent/catalog`, { signal }).then(
            (catalog) => catalog.tools,
          )
        : api<Tool[]>('/tools', { signal }),
  });
  const connections = useQuery({
    queryKey: ['connections'],
    queryFn: () => api<Connection[]>('/connections'),
  });
  const devices = useQuery({
    queryKey: ['devices'],
    queryFn: () => api<Device[]>('/devices'),
    refetchInterval: 15000,
  });
  const deviceById = new Map(devices.data?.map((device) => [device.id, device]));
  const connectionById = new Map(
    connections.data?.map((connection) => [connection.id, connection]),
  );
  // Shared connections are named too, so no row falls back to a connection UUID.
  const shared = useConnectionNames();
  const connectionNames = new Map([
    ...[...shared.names.keys()].map((id) => [id, shared.label(id)] as const),
    ...(connections.data?.map(
      (connection) =>
        [
          connection.id,
          `${connection.name} · ${executionLocation(connection, deviceById)}`,
        ] as const,
    ) ?? []),
  ]);
  const filtered = filterTools({
    tools: tools.data ?? [],
    connections: connections.data ?? [],
    devices: devices.data ?? [],
    filters,
  });
  const selected = filtered.find((tool) => tool.id === filters.toolId);
  // One message per broken connection; its tools stay listed here but are hidden from Agents.
  const unavailable = [
    ...new Map(
      (tools.data ?? []).flatMap((tool) =>
        tool.unavailable ? [[tool.connectionId, tool.unavailable.message] as const] : [],
      ),
    ).values(),
  ];
  const connection = selected ? connectionById.get(selected.connectionId) : undefined;
  const profile = profiles.data?.find((item) => item.id === profileId);
  const [view, setView] = useState<'tools' | 'content'>('tools');
  const [contentCount, setContentCount] = useState<{
    filtered: number;
    total: number;
    pending: boolean;
    error: boolean;
  }>({ filtered: 0, total: 0, pending: false, error: false });
  const handleContentCountChange = useCallback(
    (next: { filtered: number; total: number; pending: boolean; error: boolean }) => {
      setContentCount((prev) =>
        prev.filtered === next.filtered &&
        prev.total === next.total &&
        prev.pending === next.pending &&
        prev.error === next.error
          ? prev
          : next,
      );
    },
    [],
  );
  const update = (patch: ToolSearch) =>
    void navigate({ replace: true, search: (previous) => ({ ...previous, ...patch }) });
  if (filters.tab === 'guardrails') {
    return (
      <>
        <PageHeader
          title="工具"
          info="配置高危工具执行前人工审批防火墙、返回值 DLP 敏感信息脱敏与飞书/钉钉/Slack 实时通知。"
        />
        <GuardrailsPanel />
      </>
    );
  }
  return (
    <>
      <PageHeader title="工具" info="切换工具或测试身份会取消未完成的请求。" />
      <Feedback
        error={tools.error ?? connections.error ?? devices.error ?? profiles.error ?? shared.error}
      />
      <ToolFilters
        values={filters}
        profiles={profiles.data ?? []}
        connections={connections.data ?? []}
        devices={devices.data ?? []}
        onChange={update}
      >
        <p role="status" className="filter-count">
          {view === 'content' ? (
            contentCount.pending ? (
              <span className="sr-only">正在读取提示词与资源</span>
            ) : contentCount.error ? (
              '读取失败'
            ) : (
              <>
                <span className="sr-only">显示 </span>
                {contentCount.filtered} / {contentCount.total}
                <span className="sr-only"> 个条目</span>
              </>
            )
          ) : tools.isPending ? (
            <span className="sr-only">正在读取工具列表</span>
          ) : tools.isError ? (
            '读取失败'
          ) : (
            <>
              <span className="sr-only">显示 </span>
              {filtered.length} / {tools.data.length}
              <span className="sr-only"> 个工具</span>
            </>
          )}
        </p>
      </ToolFilters>
      <ToolDefinitionReview />
      {unavailable.length ? (
        <div className="attention" role="status">
          <AlertTriangle size={16} aria-hidden="true" />
          <div className="grow">
            <strong>
              {unavailable.length} 个连接暂不可用，其工具不会出现在 Agent
              的工具列表里；其余工具照常可用
            </strong>
            {unavailable.map((message) => (
              <p key={message}>{message}</p>
            ))}
          </div>
          <Link to="/connections">
            去修复 <ChevronRight size={14} aria-hidden="true" />
          </Link>
        </div>
      ) : null}
      <div className="segmented" role="group" aria-label="查看类型">
        <Button
          size="sm"
          variant={view === 'tools' ? 'secondary' : 'ghost'}
          aria-pressed={view === 'tools'}
          onClick={() => setView('tools')}
        >
          工具
        </Button>
        <Button
          size="sm"
          variant={view === 'content' ? 'secondary' : 'ghost'}
          aria-pressed={view === 'content'}
          onClick={() => setView('content')}
        >
          提示词与资源
        </Button>
      </div>
      {view === 'content' ? (
        <ContentCatalog
          key={profileId}
          connectionNames={connectionNames}
          connections={connections.data ?? []}
          profileId={profileId}
          connectionId={filters.connectionId}
          deviceId={filters.deviceId}
          q={filters.q}
          onClearFilters={() => update({ connectionId: '', deviceId: '', q: '' })}
          onCountChange={handleContentCountChange}
        />
      ) : (
        <div className="tool-layout">
          <Card className="panel">
            {tools.isPending ? <ListSkeleton /> : null}
            {filtered.map((tool) => (
              <Button
                key={tool.id}
                className={`tool-option ${selected?.id === tool.id ? 'selected' : ''}`}
                aria-pressed={selected?.id === tool.id}
                onClick={() => update({ toolId: tool.id })}
              >
                <strong>
                  {tool.name}
                  {tool.unavailable ? <Status value="error" label="不可用" /> : null}
                  {tool.definitionChangedAt ? <Status value="pending" label="定义已变更" /> : null}
                </strong>
                <small>
                  {connectionNames.get(tool.connectionId) ?? '未知连接'}
                  {tool.exposedName ? (
                    <>
                      {' · 客户端中：'}
                      <code>{tool.exposedName}</code>
                    </>
                  ) : null}
                </small>
                {tool.definition.description ? (
                  <p title={tool.definition.description}>{tool.definition.description}</p>
                ) : null}
              </Button>
            ))}
            {!filtered.length && tools.isSuccess ? (
              <Empty
                icon={Wrench}
                variant={tools.data.length ? 'filtered' : 'default'}
                title={
                  tools.data.length
                    ? '没有匹配的工具'
                    : profileId
                      ? '这个 Agent 还没有可用工具'
                      : '还没有工具'
                }
                action={
                  tools.data.length ? (
                    <Button
                      variant="ghost"
                      onClick={() => update({ connectionId: '', deviceId: '', q: '' })}
                    >
                      清除筛选
                    </Button>
                  ) : (
                    <Button
                      variant="outline"
                      render={
                        profileId ? (
                          <Link to="/profiles" search={{ workspace: profileId }} />
                        ) : (
                          <Link to="/connections" />
                        )
                      }
                    >
                      {profileId ? '去授权' : '去添加连接'}
                    </Button>
                  )
                }
              />
            ) : null}
          </Card>
          <Card className="panel padded">
            {selected ? (
              <ToolRunner
                key={`${profileId ?? 'account'}:${selected.id}`}
                selected={selected}
                profileId={profileId}
                location={connectionNames.get(selected.connectionId) ?? '未知连接'}
                identity={
                  !connection
                    ? '连接信息未读取'
                    : profileId && !profile
                      ? 'Agent 身份配置尚未读取'
                      : identityLabel(connection, profile)
                }
              />
            ) : (
              <Empty title={filters.toolId ? '该工具不在当前筛选范围内' : '选择左侧工具开始测试'} />
            )}
          </Card>
        </div>
      )}
    </>
  );
}
