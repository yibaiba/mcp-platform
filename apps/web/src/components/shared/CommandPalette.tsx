import { useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import {
  Bot,
  CircleHelp,
  CornerDownLeft,
  Globe,
  Info,
  LogOut,
  Monitor,
  Moon,
  Network,
  Search,
  Sun,
  UserRound,
  Users,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.js';
import { api, type Connection, type Profile, type Tool } from '../../lib/api.js';
import { authClient } from '../../lib/auth-client.js';
import { setThemePreference } from '../../lib/theme.js';
import { sections } from './navigation.js';

type Command = {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: LucideIcon;
  keywords?: string;
  run: () => void;
};

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export const commandShortcut = isMac ? '⌘K' : 'Ctrl K';

/**
 * ⌘K / Ctrl+K command palette. Front-end only: it jumps to existing routes and tabs and runs
 * actions that already exist elsewhere in the UI (theme, guide, sign-out).
 */
export function CommandPalette({
  open,
  onOpenChange,
  admin,
  piEnabled,
  onGuide,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  admin: boolean;
  piEnabled: boolean;
  onGuide: () => void;
}) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const connections = useQuery({
    queryKey: ['connections'],
    queryFn: () => api<Connection[]>('/connections'),
    enabled: open,
    select: (rows) => rows.filter((row) => row.source !== 'library'),
  });
  const profiles = useQuery({
    queryKey: ['profiles'],
    queryFn: () => api<Profile[]>('/profiles'),
    enabled: open,
  });
  const tools = useQuery({
    queryKey: ['tools'],
    queryFn: () => api<Tool[]>('/tools'),
    enabled: open,
  });

  const staticCommands = useMemo<Command[]>(() => {
    const go = (to: string, search?: Record<string, string>) => () =>
      void navigate({ to, search: search ?? {} });
    const pages: Command[] = sections.flatMap((section) => {
      const tabs = (section.tabs ?? []).filter(
        (tab) => (!tab.adminOnly || admin) && (!tab.needsPi || piEnabled),
      );
      if (!tabs.length)
        return [
          {
            id: section.to,
            group: '页面',
            label: section.label,
            icon: section.icon,
            run: go(section.to, section.search),
          },
        ];
      return tabs.map((tab) => ({
        id: `${tab.to}?${new URLSearchParams(tab.search).toString()}`,
        group: '页面',
        label: tab.label === section.label ? section.label : `${section.label} · ${tab.label}`,
        icon: section.icon,
        keywords: [tab.to, ...Object.values(tab.search ?? {})].join(' '),
        run: go(tab.to, tab.search),
      }));
    });
    return [
      ...pages,
      {
        id: 'account',
        group: '账号与系统',
        label: '个人账号',
        icon: UserRound,
        run: go('/account'),
      },
      ...(admin
        ? [
            { id: 'users', group: '账号与系统', label: '用户管理', icon: Users, run: go('/users') },
            {
              id: 'network',
              group: '账号与系统',
              label: '网络与安装源',
              icon: Globe,
              run: go('/network'),
            },
          ]
        : []),
      { id: 'about', group: '账号与系统', label: '关于与更新', icon: Info, run: go('/about') },
      {
        id: 'theme-dark',
        group: '外观',
        label: '切换到深色',
        icon: Moon,
        keywords: 'dark theme 主题',
        run: () => setThemePreference('dark'),
      },
      {
        id: 'theme-light',
        group: '外观',
        label: '切换到浅色',
        icon: Sun,
        keywords: 'light theme 主题',
        run: () => setThemePreference('light'),
      },
      {
        id: 'theme-system',
        group: '外观',
        label: '跟随系统主题',
        icon: Monitor,
        keywords: 'system theme 主题',
        run: () => setThemePreference('system'),
      },
      {
        id: 'guide',
        group: '其他',
        label: '使用指南',
        icon: CircleHelp,
        keywords: 'help guide 帮助',
        run: onGuide,
      },
      {
        id: 'sign-out',
        group: '其他',
        label: '退出登录',
        icon: LogOut,
        keywords: 'logout sign out',
        run: () => void authClient.signOut().then(() => window.location.reload()),
      },
    ];
  }, [admin, piEnabled, navigate, onGuide]);

  const entityCommands = useMemo<Command[]>(() => {
    const connectionNames = new Map(connections.data?.map((c) => [c.id, c.name]));
    const connectionItems: Command[] = (connections.data ?? []).map((connection) => ({
      id: `conn:${connection.id}`,
      group: '连接',
      label: connection.name,
      hint: connection.status === 'connected' ? '已连接' : connection.status,
      icon: Network,
      keywords: `${connection.url ?? ''} ${connection.command ?? ''} ${connection.status}`,
      run: () => void navigate({ to: '/connections', hash: `connection-${connection.id}` }),
    }));
    const profileItems: Command[] = (profiles.data ?? []).map((profile) => ({
      id: `profile:${profile.id}`,
      group: 'Agent',
      label: profile.name,
      hint: `${profile.toolIds.length} 工具`,
      icon: Bot,
      keywords: profile.instructions ?? '',
      run: () => void navigate({ to: '/profiles', search: { workspace: profile.id } }),
    }));
    const toolItems: Command[] = (tools.data ?? []).map((tool) => {
      const connName = connectionNames.get(tool.connectionId) ?? '';
      return {
        id: `tool:${tool.id}`,
        group: '工具',
        label: tool.name,
        hint: connName || undefined,
        icon: Wrench,
        keywords: `${tool.exposedName ?? ''} ${tool.definition.description ?? ''} ${connName}`,
        run: () => void navigate({ to: '/tools', search: { toolId: tool.id } }),
      };
    });
    return [...connectionItems, ...profileItems, ...toolItems];
  }, [connections.data, profiles.data, tools.data, navigate]);

  const results = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) {
      const quickEntities = [
        ...entityCommands.filter((c) => c.group === '连接').slice(0, 4),
        ...entityCommands.filter((c) => c.group === 'Agent').slice(0, 4),
        ...entityCommands.filter((c) => c.group === '工具').slice(0, 6),
      ];
      return [...staticCommands, ...quickEntities];
    }
    const matches = (command: Command) =>
      `${command.label} ${command.hint ?? ''} ${command.keywords ?? ''} ${command.group}`
        .toLowerCase()
        .includes(needle);
    return [...entityCommands.filter(matches).slice(0, 24), ...staticCommands.filter(matches)];
  }, [staticCommands, entityCommands, query]);

  useEffect(() => setActive(0), [query, open]);
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);
  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const run = (command: Command | undefined) => {
    if (!command) return;
    onOpenChange(false);
    command.run();
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!results.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((index) => (index + step + results.length) % results.length);
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      setActive(event.key === 'Home' ? 0 : results.length - 1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      run(results[active]);
    }
  };

  const groups = [...new Set(results.map((command) => command.group))];
  const optionId = (index: number) => `${listId}-option-${index}`;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="command-palette" showCloseButton={false}>
        <DialogTitle className="sr-only">命令面板</DialogTitle>
        <DialogDescription className="sr-only">
          输入以筛选页面和操作，用上下方向键选择，回车执行，Esc 关闭。
        </DialogDescription>
        <div className="command-input">
          <Search size={16} aria-hidden="true" />
          <input
            autoFocus
            role="combobox"
            aria-label="搜索页面和操作"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={results.length ? optionId(active) : undefined}
            placeholder="搜索页面、连接、Agent 或工具，或切换主题…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <kbd className="kbd">Esc</kbd>
        </div>
        <div className="command-list" id={listId} role="listbox" aria-label="结果" ref={listRef}>
          {results.length ? (
            groups.map((group) => (
              <div key={group} role="group" aria-label={group}>
                <div className="command-group" aria-hidden="true">
                  {group}
                </div>
                {results.map((command, index) =>
                  command.group === group ? (
                    <div
                      key={command.id}
                      id={optionId(index)}
                      data-index={index}
                      role="option"
                      aria-selected={index === active}
                      className="command-item"
                      onMouseEnter={() => setActive(index)}
                      onClick={() => run(command)}
                    >
                      <command.icon size={16} aria-hidden="true" />
                      <span className="grow truncate">{command.label}</span>
                      {command.hint ? (
                        <small className="shrink-0 text-xs text-muted-foreground">
                          {command.hint}
                        </small>
                      ) : null}
                      {index === active ? (
                        <CornerDownLeft size={14} className="command-enter" aria-hidden="true" />
                      ) : null}
                    </div>
                  ) : null,
                )}
              </div>
            ))
          ) : (
            <p className="command-empty" role="status">
              没有匹配的页面或操作
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Opens the palette on ⌘K / Ctrl+K from anywhere in the app. */
export function useCommandShortcut(toggle: () => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        toggle();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggle]);
}
