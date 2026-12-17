import { PageHeader } from '../../components/shared/PageHeader.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { Card } from '../../components/ui/card.js';
import { Badge } from '../../components/ui/badge.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { Input } from '../../components/ui/input.js';
import { Button } from '../../components/ui/button.js';
import { useEffect, useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import {
  ArrowUpCircle,
  BookOpen,
  Copy,
  Download,
  ExternalLink,
  FileDiff,
  FileText,
  FolderGit2,
  History,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Upload,
} from 'lucide-react';
import { toast } from '../../components/shared/Toast.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '../../components/ui/sheet.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, json, type Skill, type Profile, type Device } from '../../lib/api.js';
import {
  Action,
  Code,
  date,
  Empty,
  Feedback,
  Field,
  Form,
  ListSkeleton,
  value,
} from '../../components/shared/Controls.js';
import {
  decodeBase64Text,
  extractFrontmatterSummary,
  formatBytes,
  skillSourceLabel,
  type SkillDetail,
} from './skillEncoding.js';
import { SkillEditorDrawer } from './SkillEditorDrawer.js';
import { SkillMarketPanel } from './SkillMarketPanel.js';
import { SkillUpdateDialog } from './SkillUpdateDialog.js';
import { MirrorStatusButton } from '../network/MirrorStatusButton.js';

type SkillUpdateStatus = {
  skillId: string;
  name: string;
  status: 'up_to_date' | 'update_available' | 'unsupported' | 'error';
  currentRevision: string | null;
  latestRevision?: string;
  repo?: string;
  dirPath?: string;
  summary: string;
};

type SkillGroup = {
  name: string;
  latest: Skill;
  versions: Skill[];
  allAgents: { id: string; name: string }[];
};

