import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  CheckCircle2,
  Download,
  ExternalLink,
  FolderGit2,
  RefreshCw,
  Search,
  Sparkles,
} from 'lucide-react';
import { safeHttpUrl } from '../../lib/url.js';
import { api, json } from '../../lib/api.js';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { Input } from '../../components/ui/input.js';
import { Empty, Feedback, ListSkeleton } from '../../components/shared/Controls.js';
import { toast } from '../../components/shared/Toast.js';

export type SkillMarketRepo = {
  id: string;
  name: string;
  repo: string;
  description: string;
};

export type DiscoveredSkill = {
  id: string;
  name: string;
  slug: string;
  description: string;
  dirPath: string;
  fileCount: number;
  filesPreview: string[];
  commitSha: string;
  repo: string;
  repoUrl: string;
  sourceUrl: string;
};

type SkillScanResult = {
  owner: string;
  repo: string;
  fullRepo: string;
  ref: string;
  commitSha: string;
  repoUrl: string;
  skills: DiscoveredSkill[];
  cachedAt: string;
};

export function SkillMarketPanel({
  installedBySlug,
  initialRepo,
  onImported,
  onOpenSkill,
}: {
  installedBySlug: ReadonlyMap<string, string>;
  initialRepo?: string;
  onImported?: (skillId: string) => void;
  onOpenSkill: (skillId: string) => void;
}) {
  const qc = useQueryClient();
  const [activeRepo, setActiveRepo] = useState(initialRepo || 'anthropics/skills');
  const [repoInput, setRepoInput] = useState(initialRepo || '');
  const [search, setSearch] = useState('');
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [justImported, setJustImported] = useState<Record<string, string>>({});

  useEffect(() => {
    if (initialRepo) {
      setActiveRepo(initialRepo);
      setRepoInput(initialRepo);
    }
  }, [initialRepo]);

  const sourcesQuery = useQuery({
    queryKey: ['skills-market-sources'],
    queryFn: () => api<SkillMarketRepo[]>('/skills/market/sources'),
    staleTime: 10 * 60_000,
  });

  const browseQuery = useQuery({
    queryKey: ['skills-market-browse', activeRepo, refreshNonce],
    queryFn: () => {
      const params = new URLSearchParams({ repo: activeRepo });
      if (refreshNonce > 0) params.set('refresh', '1');
      return api<SkillScanResult>(`/skills/market/browse?${params.toString()}`);
    },
    staleTime: 3 * 60_000,
  });

  const importMutation = useMutation({
    mutationFn: async (item: DiscoveredSkill) => {
      setImportingId(item.id);
      return api<{ id: string; name: string }>('/skills/github', {
        method: 'POST',
        body: json({
          url: item.repoUrl,
          ref: item.commitSha,
          path: item.dirPath,
          dependencies: [],
        }),
      });
    },
    onSuccess: (saved, item) => {
      toast.success(`已导入 Skill「${saved.name}」，可继续批量导入或点击「查看管理」授权给 Agent`);
      setJustImported((prev) => ({ ...prev, [item.slug]: saved.id }));
      void qc.invalidateQueries({ queryKey: ['skills'] });
      onImported?.(saved.id);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '导入 Skill 失败');
    },
    onSettled: () => setImportingId(null),
  });

  const q = search.trim().toLocaleLowerCase();
  const items = (browseQuery.data?.skills ?? []).filter((item) =>
    q
      ? `${item.name} ${item.slug} ${item.description} ${item.dirPath}`.toLocaleLowerCase().includes(q)
      : true,
  );

  function submitCustomRepo() {
    const val = repoInput.trim();
    if (!val) return;
    setActiveRepo(val);
    setRefreshNonce((n) => n + 1);
  }

  return (
    <div className="flex flex-col gap-4">
      <Card className="panel padded flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="m-0 flex items-center gap-1.5 text-sm font-semibold">
              <Sparkles size={15} className="text-primary" aria-hidden="true" />
              开源 Skill 市场与 GitHub 仓库发现
            </h2>
            <p className="m-0 mt-0.5 text-xs text-muted-foreground">
              切换预设仓库，或粘贴任意 GitHub 仓库/目录链接（自动解析最新 Commit SHA，无需手填 40 位哈希），一键导入到平台统一托管。
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={browseQuery.isFetching}
            onClick={() => setRefreshNonce((n) => n + 1)}
          >
            <RefreshCw
              size={13}
              className={browseQuery.isFetching ? 'animate-spin' : undefined}
              aria-hidden="true"
            />
            刷新仓库
          </Button>
        </div>

        {/* Preset repo segmented switcher + custom GitHub repo bar */}
        <div className="flex flex-wrap items-center gap-2">
          {(sourcesQuery.data?.length ?? 0) > 0 ? (
            <div className="segmented !mb-0 flex-wrap" role="tablist" aria-label="Skill 预设仓库">
              {(sourcesQuery.data ?? []).map((src) => {
                const active = activeRepo === src.repo;
                return (
                  <Button
                    key={src.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    size="sm"
                    variant={active ? 'secondary' : 'ghost'}
                    onClick={() => {
                      setActiveRepo(src.repo);
                      setRepoInput('');
                    }}
                  >
                    <FolderGit2 size={13} aria-hidden="true" />
                    {src.name}
                  </Button>
                );
              })}
            </div>
          ) : null}

          <div className="flex min-w-[260px] flex-1 items-center gap-1.5">
            <Input
              value={repoInput}
              onChange={(e) => setRepoInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  submitCustomRepo();
                }
              }}
              placeholder="输入任意 GitHub 仓库，如 owner/repo 或 https://github.com/..."
              className="h-8 text-xs"
            />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!repoInput.trim() || browseQuery.isFetching}
              onClick={submitCustomRepo}
            >
              扫描仓库
            </Button>
          </div>
        </div>

        {/* Search & scan metadata */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2.5">
          <div className="search-field min-w-[220px] flex-1 max-w-md">
            <Search size={14} aria-hidden="true" />
            <Input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="按名称、描述或路径筛选 Skill"
              className="h-8 text-xs"
            />
          </div>
          {browseQuery.data ? (
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              <span>
                仓库：<code>{browseQuery.data.fullRepo}</code>
              </span>
              <span>·</span>
              <span>
                Commit：<code>{browseQuery.data.commitSha.slice(0, 10)}</code>
              </span>
              <span>·</span>
              <span>共发现 {browseQuery.data.skills.length} 个 Skills</span>
            </div>
          ) : null}
        </div>
      </Card>

      <Feedback error={browseQuery.error ?? sourcesQuery.error} />

      {browseQuery.isPending ? (
        <Card className="panel padded">
          <ListSkeleton rows={5} />
        </Card>
      ) : items.length === 0 && !browseQuery.isError ? (
        <Card className="panel padded">
          <Empty
            icon={FolderGit2}
            title={search ? '没有匹配的 Skill' : '该仓库未扫描到 SKILL.md'}
            action={
              search ? (
                <Button size="sm" variant="outline" onClick={() => setSearch('')}>
                  清除筛选
                </Button>
              ) : undefined
            }
          >
            请确认目标仓库或其子目录中包含标准 <code>SKILL.md</code> 文件。
          </Empty>
        </Card>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {items.map((item) => {
            const installedId = justImported[item.slug] ?? installedBySlug.get(item.slug);
            const installed = Boolean(installedId);
            const busy = importingId === item.id;
            return (
              <Card
                key={item.id}
                className="panel padded !mb-0 !flex flex-col justify-between gap-3"
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold">{item.name}</div>
                      <code className="text-[11px] text-muted-foreground">{item.slug}</code>
                    </div>
                    {installed ? (
                      <Badge variant="secondary" className="shrink-0 gap-1 text-[10px]">
                        <CheckCircle2 size={11} aria-hidden="true" />
                        已导入
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="shrink-0 text-[10px]">
                        {item.fileCount} 文件
                      </Badge>
                    )}
                  </div>
                  <p className="m-0 mt-2 line-clamp-3 text-xs text-muted-foreground">
                    {item.description}
                  </p>
                  <div className="mt-2 truncate font-mono text-[11px] text-muted-foreground/80">
                    {item.dirPath || '/'}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 border-t pt-2.5">
                  {safeHttpUrl(item.sourceUrl) ? (
                    <a
                      href={safeHttpUrl(item.sourceUrl)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      查看源码
                      <ExternalLink size={11} aria-hidden="true" />
                    </a>
                  ) : (
                    <span />
                  )}
                  <div className="flex items-center gap-1.5">
                    {installed && installedId ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={() => onOpenSkill(installedId)}
                      >
                        查看管理
                        <ArrowRight size={12} aria-hidden="true" />
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      variant={installed ? 'ghost' : 'default'}
                      disabled={importMutation.isPending}
                      onClick={() => importMutation.mutate(item)}
                    >
                      <Download size={13} aria-hidden="true" />
                      {busy ? '导入中…' : installed ? '重拉' : '一键导入'}
                    </Button>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
