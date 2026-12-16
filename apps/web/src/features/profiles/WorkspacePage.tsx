import { PageHeader } from '../../components/shared/PageHeader.js';
import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import {
  api,
  ApiError,
  type ContextFootprint,
  type Profile,
  type Tool,
  type ContentEntry,
  type Artifact,
  type Connection,
  type Device,
  type Skill,
} from '../../lib/api.js';
import { TokenFootprintCard } from './TokenFootprintCard.js';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { ArrowLeft, KeyRound, ShieldCheck, Wrench } from 'lucide-react';
import { Code, Empty, Feedback, ListSkeleton } from '../../components/shared/Controls.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { IdentitySettings } from './IdentitySettings.js';
import { RequestableSettings } from './RequestableSettings.js';
import { ApprovalPanel } from '../tasks/ApprovalPanel.js';
import { useConnectionNames } from '../connections/useConnectionNames.js';
import { executionLocation } from '../tools/toolCatalog.js';

/**
 * Agent 详情: first what this Agent can use and the names its clients see, with the two things
 * people come here for (编辑权限 / 接入客户端) in plain sight. IDs and raw data live in 高级.
 */
export function WorkspacePage({
  profileId,
  onBack,
  onEdit,
  onAccess,
  onDiscovery,
}: {
  profileId: string;
  onBack: () => void;
  onEdit: (profile: Profile) => void;
  onAccess: (profile: Profile) => void;
  onDiscovery: (profile: Profile) => void;
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [showFootprint, setShowFootprint] = useState(false);
  const profile = useQuery({
    queryKey: ['profile', profileId],
    queryFn: () => api<Profile>(`/profiles/${profileId}`),
  });
  const current = profile.data;
  const connections = useQuery({
    queryKey: ['connections'],
    queryFn: () => api<Connection[]>('/connections'),
  });
  const devices = useQuery({ queryKey: ['devices'], queryFn: () => api<Device[]>('/devices') });
  // This Agent's own projection: the exact names its MCP clients get from tools/list.
  const agentTools = useQuery({
    queryKey: ['tools', profileId],
    queryFn: () =>
      api<{ tools: Tool[] }>(`/profiles/${profileId}/agent/catalog`).then((c) => c.tools),
    enabled: Boolean(current),
  });
  // Secondary catalogs load lazily only when the Agent grants them or when 高级 is expanded.
  const tools = useQuery({
    queryKey: ['tools'],
    queryFn: () => api<Tool[]>('/tools'),
    enabled: advancedOpen,
  });
  const content = useQuery({
    queryKey: ['catalog'],
    queryFn: () => api<ContentEntry[]>('/catalog'),
    enabled: Boolean(current && (advancedOpen || current.contentIds.length > 0)),
  });
  const artifacts = useQuery({
    queryKey: ['artifacts'],
    queryFn: () => api<Artifact[]>('/artifacts'),
    enabled: Boolean(current && (advancedOpen || current.artifactIds.length > 0)),
  });
  const skills = useQuery({
    queryKey: ['skills'],
    queryFn: () => api<Skill[]>('/skills'),
    enabled: Boolean(current && (advancedOpen || current.skillVersionIds.length > 0)),
  });
  const permissionRequests = useQuery({
    queryKey: ['permission-requests'],
    queryFn: () => api<{ id: string; profileId: string; status: string }[]>('/permission-requests'),
    enabled: Boolean(current),
  });
  const hasPendingApprovals = Boolean(
    permissionRequests.data?.some(
      (request) => request.profileId === profileId && request.status === 'pending',
    ),
  );
  const footprintVisible =
    showFootprint || current?.discoveryMode === 'search' || current?.discoveryMode === 'code';
  const footprint = useQuery({
    queryKey: ['context-footprint', profileId],
    queryFn: () => api<ContextFootprint>(`/profiles/${profileId}/context-footprint`),
    enabled: footprintVisible,
  });
  const names = useConnectionNames();
  const deviceById = new Map(devices.data?.map((device) => [device.id, device]));
  const groups = new Map<string, Tool[]>();
  for (const tool of agentTools.data ?? [])
    groups.set(tool.connectionId, [...(groups.get(tool.connectionId) ?? []), tool]);
  const granted = {
    content: content.data?.filter((entry) => current?.contentIds.includes(entry.id)) ?? [],
    skills: skills.data?.filter((skill) => current?.skillVersionIds.includes(skill.id)) ?? [],
    files: artifacts.data?.filter((artifact) => current?.artifactIds.includes(artifact.id)) ?? [],
  };
  const notFound = profile.error instanceof ApiError && profile.error.status === 404;
  return (
    <>
      <PageHeader
        title={current?.name ?? 'Agent 详情'}
        badge={
          current ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline">第 {current.revision} 版</Badge>
              {current.discoveryMode === 'code' ? (
                <Badge variant="secondary">
                  Code Mode ·{' '}
                  {current.searchOptions.strategy === 'lexical'
                    ? '本地词法'
                    : current.searchOptions.strategy === 'hnsw'
                      ? 'HNSW'
                      : '精确向量'}
                </Badge>
              ) : current.discoveryMode === 'search' ? (
                <Badge variant="secondary">
                  智能发现 ·{' '}
                  {current.searchOptions.strategy === 'lexical'
                    ? '本地词法'
                    : current.searchOptions.strategy === 'hnsw'
                      ? 'HNSW'
                      : '精确向量'}
                </Badge>
              ) : null}
              {current.skillVersionIds.length > 0 ? (
                <Badge variant="outline">Skills over MCP · {current.skillVersionIds.length}</Badge>
              ) : null}
            </div>
          ) : null
        }
        actions={
          <Button variant="ghost" onClick={onBack}>
            <ArrowLeft aria-hidden="true" /> 返回
          </Button>
        }
      />
      {notFound ? (
        <Card className="panel">
          <Empty
            title="找不到这个 Agent"
            action={
              <Button variant="outline" onClick={onBack}>
                返回 Agent 列表
              </Button>
            }
          >
            该 Agent 可能已被删除，或当前浏览器地址仍停留在旧账号/旧测试记录的链接上。
          </Empty>
        </Card>
      ) : (
        <Feedback
          error={
            profile.error ??
            agentTools.error ??
            connections.error ??
            names.error ??
            content.error ??
            artifacts.error ??
            skills.error
          }
        />
      )}
      {current ? (
        <div className="space-y-5">
          <Card className="panel padded" aria-labelledby="agent-tools-title">
            <div className="agent-head">
              <h2 id="agent-tools-title">这个 Agent 能用的工具</h2>
              <div className="agent-head-actions">
                <Button variant="outline" onClick={() => onAccess(current)}>
                  <KeyRound aria-hidden="true" /> 接入客户端
                </Button>
                <Button onClick={() => onEdit(current)}>
                  <ShieldCheck aria-hidden="true" /> 编辑权限
                </Button>
              </div>
            </div>
            {agentTools.isPending ? <ListSkeleton /> : null}
            {agentTools.isSuccess && !groups.size ? (
              <Empty
                icon={Wrench}
                title="还没有授权任何工具"
                action={
                  <Button variant="outline" onClick={() => onEdit(current)}>
                    编辑权限
                  </Button>
                }
              />
            ) : null}
            {[...groups].map(([connectionId, rows]) => {
              const entry = names.names.get(connectionId);
              return (
                <section key={connectionId} className="agent-tool-group" aria-label={entry?.name}>
                  <h3>
                    {entry?.name ?? '未知连接'}
                    <small> · {entry?.location ?? '—'}</small>
                  </h3>
                  <table className="agent-tool-table">
                    <thead>
                      <tr>
                        <th scope="col">工具</th>
                        <th scope="col">在客户端中的名称</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((tool) => (
                        <tr key={tool.id}>
                          <td>
                            {tool.name}
                            {tool.unavailable ? (
                              <small className="text-destructive"> · 暂不可用</small>
                            ) : null}
                          </td>
                          <td>
                            <code>{tool.exposedName ?? tool.name}</code>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              );
            })}
            {granted.content.length || granted.skills.length || granted.files.length ? (
              <dl className="agent-grants">
                {granted.content.length ? (
                  <>
                    <dt>提示词与资源</dt>
                    <dd>{granted.content.map((entry) => entry.name).join('、')}</dd>
                  </>
                ) : null}
                {granted.skills.length ? (
                  <>
                    <dt>Skills</dt>
                    <dd>{granted.skills.map((skill) => skill.name).join('、')}</dd>
                  </>
                ) : null}
                {granted.files.length ? (
                  <>
                    <dt>文件</dt>
                    <dd>{granted.files.map((file) => file.name).join('、')}</dd>
                  </>
                ) : null}
              </dl>
            ) : null}
            <div className="mt-4 flex flex-wrap items-center gap-4">
              <Link to="/tools" search={{ profileId: current.id }}>
                以此 Agent 测试工具
              </Link>
              <Link to="/activity" search={{ profileId: current.id }}>
                查看此 Agent 的调用记录
              </Link>
              <Button
                variant="outline"
                size="sm"
                disabled={footprint.isFetching}
                onClick={() => {
                  if (footprintVisible) void footprint.refetch();
                  else setShowFootprint(true);
                }}
              >
                {footprint.isFetching
                  ? '估算中…'
                  : footprintVisible
                    ? '刷新 Token 估算'
                    : '估算上下文 Token'}
              </Button>
              <Button variant="outline" size="sm" onClick={() => onDiscovery(current)}>
                {current.discoveryMode === 'code'
                  ? '配置 Code Mode'
                  : current.discoveryMode === 'search'
                    ? '配置智能发现'
                    : '开启智能发现 / Code Mode'}
              </Button>
            </div>
            {footprint.error ? (
              <div className="mt-3">
                <Feedback error={footprint.error} />
              </div>
            ) : null}
            {footprint.data ? (
              <div className="mt-4">
                <TokenFootprintCard
                  footprint={footprint.data}
                  onOptimize={() => onDiscovery(current)}
                />
              </div>
            ) : null}
          </Card>
          {hasPendingApprovals ? <ApprovalPanel profileId={profileId} /> : null}
          <Disclosure
            title="高级：临时授权、身份、可申请范围、任务与技术详情"
            open={advancedOpen}
            onOpenChange={setAdvancedOpen}
          >
            <div className="space-y-5">
              {!hasPendingApprovals ? <ApprovalPanel profileId={profileId} /> : null}
              <Card className="panel padded">
                <h2>身份与运行位置</h2>
                {connections.data
                  ?.filter((connection) => connection.source !== 'library')
                  .map((connection) => (
                    <Disclosure
                      key={connection.id}
                      title={`${connection.name} · ${executionLocation(connection, deviceById)}`}
                    >
                      <IdentitySettings
                        key={`${connection.id}:${current.revision}`}
                        profile={current}
                        connection={connection}
                        location={executionLocation(connection, deviceById)}
                      />
                    </Disclosure>
                  ))}
              </Card>
              <Card className="panel padded">
                <h2>可申请范围</h2>
                <RequestableSettings
                  key={current.revision}
                  profile={current}
                  tools={tools.data ?? []}
                  content={content.data ?? []}
                  artifacts={artifacts.data ?? []}
                  connectionName={names.label}
                />
              </Card>
              <WorkspaceTasks profileId={profileId} />
              <Disclosure title="技术详情（ID 与原始数据）">
                <Code
                  value={{
                    agentId: current.id,
                    工具: agentTools.data?.map((t) => ({
                      name: t.name,
                      exposedName: t.exposedName,
                      id: t.id,
                      connection: t.connectionId,
                    })),
                    内容: current.contentIds,
                    Skills: granted.skills.map((s) => ({ name: s.name, digest: s.digest })),
                    文件: granted.files,
                  }}
                />
              </Disclosure>
            </div>
          </Disclosure>
        </div>
      ) : null}
    </>
  );
}

const ACTIVE_TASK_STATUSES = new Set(['queued', 'running', 'waiting_authorization']);
function WorkspaceTasks({ profileId }: { profileId: string }) {
  const tasks = useQuery({
    queryKey: ['tasks'],
    queryFn: ({ signal }) =>
      api<{ id: string; profileId: string; prompt: string; status: string }[]>('/tasks', {
        signal,
      }),
    refetchInterval: (query) =>
      query.state.data?.some(
        (task) => task.profileId === profileId && ACTIVE_TASK_STATUSES.has(task.status),
      )
        ? 3000
        : false,
  });
  const myTasks = tasks.data?.filter((task) => task.profileId === profileId) ?? [];
  return (
    <Card className="panel padded">
      <h2>任务</h2>
      <Feedback error={tasks.error} />
      {myTasks.length ? (
        myTasks.map((task) => (
          <p key={task.id}>
            <Link to="/tasks" search={{ task: task.id }}>
              {task.prompt}
            </Link>{' '}
            · {task.status}
          </p>
        ))
      ) : (
        <p className="text-sm text-muted-foreground">还没有任务。</p>
      )}
    </Card>
  );
}
