import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { MarketSource } from '@platform/contracts';
import {
  Database,
  ExternalLink,
  GitBranch,
  LoaderCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { safeHttpUrl } from '../../lib/url.js';
import { api, json } from '../../lib/api.js';
import { useMe } from '../../lib/me.js';
import { toast } from '../../components/shared/Toast.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { Input } from '../../components/ui/input.js';
import { Feedback } from '../../components/shared/Controls.js';
import { SheetDescription, SheetHeader, SheetTitle } from '../../components/ui/sheet.js';

function shortSourceAddress(source: MarketSource): string {
  try {
    const parsed = new URL(source.url);
    if (parsed.hostname === 'github.com') {
      return parsed.pathname.replace(/^\/+|\/+$/g, '');
    }
    return `${parsed.hostname}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return source.url;
  }
}

export function MarketSourcesDrawer({
  sources,
  onSelectSource,
  onRefreshSource,
}: {
  sources: readonly MarketSource[];
  onSelectSource: (sourceId: string) => void;
  onRefreshSource: (sourceId: string) => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const isAdmin = useMe().data?.role === 'admin';

  const [repoInput, setRepoInput] = useState('');
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);

  const searchable = sources.filter(
    (item) => item.kind === 'registry' || item.kind === 'github-marketplace',
  );

  const handleAdd = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = repoInput.trim();
    if (!trimmed) return;
    setAdding(true);
    setError(null);
    try {
      const res = await api<{ source: MarketSource; sources: MarketSource[]; count: number }>(
        '/market/sources/add',
        {
          method: 'POST',
          body: json({ input: trimmed }),
        },
      );
      await queryClient.invalidateQueries({ queryKey: ['market-sources'] });
      setRepoInput('');
      onSelectSource(res.source.id);
      toast.success(`已接入「${res.source.name}」（读取到 ${res.count} 项）`);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setAdding(false);
    }
  };

  const handleRemove = async (target: MarketSource) => {
    setBusyId(target.id);
    setError(null);
    try {
      const next = sources.filter((item) => item.id !== target.id);
      await api<MarketSource[]>('/market/sources', {
        method: 'PUT',
        body: json({ sources: next }),
      });
      await queryClient.invalidateQueries({ queryKey: ['market-sources'] });
      toast.success(`已移除「${target.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setBusyId(null);
    }
  };

  const handleRefresh = async (source: MarketSource) => {
    setRefreshingId(source.id);
    setError(null);
    try {
      await onRefreshSource(source.id);
      toast.success(`已刷新「${source.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setRefreshingId(null);
    }
  };

  const handleReset = async () => {
    setBusyId('reset');
    setError(null);
    try {
      await api<MarketSource[]>('/market/sources/reset', { method: 'POST' });
      await queryClient.invalidateQueries({ queryKey: ['market-sources'] });
      toast.success('已恢复默认市场源');
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-5">
      <SheetHeader>
        <SheetTitle>市场源</SheetTitle>
        <SheetDescription>
          接入 GitHub 插件市场仓库或 MCP Registry 源，系统会自动识别并校验列表后加入市场标签页。
        </SheetDescription>
      </SheetHeader>

      {isAdmin ? (
        <form onSubmit={(event) => void handleAdd(event)} className="space-y-2">
          <div className="flex items-center gap-2">
            <Input
              aria-label="输入 GitHub 仓库或 Registry 地址"
              value={repoInput}
              onChange={(event) => setRepoInput(event.target.value)}
              placeholder="owner/repo、https://github.com/... 或 Registry URL"
              disabled={adding}
              required
            />
            <Button type="submit" disabled={adding || !repoInput.trim()}>
              {adding ? (
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <Plus size={14} aria-hidden="true" />
              )}
              {adding ? '校验中…' : '接入仓库'}
            </Button>
          </div>
          <p className="m-0 text-xs text-muted-foreground">
            支持 <code>owner/repo</code>（含 <code>.cursor-plugin/marketplace.json</code> 或{' '}
            <code>.claude-plugin/marketplace.json</code>）与标准 MCP Registry v0.1 地址。
          </p>
        </form>
      ) : null}

      <Feedback error={error} />

      <div className="divide-y rounded-md border">
        {searchable.map((item) => {
          const isGitHub = item.kind === 'github-marketplace';
          const refreshing = refreshingId === item.id;
          return (
            <div key={item.id} className="flex items-center justify-between gap-3 p-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted/40 text-muted-foreground">
                  {isGitHub ? (
                    <GitBranch size={15} aria-hidden="true" />
                  ) : (
                    <Database size={15} aria-hidden="true" />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-sm font-medium">{item.name}</span>
                    <Badge variant="outline" className="text-[11px]">
                      {isGitHub ? 'GitHub' : 'Registry'}
                    </Badge>
                    {item.builtin ? (
                      <Badge variant="secondary" className="text-[11px]">
                        默认
                      </Badge>
                    ) : null}
                  </div>
                  {safeHttpUrl(item.url) ? (
                    <a
                      href={safeHttpUrl(item.url)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-0.5 inline-flex max-w-full items-center gap-1 truncate font-mono text-xs text-muted-foreground hover:text-foreground hover:underline"
                    >
                      <span className="truncate">{shortSourceAddress(item)}</span>
                      <ExternalLink size={11} className="shrink-0" aria-hidden="true" />
                    </a>
                  ) : (
                    <span className="mt-0.5 block truncate font-mono text-xs text-muted-foreground">
                      {shortSourceAddress(item)}
                    </span>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={refreshing || busyId !== null}
                  title="立即刷新同步"
                  aria-label={`刷新 ${item.name}`}
                  onClick={() => void handleRefresh(item)}
                >
                  <RefreshCw
                    size={14}
                    className={refreshing ? 'animate-spin' : undefined}
                    aria-hidden="true"
                  />
                </Button>
                {isAdmin ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={busyId !== null || searchable.length <= 1}
                    title={searchable.length <= 1 ? '至少保留一个市场源' : `移除 ${item.name}`}
                    aria-label={`移除 ${item.name}`}
                    onClick={() => void handleRemove(item)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>

      {isAdmin ? (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>所有成员均可浏览和安装已接入市场源中的服务。</span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={busyId !== null}
            onClick={() => void handleReset()}
          >
            <RotateCcw size={12} aria-hidden="true" />
            恢复默认
          </Button>
        </div>
      ) : (
        <p className="m-0 text-xs text-muted-foreground">
          市场源由平台管理员统一接入；你可以直接切换标签页浏览或点击刷新同步最新列表。
        </p>
      )}
    </div>
  );
}
