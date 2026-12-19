import {
  Bot,
  LayoutDashboard,
  Monitor,
  Plug,
  ShieldCheck,
  type LucideIcon,
} from 'lucide-react';

export type SectionTab = {
  to: string;
  label: string;
  /** Extra search params that identify the tab (e.g. devices `?tab=ssh`). */
  search?: Record<string, string>;
  adminOnly?: boolean;
  /** Shown but explained by a tooltip when the feature is off. */
  needsPi?: boolean;
};

export type Section = {
  to: string;
  /** Optional default search params when opening this section directly. */
  search?: Record<string, string>;
  label: string;
  icon: LucideIcon;
  /** Paths that keep this section highlighted. */
  match: string[];
  tabs?: SectionTab[];
};

/**
 * Five first-level sections. Every original route stays reachable: as a section, as a tab
 * inside one, or from the account menu (account, users, network, about).
 */
export const sections: Section[] = [
  { to: '/', label: '概览', icon: LayoutDashboard, match: ['/'] },
  {
    to: '/connections',
    label: '连接',
    icon: Plug,
    match: ['/connections', '/market', '/authorizations'],
    tabs: [
      { to: '/connections', label: '我的连接' },
      { to: '/market', label: '市场' },
      { to: '/authorizations', label: '服务授权' },
    ],
  },
  {
    to: '/profiles',
    label: 'Agent 与能力',
    icon: Bot,
    match: ['/profiles', '/skills', '/library', '/tools'],
    tabs: [
      { to: '/profiles', label: 'Agent' },
      { to: '/skills', label: 'Skills' },
      { to: '/library', label: '提示词与资源' },
      { to: '/tools', label: '工具调试' },
    ],
  },
  {
    to: '/tools',
    search: { tab: 'guardrails' },
    label: '安全与审计',
    icon: ShieldCheck,
    match: ['/activity', '/system-logs', '/tasks'],
    tabs: [
      { to: '/tools', label: '安全防火墙', search: { tab: 'guardrails' } },
      { to: '/activity', label: '调用记录' },
      { to: '/system-logs', label: '系统日志', adminOnly: true },
      { to: '/tasks', label: '内置 Agent', needsPi: true },
    ],
  },
  {
    to: '/devices',
    label: '设备与配置',
    icon: Monitor,
    match: ['/devices', '/artifacts', '/configuration'],
    tabs: [
      { to: '/devices', label: '设备' },
      { to: '/devices', label: 'SSH 接入', search: { tab: 'ssh' } },
      { to: '/artifacts', label: '文件与产物' },
      { to: '/configuration', label: '批量配置' },
    ],
  },
];

function readTabParam(search?: Record<string, unknown> | string): string | undefined {
  if (typeof search === 'string') {
    return new URLSearchParams(search).get('tab') ?? undefined;
  }
  if (search && typeof search === 'object') {
    return typeof search.tab === 'string' ? search.tab : undefined;
  }
  if (typeof window !== 'undefined') {
    return new URLSearchParams(window.location.search).get('tab') ?? undefined;
  }
  return undefined;
}

export const sectionFor = (pathname: string, search?: Record<string, unknown> | string) => {
  const tab = readTabParam(search);
  if (tab) {
    const matchedByTab = sections.find((section) =>
      section.tabs?.some(
        (item) =>
          item.to === pathname &&
          Boolean(item.search) &&
          Object.entries(item.search ?? {}).every(([key, value]) =>
            key === 'tab' ? tab === value : true,
          ),
      ),
    );
    if (matchedByTab) return matchedByTab;
  }
  return sections.find((section) =>
    section.match.some((path) => (path === '/' ? pathname === '/' : pathname.startsWith(path))),
  );
};
