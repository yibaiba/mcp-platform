import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  ChevronRight,
  Network,
  Plus,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Hint } from '../../components/ui/tooltip.js';
import {
  api,
  type Call,
  type Connection,
  type Device,
  type IncomingShare,
  type Tool,
} from '../../lib/api.js';
import { useMe } from '../../lib/me.js';
import {
  date,
  Empty,
  ListSkeleton,
  QueryError,
  relativeTime,
  Status,
} from '../../components/shared/Controls.js';
import { PageHeader } from '../../components/shared/PageHeader.js';
import { SetupChecklist } from '../onboarding/SetupChecklist.js';
import { QuickStartWizard } from '../onboarding/QuickStartWizard.js';
import { TopologyDashboard } from './TopologyDashboard.js';
import { PendingGuardrailBanner } from '../tools/GuardrailsPanel.js';
import { brokenConnections, connectionsEmptyGuide } from '../onboarding/setupProgress.js';
import { ToolDefinitionReview } from '../tools/ToolDefinitionReview.js';

export default function OverviewPage() {
  const [wizardOpen, setWizardOpen] = useState(false);
  const connections = useQuery({
    queryKey: ['connections'],
    queryFn: () => api<Connection[]>('/connections'),
  });
  const devices = useQuery({
    queryKey: ['devices'],
    queryFn: () => api<Device[]>('/devices'),
    refetchInterval: 15_000,
  });
  const tools = useQuery({ queryKey: ['tools'], queryFn: () => api<Tool[]>('/tools') });
  const calls = useQuery({ queryKey: ['calls'], queryFn: () => api<Call[]>('/calls?limit=5') });
  const shares = useQuery({
    queryKey: ['incoming-shares'],
    queryFn: () => api<IncomingShare[]>('/shares'),
  });
  const permissionRequests = useQuery({
    queryKey: ['permission-requests'],
    queryFn: () =>
      api<{ id: string; profileId: string; taskId?: string; status: string }[]>(
        '/permission-requests',
      ),
  });
  const me = useMe();
  const userConnections = connections.data?.filter((connection) => connection.source !== 'library');
  const failing = brokenConnections(connections.data ?? []);
  const unavailableTools = tools.data?.filter((tool) => tool.unavailable) ?? [];
  const activeDevices = devices.data?.filter((device) => !device.revoked) ?? [];
  const offline = activeDevices.filter((device) => !device.online);
  const shared = shares.data ?? [];
  const pendingApprovals =
    permissionRequests.data?.filter((request) => request.status === 'pending') ?? [];
  const firstApproval = pendingApprovals[0];
  const guide = connectionsEmptyGuide({
    role: me.data?.role,
    own: userConnections?.length ?? 0,
    shared: shared.length,
  });
  const failed =
    connections.error ??
    devices.error ??
    tools.error ??
    calls.error ??
    shares.error ??
    permissionRequests.error;
  return (
    <>
      <PageHeader
        title="概览"
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" render={<Link to="/connections" hash="connector-catalog" />}>
              <Plus aria-hidden="true" />
              添加连接
            </Button>
            <Button type="button" onClick={() => setWizardOpen(true)}>
              <Zap size={15} aria-hidden="true" />
              30 秒接入
            </Button>
          </div>
        }
      />
      <QueryError
        error={failed}
        onRetry={() =>
          Promise.all([
            connections.refetch(),
            devices.refetch(),
            tools.refetch(),
            calls.refetch(),
            shares.refetch(),
            permissionRequests.refetch(),
          ])
        }
      />
      <PendingGuardrailBanner />
      <ToolDefinitionReview />
      {pendingApprovals.length && firstApproval ? (
        <div className="attention" role="status">
          <ShieldCheck size={16} aria-hidden="true" />
          <span className="grow">有 {pendingApprovals.length} 条 Agent 临时权限申请待审批</span>
          {firstApproval.taskId ? (
            <Link to="/tasks" search={{ task: firstApproval.taskId }}>
              去审批 <ChevronRight size={14} aria-hidden="true" />
            </Link>
          ) : (
            <Link to="/profiles" search={{ workspace: firstApproval.profileId }}>
              去审批 <ChevronRight size={14} aria-hidden="true" />
            </Link>
          )}
        </div>
      ) : null}
      {failing.length || offline.length ? (
        <div className="attention" role="status">
          <AlertTriangle size={16} aria-hidden="true" />
          <span className="grow">
            {[
              failing.length
                ? `${failing.length} 个连接不可用：${failing.map((c) => `「${c.name}」`).join('、')}`
                : '',
              unavailableTools.length ? `${unavailableTools.length} 个工具暂不可调用` : '',
              offline.length ? `${offline.length} 台设备离线` : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
          <Link to={failing.length ? '/connections' : '/devices'}>
            查看 <ChevronRight size={14} aria-hidden="true" />
          </Link>
        </div>
      ) : null}
      <SetupChecklist onQuickStart={() => setWizardOpen(true)} />
      <TopologyDashboard />
      <div className="overview-lists">
        <Card className="panel">
          <div className="panel-heading">
            <h2>连接</h2>
            <Link to="/connections">
              全部 <ChevronRight size={14} aria-hidden="true" />
            </Link>
          </div>
          {connections.isPending ? <ListSkeleton rows={3} /> : null}
          {userConnections?.slice(0, 5).map((connection) => (
            <Link
              to="/connections"
              hash={`connection-${connection.id}`}
              className="row row-link"
              key={connection.id}
            >
              <strong className="grow truncate">{connection.name}</strong>
              {connection.deviceOffline ? (
                <Status value="error" label="设备离线" />
              ) : (
                <Status value={connection.status} />
              )}
              <small className="row-meta">
                {tools.data
                  ? `${tools.data.filter((tool) => tool.connectionId === connection.id).length} 工具`
                  : ''}
              </small>
            </Link>
          ))}
          {shared.slice(0, Math.max(0, 5 - (userConnections?.length ?? 0))).map((share) => (
            <Link to="/connections" hash="shares" className="row row-link" key={`share-${share.id}`}>
              <strong className="grow truncate">{share.name}</strong>
              {share.status === 'pending' ? (
                <span className="row-meta" role="status">
                  待配置
                </span>
              ) : (
                <Status value={share.status} />
              )}
              <small className="row-meta">共享给我</small>
            </Link>
          ))}
          {connections.isSuccess &&
          shares.isSuccess &&
          !userConnections?.length &&
          guide !== 'none' ? (
            guide === 'member-none' ? (
              <Empty
                icon={Network}
                title="还没有可用的连接"
                action={
                  <Button
                    variant="outline"
                    render={<Link to="/connections" hash="connector-catalog" />}
                  >
                    添加连接
                  </Button>
                }
              >
                <p>可以添加你自己的服务，也可以请管理员把团队的连接共享给你。</p>
              </Empty>
            ) : (
              <Empty
                icon={Network}
                title="添加第一个连接"
                action={
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button type="button" onClick={() => setWizardOpen(true)}>
                      <Zap size={14} aria-hidden="true" />
                      30 秒一键接入
                    </Button>
                    <Button
                      variant="outline"
                      render={<Link to="/connections" hash="connector-catalog" />}
                    >
                      添加连接
                    </Button>
                  </div>
                }
              />
            )
          ) : null}
          {connections.isSuccess && !userConnections?.length && shared.length ? (
            <p className="panel-note">
              你还没有自己的连接；管理员共享给你的连接可以直接在
              <Link to="/profiles">Agent</Link> 里授权使用。
            </p>
          ) : null}
        </Card>
        <Card className="panel">
          <div className="panel-heading">
            <h2>最近调用</h2>
            <Link to="/activity">
              全部 <ChevronRight size={14} aria-hidden="true" />
            </Link>
          </div>
          {calls.isPending ? <ListSkeleton rows={3} /> : null}
          {calls.data?.length ? (
            calls.data.map((call) => (
              <Link
                to="/activity"
                search={{ callId: call.id }}
                className="row row-link"
                key={call.id}
              >
                <Status value={call.status} />
                <code className="grow truncate">
                  {tools.data?.find((t) => t.id === call.toolId)?.name ?? call.toolId}
                </code>
                <Hint content={date(call.startedAt)}>
                  <small className="row-meta">{relativeTime(call.startedAt)}</small>
                </Hint>
              </Link>
            ))
          ) : calls.isSuccess ? (
            <Empty
              title="暂无调用"
              action={
                <Button variant="outline" render={<Link to="/tools" />}>
                  去测试
                </Button>
              }
            />
          ) : null}
        </Card>
      </div>
      <QuickStartWizard open={wizardOpen} onOpenChange={setWizardOpen} />
    </>
  );
}
