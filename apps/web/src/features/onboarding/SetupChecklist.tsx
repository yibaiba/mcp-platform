import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FolderSync,
  Inbox,
  Laptop,
  Network,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import { api, type Connection, type IncomingShare, type Profile } from '../../lib/api.js';
import { useMe } from '../../lib/me.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Card } from '../../components/ui/card.js';
import { Feedback } from '../../components/shared/Controls.js';
import { setupSteps } from './GettingStarted.js';
import { QuickStartWizard } from './QuickStartWizard.js';
import {
  hasPendingSharedConnection,
  setupStatus,
  type AccessKey,
  type OAuthGrantRef,
} from './setupProgress.js';

const dismissedKey = 'mcp-platform:setup-dismissed';
const collapsedKey = 'mcp-platform:setup-collapsed';

/**
 * Progressive onboarding card:
 * - While incomplete (0/3–2/3), expands into a 3-step visual guide + scenario quick-launch cards
 *   (and can be collapsed into a single line at any time).
 * - If any connection is broken, prioritizes fixing it first.
 * - When all 3 steps are done, collapses to a dismissible completion banner.
 */
export function SetupChecklist({ onQuickStart }: { onQuickStart?: () => void } = {}) {
  const me = useMe().data;
  const isAdmin = me?.role === 'admin';
  const [localWizardOpen, setLocalWizardOpen] = useState(false);
  const openQuickStart = () => {
    if (onQuickStart) {
      onQuickStart();
    } else {
      setLocalWizardOpen(true);
    }
  };
  const fallbackWizard = onQuickStart ? null : (
    <QuickStartWizard open={localWizardOpen} onOpenChange={setLocalWizardOpen} />
  );
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(dismissedKey) === '1';
    } catch {
      return false;
    }
  });
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(collapsedKey) === '1';
    } catch {
      return false;
    }
  });
  const setCollapsedPersisted = (next: boolean) => {
    setCollapsed(next);
    try {
      localStorage.setItem(collapsedKey, next ? '1' : '0');
    } catch {
      // Private mode: session only.
    }
  };

  const connections = useQuery({
    queryKey: ['connections'],
    queryFn: () => api<Connection[]>('/connections'),
  });
  const profiles = useQuery({ queryKey: ['profiles'], queryFn: () => api<Profile[]>('/profiles') });
  const keys = useQuery({
    queryKey: ['keys'],
    queryFn: () => api<AccessKey[]>('/profiles/keys/all'),
  });
  const oauthGrants = useQuery({
    queryKey: ['oauth-grants'],
    queryFn: () => api<OAuthGrantRef[]>('/oauth/grants'),
  });
  const shares = useQuery({
    queryKey: ['incoming-shares'],
    queryFn: () => api<IncomingShare[]>('/shares'),
  });
  const loaded =
    connections.isSuccess &&
    profiles.isSuccess &&
    keys.isSuccess &&
    oauthGrants.isSuccess &&
    shares.isSuccess;
  const error =
    connections.error ?? profiles.error ?? keys.error ?? oauthGrants.error ?? shares.error;
  if (error) return <Feedback error={error} />;
  if (!loaded) return null;

  const status = setupStatus({
    connections: connections.data.filter((connection) => connection.source !== 'library'),
    profiles: profiles.data,
    keys: keys.data,
    oauthGrants: oauthGrants.data,
    shared: shares.data,
  });
  const complete = status.steps;
  const done = complete.filter(Boolean).length;
  const nextIndex = complete.findIndex((value) => !value);
  const pendingShared = !complete[0] && hasPendingSharedConnection(shares.data);

  const steps = setupSteps.map((step, index) =>
    index === 0 && pendingShared
      ? {
          ...step,
          title: '同步或配置共享连接',
          to: '/connections' as const,
          hash: 'shares',
          action: '查看共享给我的连接',
          shortDescription:
            '管理员已向你共享连接，打开「共享给我的连接」点一下「同步工具列表」或补充配置即可使用。',
        }
      : step,
  );
  const next = steps[nextIndex];

  if (status.broken.length) {
    // Configured is not the same as working: fixing a broken connection comes before any next step.
    return (
      <section className="setup setup-degraded" role="status" aria-label="上手流程">
        <AlertTriangle size={16} aria-hidden="true" />
        <span className="grow">
          配置 {done}/{steps.length}，但有 {status.broken.length} 个连接不可用，Agent
          暂时缺少这些工具；其余工具照常可用
        </span>
        <Link to="/connections" className="setup-next">
          去修复 <ChevronRight size={14} aria-hidden="true" />
        </Link>
      </section>
    );
  }
  if (!next) {
    if (dismissed) return null;
    return (
      <section className="setup setup-done" aria-label="上手流程">
        <Check size={16} aria-hidden="true" />
        <span className="grow">平台配置已完成 3/3，请在客户端确认工具列表</span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="关闭上手清单"
          onClick={() => {
            setDismissed(true);
            try {
              localStorage.setItem(dismissedKey, '1');
            } catch {
              // Private mode: keep it hidden for this session only.
            }
          }}
        >
          <X aria-hidden="true" />
        </Button>
      </section>
    );
  }

  if (collapsed) {
    return (
      <>
        <section className="setup" aria-label="上手流程">
          <strong>
            上手 {done}/{steps.length}
          </strong>
          <ol className="setup-steps" aria-hidden="true">
            {steps.map((step, index) => (
              <li key={step.title} className={complete[index] ? 'done' : undefined} />
            ))}
          </ol>
          <span className="grow">下一步：{next.title}</span>
          <Button type="button" size="sm" variant="outline" onClick={openQuickStart}>
            <Zap size={13} aria-hidden="true" />
            30 秒向导
          </Button>
          <Link to={next.to} hash={next.hash} className="setup-next">
            {next.action} <ChevronRight size={14} aria-hidden="true" />
          </Link>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setCollapsedPersisted(false)}
            aria-label="展开新手引导"
          >
            展开
            <ChevronDown size={14} aria-hidden="true" />
          </Button>
        </section>
        {fallbackWizard}
      </>
    );
  }

  const scenarios = [
    {
      icon: Network,
      title: '接入远程 / 常用 MCP',
      desc: '内置 GitHub、Context7 等预设（部分免 Token 可直接体验），也支持自定义 HTTP/SSE 与 OpenAPI 转 MCP。',
      to: '/connections' as const,
      hash: 'connector-catalog',
      action: '选择服务',
    },
    {
      icon: Laptop,
      title: '下载桌面端接管本机 IDE',
      desc: '纯 Go 原生桌面端，一键扫描并集中管理本机 Cursor、Claude、Codex 等 17 款工具的 MCP 与 Skills。',
      to: '/devices' as const,
      hash: 'download-client',
      action: '下载客户端',
    },
    isAdmin
      ? {
          icon: FolderSync,
          title: '内置 SSH / SFTP 文件传输',
          desc: '目标 Linux 服务器零安装即可通过 SFTP 访问目录白名单（默认只读），下载文件自动入产物库。',
          to: '/connections' as const,
          hash: 'sftp',
          action: '配置 SFTP',
        }
      : {
          icon: Inbox,
          title: '使用团队共享的连接',
          desc: '管理员共享给你的连接无需重复配对，直接同步工具列表后即可授权给你的 Agent 使用。',
          to: '/connections' as const,
          hash: 'shares',
          action: '查看共享',
        },
    {
      icon: Sparkles,
      title: 'Code Mode 与 Skills over MCP',
      desc: '为 Agent 开启沙箱多工具编排大幅省 Token，勾选平台 Skills 直接经 MCP 暴露给外部客户端。',
      to: '/profiles' as const,
      hash: 'create-profile',
      action: '配置 Agent',
    },
  ];

  return (
    <>
      <Card className="panel padded space-y-4" aria-label="快速上手引导">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="m-0 text-base font-medium">快速上手 · 3 步把 MCP 接入你的 AI 客户端</h2>
            <Badge variant="secondary">
              已完成 {done}/{steps.length}
            </Badge>
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" onClick={openQuickStart}>
              <Zap size={14} aria-hidden="true" />
              30 秒一键接入向导
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setCollapsedPersisted(true)}
            >
              收起
              <ChevronUp size={14} aria-hidden="true" />
            </Button>
          </div>
        </div>

      <ol className="m-0 grid list-none grid-cols-1 gap-3 p-0 md:grid-cols-3">
        {steps.map((step, index) => {
          const isDone = complete[index];
          const isCurrent = index === nextIndex;
          return (
            <li
              key={step.title}
              className={`flex flex-col justify-between gap-3 rounded-lg border p-3.5 transition-colors ${
                isCurrent
                  ? 'border-primary/60 bg-primary/5'
                  : isDone
                    ? 'border-border/70 bg-muted/20'
                    : 'border-border bg-background/40'
              }`}
            >
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span
                    className={`flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium ${
                      isDone
                        ? 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-400'
                        : isCurrent
                          ? 'bg-primary text-primary-foreground'
                          : 'border border-border text-muted-foreground'
                    }`}
                    aria-hidden="true"
                  >
                    {isDone ? <Check size={13} /> : index + 1}
                  </span>
                  <strong className="text-sm font-medium">{step.title}</strong>
                </div>
                <p className="m-0 text-xs leading-relaxed text-muted-foreground">
                  {step.shortDescription}
                </p>
              </div>
              <div className="flex items-center justify-between pt-1">
                {isDone ? (
                  <span className="text-xs text-emerald-600 dark:text-emerald-400">
                    {step.ready}
                  </span>
                ) : (
                  <Button
                    size="sm"
                    variant={isCurrent ? 'default' : 'outline'}
                    render={<Link to={step.to} hash={step.hash} />}
                  >
                    {step.action}
                    <ChevronRight size={14} aria-hidden="true" />
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      {done === 0 ? (
        <div className="space-y-2.5 border-t border-border pt-4">
          <div className="text-xs font-medium text-muted-foreground">
            或按你的使用场景直接开始：
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            {scenarios.map((item) => {
              const Icon = item.icon;
              return (
                <Link
                  key={item.title}
                  to={item.to}
                  hash={item.hash}
                  className="group flex flex-col justify-between gap-2 rounded-lg border border-border bg-background/50 p-3 no-underline transition-colors hover:border-primary/50 hover:bg-muted/30"
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                      <Icon size={15} aria-hidden="true" className="shrink-0 text-primary" />
                      <span>{item.title}</span>
                    </div>
                    <p className="m-0 text-xs leading-relaxed text-muted-foreground">{item.desc}</p>
                  </div>
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-primary group-hover:underline">
                    {item.action}
                    <ChevronRight size={13} aria-hidden="true" />
                  </span>
                </Link>
              );
            })}
          </div>
        </div>
      ) : null}
      </Card>
      {fallbackWizard}
    </>
  );
}