export default function SkillsPage() {
  const qc = useQueryClient();
  const skills = useQuery({ queryKey: ['skills'], queryFn: () => api<Skill[]>('/skills') });
  const profiles = useQuery({ queryKey: ['profiles'], queryFn: () => api<Profile[]>('/profiles') });
  const devices = useQuery({ queryKey: ['devices'], queryFn: () => api<Device[]>('/devices') });

  const [view, setView] = useState<'library' | 'market'>('library');
  const [marketRepoSeed, setMarketRepoSeed] = useState<string | undefined>();
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [activeFilePath, setActiveFilePath] = useState('SKILL.md');
  const [result, setResult] = useState<unknown>();
  const [drawer, setDrawer] = useState<'import' | 'install'>();
  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const [updateMap, setUpdateMap] = useState<Record<string, SkillUpdateStatus>>({});
  const [search, setSearch] = useState('');

  const list = useMemo(() => skills.data ?? [], [skills.data]);

  // Group versions by Skill name (list is already ordered newest-first from backend)
  const groups = useMemo<SkillGroup[]>(() => {
    const map = new Map<string, Skill[]>();
    for (const item of list) {
      const arr = map.get(item.name) ?? [];
      arr.push(item);
      map.set(item.name, arr);
    }
    return [...map.entries()].map(([name, versions]) => {
      const seenAgents = new Map<string, { id: string; name: string }>();
      for (const v of versions) {
        for (const agent of v.usedByProfiles ?? []) {
          seenAgents.set(agent.id, agent);
        }
      }
      return {
        name,
        latest: versions[0]!,
        versions,
        allAgents: [...seenAgents.values()],
      };
    });
  }, [list]);

  // Auto-select first skill when list loads or current selection was deleted
  useEffect(() => {
    if (!list.length) {
      setSelectedId(undefined);
      return;
    }
    if (!selectedId || !list.some((s) => s.id === selectedId)) {
      setSelectedId(list[0]!.id);
    }
  }, [list, selectedId]);

  const detailQuery = useQuery({
    queryKey: ['skill-detail', selectedId],
    queryFn: () => api<SkillDetail>(`/skills/${selectedId}`),
    enabled: Boolean(selectedId) && view === 'library',
  });

  useEffect(() => {
    setActiveFilePath('SKILL.md');
  }, [selectedId]);

  const selected = list.find((s) => s.id === selectedId);
  const selectedGroup = selected ? groups.find((g) => g.name === selected.name) : undefined;
  const detail = detailQuery.data;

  const fileEntries = useMemo(() => {
    if (!detail?.files) return [];
    return Object.entries(detail.files)
      .map(([path, b64]) => ({ path, ...decodeBase64Text(b64) }))
      .sort((a, b) =>
        a.path === 'SKILL.md' ? -1 : b.path === 'SKILL.md' ? 1 : a.path.localeCompare(b.path),
      );
  }, [detail]);

  const activeFile = fileEntries.find((f) => f.path === activeFilePath) ?? fileEntries[0];
  const skillMdFile = fileEntries.find((f) => f.path === 'SKILL.md');
  const frontmatter = useMemo(
    () => (skillMdFile?.isText ? extractFrontmatterSummary(skillMdFile.text) : undefined),
    [skillMdFile],
  );

  const installedSlugs = useMemo(() => new Set(list.map((s) => s.name)), [list]);

  const checkUpdatesMutation = useMutation({
    mutationFn: () =>
      api<{ checkedAt: string; updates: Record<string, SkillUpdateStatus> }>(
        '/skills/check-updates',
        { method: 'POST' },
      ),
    onSuccess: (res) => {
      setUpdateMap(res.updates);
      const available = Object.values(res.updates).filter(
        (u) => u.status === 'update_available',
      ).length;
      if (available > 0) {
        toast.success(`检查完成：发现 ${available} 个 Skill 有上游更新`);
      } else {
        toast.success('检查完成：所有 GitHub 来源 Skill 均为最新版本');
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '检查更新失败');
    },
  });

  const activateVersionMutation = useMutation({
    mutationFn: (versionId: string) =>
      api<{
        versionId: string;
        name: string;
        migratedProfiles: { id: string; name: string }[];
        skippedProfiles: { id: string; name: string; reason: string }[];
      }>(`/skills/${versionId}/activate`, { method: 'POST' }),
    onSuccess: (res) => {
      if (res.migratedProfiles.length > 0) {
        toast.success(
          `已将 ${res.migratedProfiles.length} 个 Agent 切换至此版本（${res.migratedProfiles.map((p) => p.name).join('、')}）`,
        );
      } else if (res.skippedProfiles.length > 0) {
        toast.error(
          `${res.skippedProfiles.length} 个 Agent 因缺少工具依赖未切换`,
        );
      } else {
        toast.info('所有关联 Agent 已在使用该版本');
      }
      void qc.invalidateQueries({ queryKey: ['skills'] });
      void qc.invalidateQueries({ queryKey: ['profiles'] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '切换版本失败');
    },
  });

  const openDrawer = (next: 'import' | 'install', skill?: Skill) => {
    setResult(undefined);
    if (skill) setSelectedId(skill.id);
    setDrawer(next);
  };

  const query = search.trim().toLocaleLowerCase();
  const filteredGroups = groups.filter((group) =>
    query
      ? `${group.name} ${group.latest.digest} ${group.latest.source}`
          .toLocaleLowerCase()
          .includes(query)
      : true,
  );

  const updatesAvailableCount = Object.values(updateMap).filter(
    (u) => u.status === 'update_available',
  ).length;

  const selectedLatestUpdate = selectedGroup ? updateMap[selectedGroup.latest.id] : undefined;
  const isGitHubSkill = Boolean(selected?.source.startsWith('https://github.com/'));
  const hasOtherVersionsInUse = Boolean(
    selected &&
      selectedGroup &&
      selectedGroup.versions.some(
        (v) => v.id !== selected.id && (v.usedByProfiles?.length ?? 0) > 0,
      ),
  );

  return (
    <>
      <PageHeader
        title="Skills"
        info="在线编写、版本管理、GitHub 差异更新或从开源市场一键导入 Skill，授权给 Agent 后通过 platform_skills_* 暴露。"
        actions={
          <div className="flex items-center gap-2">
            <MirrorStatusButton />
            <Button size="sm" variant="outline" onClick={() => openDrawer('import')}>
              <Upload size={14} aria-hidden="true" />
              导入 Skill
            </Button>
            <Button size="sm" onClick={() => setEditorMode('create')}>
              <Plus size={14} aria-hidden="true" />
              新建 Skill
            </Button>
          </div>
        }
      />

      <Feedback error={skills.error ?? profiles.error ?? devices.error} />

      {/* Workspace Mode Tabs: My Skills vs Skill Market + Check All Updates */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="segmented" role="tablist" aria-label="Skills 视图切换">
            <Button
              type="button"
              role="tab"
              aria-selected={view === 'library'}
              size="sm"
              variant="ghost"
              onClick={() => setView('library')}
            >
              <BookOpen size={14} aria-hidden="true" />
              我的 Skills ({groups.length})
            </Button>
            <Button
              type="button"
              role="tab"
              aria-selected={view === 'market'}
              size="sm"
              variant="ghost"
              onClick={() => setView('market')}
            >
              <Sparkles size={14} aria-hidden="true" />
              Skill 市场
            </Button>
          </div>
          {view === 'library' && groups.length > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={checkUpdatesMutation.isPending}
              onClick={() => checkUpdatesMutation.mutate()}
            >
              <RefreshCw
                size={13}
                className={checkUpdatesMutation.isPending ? 'animate-spin' : undefined}
                aria-hidden="true"
              />
              {checkUpdatesMutation.isPending ? '正在检查…' : '检查全部更新'}
              {updatesAvailableCount > 0 ? (
                <Badge variant="default" className="ml-1 text-[10px]">
                  {updatesAvailableCount}
                </Badge>
              ) : null}
            </Button>
          ) : null}
        </div>
        <span className="text-xs text-muted-foreground">
          授权后通过 <code className="rounded bg-muted px-1 py-0.5 text-[11px]">platform_skills_*</code> 暴露给客户端
        </span>
      </div>

      {view === 'market' ? (
        <SkillMarketPanel
          installedSlugs={installedSlugs}
          initialRepo={marketRepoSeed}
          onImported={(id) => {
            setSelectedId(id);
            setView('library');
          }}
        />
      ) : groups.length === 0 ? (
        <Card className="panel padded">
          {skills.isPending ? (
            <ListSkeleton />
          ) : (
            <Empty
              icon={BookOpen}
              title="还没有 Skill"
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  <Button size="sm" onClick={() => setEditorMode('create')}>
                    <Plus size={14} aria-hidden="true" />
                    在线新建 Skill
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => setView('market')}>
                    <Sparkles size={14} aria-hidden="true" />
                    去 Skill 市场导入
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => openDrawer('import')}>
                    <Upload size={14} aria-hidden="true" />
                    GitHub / ZIP 导入
                  </Button>
                </div>
              }
            >
              支持在线编写 SKILL.md、从 Anthropic / Cursor 开源 Skill 仓库一键导入，或上传 ZIP / 粘贴 GitHub 链接。
            </Empty>
          )}
        </Card>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[320px_1fr] items-start">
          {/* Left: Grouped Skill List */}
          <Card className="panel overflow-hidden">
            <div className="border-b p-2.5">
              <div className="search-field">
                <Search size={14} aria-hidden="true" />
                <Input
                  type="search"
                  aria-label="搜索 Skill"
                  value={search}
                  placeholder="搜索 Skill 名称或摘要"
                  onChange={(event) => setSearch(event.target.value)}
                  className="h-8 text-xs"
                />
              </div>
            </div>

            <div className="max-h-[640px] divide-y overflow-y-auto">
              {filteredGroups.length === 0 ? (
                <div className="p-6 text-center text-xs text-muted-foreground">
                  没有匹配的 Skill
                  <div className="mt-2">
                    <Button variant="outline" size="sm" onClick={() => setSearch('')}>
                      清除搜索
                    </Button>
                  </div>
                </div>
              ) : (
                filteredGroups.map((group) => {
                  const active = selectedGroup?.name === group.name;
                  const upd = updateMap[group.latest.id];
                  return (
                    <button
                      key={group.name}
                      type="button"
                      onClick={() => setSelectedId(group.latest.id)}
                      className={`w-full px-3.5 py-2.5 text-left transition-colors ${
                        active ? 'bg-primary/10' : 'hover:bg-muted/50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-medium">{group.name}</span>
                        <div className="flex shrink-0 items-center gap-1">
                          {upd?.status === 'update_available' ? (
                            <Badge variant="default" className="text-[10px]">
                              有更新
                            </Badge>
                          ) : null}
                          <Badge variant="secondary" className="text-[10px]">
                            {skillSourceLabel(group.latest.source)}
                          </Badge>
                        </div>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        <code className="text-[10px]">{group.latest.digest.slice(0, 10)}</code>
                        {group.versions.length > 1 ? (
                          <>
                            <span>·</span>
                            <span>{group.versions.length} 个版本</span>
                          </>
                        ) : null}
                        {group.allAgents.length > 0 ? (
                          <>
                            <span>·</span>
                            <span>{group.allAgents.length} 个 Agent 使用中</span>
                          </>
                        ) : null}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </Card>

          {/* Right: Skill Content Preview, Version History & Update Actions */}
          <Card className="panel padded min-w-0">
            {detailQuery.isPending || !selected || !selectedGroup ? (
              <ListSkeleton rows={5} />
            ) : detailQuery.isError ? (
              <Feedback error={detailQuery.error} />
            ) : (
              <div className="flex flex-col gap-3.5">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b pb-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="m-0 text-base font-semibold">{selected.name}</h2>
                      <Badge variant="outline" className="font-mono text-[10px]">
                        sha256:{selected.digest.slice(0, 12)}
                      </Badge>
                      <Badge variant="secondary" className="text-[10px]">
                        {fileEntries.length} 个文件
                      </Badge>
                      {selected.id === selectedGroup.latest.id ? (
                        <Badge variant="secondary" className="text-[10px]">
                          最新版本
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="text-[10px]">
                          历史版本
                        </Badge>
                      )}
                    </div>
                    {frontmatter?.description ? (
                      <p className="m-0 mt-1.5 text-xs text-muted-foreground">
                        {frontmatter.description}
                      </p>
                    ) : null}
                    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      <span>来源：{skillSourceLabel(selected.source)}</span>
                      {selected.source.startsWith('https://') ? (
                        <a
                          href={selected.source}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-0.5 text-primary hover:underline"
                        >
                          查看仓库
                          <ExternalLink size={11} aria-hidden="true" />
                        </a>
                      ) : null}
                      {selected.revision ? (
                        <span>
                          · Commit <code>{selected.revision.slice(0, 10)}</code>
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {isGitHubSkill ? (
                      <Button
                        size="sm"
                        variant={
                          selectedLatestUpdate?.status === 'update_available'
                            ? 'default'
                            : 'outline'
                        }
                        onClick={() => setUpdateDialogOpen(true)}
                      >
                        <FileDiff size={13} aria-hidden="true" />
                        {selectedLatestUpdate?.status === 'update_available'
                          ? '查看并更新'
                          : '检查上游更新'}
                      </Button>
                    ) : null}
                    <Button size="sm" variant="outline" onClick={() => setEditorMode('edit')}>
                      <Pencil size={13} aria-hidden="true" />
                      编辑 / 新版本
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => openDrawer('install', selected)}
                    >
                      安装到设备
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      render={
                        <a
                          href={`/api/v1/skills/${selected.id}/export`}
                          download={`${selected.name}.zip`}
                        />
                      }
                    >
                      <Download size={13} aria-hidden="true" />
                      导出
                    </Button>
                    <Action
                      danger
                      variant="ghost"
                      confirmation={{
                        title: `删除 Skill「${selected.name}」的当前版本？`,
                        description:
                          '会同时从已引用该版本的 Agent 中解除授权，不影响其他版本或已安装到本机的文件。',
                        confirmLabel: '确认删除',
                      }}
                      action={async () => {
                        await api(`/skills/${selected.id}`, { method: 'DELETE' });
                        toast.success(`已删除版本 ${selected.digest.slice(0, 10)}`);
                      }}
                    >
                      删除
                    </Action>
                  </div>
                </div>

                {/* Version Switcher & Agent Usage Bar */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background/50 px-3 py-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <History size={13} aria-hidden="true" />
                      版本历史 ({selectedGroup.versions.length})：
                    </span>
                    {selectedGroup.versions.length > 1 ? (
                      <div className="w-64">
                        <SelectControl
                          value={selected.id}
                          onValueChange={(id) => setSelectedId(id)}
                        >
                          {selectedGroup.versions.map((ver, idx) => (
                            <SelectItem key={ver.id} value={ver.id}>
                              {idx === 0 ? '[最新] ' : ''}
                              {ver.digest.slice(0, 10)} · {date(ver.createdAt)}
                              {(ver.usedByProfiles?.length ?? 0) > 0
                                ? ` (${ver.usedByProfiles!.length} Agent)`
                                : ''}
                            </SelectItem>
                          ))}
                        </SelectControl>
                      </div>
                    ) : (
                      <code>{selected.digest.slice(0, 12)}</code>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {(selected.usedByProfiles?.length ?? 0) > 0 ? (
                      <>
                        <span className="text-[11px] text-muted-foreground">已授权 Agent：</span>
                        {selected.usedByProfiles!.map((p) => (
                          <Link
                            key={p.id}
                            to="/profiles"
                            search={{ workspace: p.id }}
                            className="inline-flex items-center rounded border bg-background px-1.5 py-0.5 text-[11px] hover:border-primary"
                          >
                            {p.name}
                          </Link>
                        ))}
                      </>
                    ) : (
                      <span className="text-[11px] text-muted-foreground">暂无 Agent 引用此版本</span>
                    )}

                    {hasOtherVersionsInUse ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={activateVersionMutation.isPending}
                        onClick={() => activateVersionMutation.mutate(selected.id)}
                      >
                        <ArrowUpCircle size={13} aria-hidden="true" />
                        {selected.id === selectedGroup.latest.id
                          ? '迁移全部 Agent 至此版'
                          : '回滚全部 Agent 至此版'}
                      </Button>
                    ) : null}
                  </div>
                </div>

                {/* File tabs */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1.5">
                    {fileEntries.map((file) => {
                      const active = file.path === activeFile?.path;
                      return (
                        <button
                          key={file.path}
                          type="button"
                          onClick={() => setActiveFilePath(file.path)}
                          className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 font-mono text-[11px] transition-colors ${
                            active
                              ? 'border-primary bg-primary/10 font-medium text-foreground'
                              : 'bg-background/60 text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          <FileText size={12} aria-hidden="true" />
                          {file.path}
                          <span className="opacity-60">({formatBytes(file.byteLength)})</span>
                        </button>
                      );
                    })}
                  </div>
                  {activeFile?.isText ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={async () => {
                        await copyToClipboard(activeFile.text);
                        toast.success(`已复制 ${activeFile.path}`);
                      }}
                    >
                      <Copy size={13} aria-hidden="true" />
                      复制内容
                    </Button>
                  ) : null}
                </div>

                {/* File content preview */}
                {activeFile ? (
                  activeFile.isText ? (
                    <pre className="m-0 max-h-[500px] overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-background/80 p-3.5 font-mono text-xs leading-relaxed">
                      {activeFile.text}
                    </pre>
                  ) : (
                    <div className="rounded-lg border border-dashed p-6 text-center text-xs text-muted-foreground">
                      二进制文件 <code>{activeFile.path}</code>（{formatBytes(activeFile.byteLength)}
                      ），请点击上方「导出」下载完整 ZIP 查看。
                    </div>
                  )
                ) : null}
              </div>
            )}
          </Card>
        </div>
      )}

      {/* Skill Upstream Update Diff Review Dialog */}
      <SkillUpdateDialog
        open={updateDialogOpen}
        skillId={selectedGroup?.latest.id}
        skillName={selectedGroup?.name}
        affectedAgents={selectedGroup?.allAgents ?? []}
        onOpenChange={setUpdateDialogOpen}
        onApplied={(newId) => {
          setSelectedId(newId);
          setUpdateMap((prev) => {
            if (!selectedGroup) return prev;
            const next = { ...prev };
            delete next[selectedGroup.latest.id];
            return next;
          });
        }}
      />

      {/* Online Create / Edit Drawer */}
      <SkillEditorDrawer
        open={editorMode !== null}
        mode={editorMode === 'edit' ? 'edit' : 'create'}
        initialSkill={editorMode === 'edit' ? detail : undefined}
        onOpenChange={(next) => {
          if (!next) setEditorMode(null);
        }}
        onSaved={(id) => {
          setSelectedId(id);
          setView('library');
        }}
      />

      {/* Import & Device Install Drawer */}
      <Sheet
        open={Boolean(drawer)}
        onOpenChange={(next) => {
          if (!next) setDrawer(undefined);
        }}
      >
        <SheetContent className="overflow-y-auto">
          <SheetHeader>
            <SheetTitle>{drawer === 'install' ? '安装或回滚版本' : '导入 Skill'}</SheetTitle>
            <SheetDescription>
              {drawer === 'install'
                ? '本地文件被修改时保留原文件并报告冲突；安装后重新加载客户端。'
                : '支持直接贴 GitHub 链接（自动解析最新 Commit）、上传 ZIP 或指定 40 位 Git Commit SHA。导入不会执行包内脚本。'}
            </SheetDescription>
          </SheetHeader>

          {drawer === 'import' ? (
            <div className="mt-4 grid gap-4">
              {/* Smart GitHub URL Import (no 40-char SHA needed!) */}
              <div className="rounded-lg border bg-background/60 p-3.5">
                <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold">
                  <FolderGit2 size={14} className="text-primary" aria-hidden="true" />
                  从 GitHub 链接一键导入（推荐，免查 40 位 SHA）
                </div>
                <Form
                  label="立即导入"
                  submit={async (data) => {
                    const url = value(data, 'githubUrl');
                    const path = value(data, 'githubPath');
                    const ref = value(data, 'githubRef');
                    try {
                      const created = await api<{ id: string; name: string }>('/skills/github', {
                        method: 'POST',
                        body: json({
                          url,
                          ...(path ? { path } : {}),
                          ...(ref ? { ref } : {}),
                          dependencies: [],
                        }),
                      });
                      toast.success(`已导入 Skill「${created.name}」`);
                      void qc.invalidateQueries({ queryKey: ['skills'] });
                      setSelectedId(created.id);
                      setView('library');
                      setDrawer(undefined);
                    } catch (err) {
                      const msg = err instanceof Error ? err.message : '';
                      if (msg.includes('包含') && msg.includes('Skills')) {
                        setMarketRepoSeed(url);
                        setView('market');
                        setDrawer(undefined);
                        toast.info('该仓库包含多个 Skills，已为你切换到「Skill 市场」扫描列表');
                        return;
                      }
                      throw err;
                    }
                  }}
                >
                  <Field
                    label="GitHub 仓库或目录链接"
                    hint="例如：https://github.com/anthropics/skills/tree/main/skills/pdf 或 owner/repo"
                  >
                    <Input
                      name="githubUrl"
                      placeholder="https://github.com/owner/repo/tree/main/skills/my-skill"
                      required
                    />
                  </Field>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Field label="子目录（可选）">
                      <Input name="githubPath" placeholder="已含在链接中可留空" />
                    </Field>
                    <Field label="分支 / Tag（可选）">
                      <Input name="githubRef" placeholder="默认主分支" />
                    </Field>
                  </div>
                </Form>
              </div>

              {/* ZIP Import */}
              <div className="rounded-lg border bg-background/60 p-3.5">
                <Form
                  label="导入 ZIP"
                  submit={async (data) => {
                    const file = data.get('package');
                    if (!(file instanceof File)) throw new Error('请选择 ZIP 文件');
                    const created = await api<{ id: string; name: string }>('/skills/zip', {
                      method: 'POST',
                      body: file,
                      headers: { 'Content-Type': 'application/zip' },
                    });
                    toast.success(`已导入 Skill「${created.name}」`);
                    void qc.invalidateQueries({ queryKey: ['skills'] });
                    setSelectedId(created.id);
                    setView('library');
                    setResult(created);
                  }}
                >
                  <Field label="ZIP 文件" hint="根目录包含 SKILL.md；导入不会执行脚本">
                    <Input name="package" type="file" accept=".zip" required />
                  </Field>
                </Form>
              </div>

              {/* Advanced: Exact 40-char Commit SHA Git Clone Import */}
              <Disclosure title="高级：从任意 Git 固定 Commit SHA 导入">
                <Form
                  label="导入 Git 版本"
                  submit={async (data) => {
                    const created = await api<{ id: string; name: string }>('/skills/git', {
                      method: 'POST',
                      body: json({
                        url: value(data, 'url'),
                        revision: value(data, 'revision'),
                        path: value(data, 'path'),
                        dependencies: value(data, 'dependencies')
                          .split(',')
                          .map((v) => v.trim())
                          .filter(Boolean),
                      }),
                    });
                    toast.success(`已导入 Skill「${created.name}」`);
                    void qc.invalidateQueries({ queryKey: ['skills'] });
                    setSelectedId(created.id);
                    setView('library');
                    setResult(created);
                  }}
                >
                  <Field label="HTTPS 仓库地址">
                    <Input name="url" type="url" required />
                  </Field>
                  <Field label="Commit SHA（40 位）">
                    <Input name="revision" pattern="[a-f0-9]{40}" required />
                  </Field>
                  <Field label="Skill 子目录">
                    <Input name="path" placeholder="skills/example" />
                  </Field>
                  <Field label="MCP 工具依赖 ID（逗号分隔）">
                    <Input name="dependencies" />
                  </Field>
                </Form>
              </Disclosure>
            </div>
          ) : null}

          {drawer === 'install' ? (
            <div className="mt-4 grid gap-4">
              <Form
                label="安装所选版本"
                submit={async (data) =>
                  setResult(
                    await api(`/skills/${value(data, 'versionId')}/install`, {
                      method: 'POST',
                      body: json({
                        profileId: value(data, 'profileId'),
                        deviceId: value(data, 'deviceId'),
                        target: value(data, 'target'),
                      }),
                    }),
                  )
                }
              >
                <Field label="版本">
                  <SelectControl
                    name="versionId"
                    required
                    value={selected?.id ?? ''}
                    onValueChange={(id) => setSelectedId(id)}
                  >
                    <SelectItem value="">选择版本</SelectItem>
                    {list.map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        {s.name} · {s.digest.slice(0, 10)}
                      </SelectItem>
                    ))}
                  </SelectControl>
                </Field>
                <Field label="Agent">
                  <SelectControl name="profileId" required>
                    <SelectItem value="">选择配置</SelectItem>
                    {profiles.data?.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectControl>
                </Field>
                <Field label="安装设备">
                  <SelectControl name="deviceId" required>
                    <SelectItem value="">选择设备</SelectItem>
                    {devices.data
                      ?.filter((d) => !d.revoked)
                      .map((d) => (
                        <SelectItem key={d.id} value={d.id}>
                          {d.name}
                        </SelectItem>
                      ))}
                  </SelectControl>
                </Field>
                <Field
                  label="设备本地 Skill 根目录名称"
                  hint="在 connector.json 的 skillRoots 中配置，例如 claude-user"
                >
                  <Input name="target" defaultValue="claude-user" required />
                </Field>
              </Form>
            </div>
          ) : null}

          {result ? <Code value={result} /> : null}
        </SheetContent>
      </Sheet>
    </>
  );
}
