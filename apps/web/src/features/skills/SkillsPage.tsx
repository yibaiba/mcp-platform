import { PageHeader } from '../../components/shared/PageHeader.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { Card } from '../../components/ui/card.js';
import { Badge } from '../../components/ui/badge.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { Input } from '../../components/ui/input.js';
import { Button } from '../../components/ui/button.js';
import { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Copy,
  Download,
  ExternalLink,
  FileText,
  FolderGit2,
  Pencil,
  Plus,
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
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
import { MirrorStatusButton } from '../network/MirrorStatusButton.js';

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
  const [search, setSearch] = useState('');

  const list = useMemo(() => skills.data ?? [], [skills.data]);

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

  const openDrawer = (next: 'import' | 'install', skill?: Skill) => {
    setResult(undefined);
    if (skill) setSelectedId(skill.id);
    setDrawer(next);
  };

  const query = search.trim().toLocaleLowerCase();
  const filtered = list.filter((skill) =>
    query ? `${skill.name} ${skill.digest} ${skill.source}`.toLocaleLowerCase().includes(query) : true,
  );

  return (
    <>
      <PageHeader
        title="Agent"
        actions={
          <div className="flex flex-wrap items-center gap-2">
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

      {/* Workspace Mode Tabs: My Skills vs Skill Market */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Skills 视图切换">
          <Button
            type="button"
            role="tab"
            aria-selected={view === 'library'}
            size="sm"
            variant={view === 'library' ? 'default' : 'outline'}
            onClick={() => setView('library')}
          >
            <BookOpen size={14} aria-hidden="true" />
            我的 Skills ({list.length})
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={view === 'market'}
            size="sm"
            variant={view === 'market' ? 'default' : 'outline'}
            onClick={() => setView('market')}
          >
            <Sparkles size={14} aria-hidden="true" />
            Skill 市场
          </Button>
        </div>
        <span className="text-xs text-muted-foreground">
          授权给 Agent 后自动通过 <code>platform_skills_*</code> 暴露给 Cursor / Claude Code / Codex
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
      ) : list.length === 0 ? (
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
                    去 Skill 市场一键导入
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => openDrawer('import')}>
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
          {/* Left: Skill List */}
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
              {filtered.length === 0 ? (
                <div className="p-6 text-center text-xs text-muted-foreground">
                  没有匹配的 Skill
                  <div className="mt-2">
                    <Button variant="outline" size="sm" onClick={() => setSearch('')}>
                      清除搜索
                    </Button>
                  </div>
                </div>
              ) : (
                filtered.map((skill) => {
                  const active = skill.id === selectedId;
                  return (
                    <button
                      key={skill.id}
                      type="button"
                      onClick={() => setSelectedId(skill.id)}
                      className={`w-full px-3.5 py-2.5 text-left transition-colors ${
                        active ? 'bg-primary/10' : 'hover:bg-muted/50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-medium">{skill.name}</span>
                        <Badge variant="secondary" className="shrink-0 text-[10px]">
                          {skillSourceLabel(skill.source)}
                        </Badge>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        <code className="text-[10px]">{skill.digest.slice(0, 10)}</code>
                        <span>·</span>
                        <span>{date(skill.createdAt)}</span>
                        {skill.dependencies.length > 0 ? (
                          <>
                            <span>·</span>
                            <span>{skill.dependencies.length} 依赖</span>
                          </>
                        ) : null}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </Card>

          {/* Right: Skill Content Preview & Actions */}
          <Card className="panel padded min-w-0">
            {detailQuery.isPending || !selected ? (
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
                    <Button
                      size="sm"
                      variant="default"
                      onClick={() => setEditorMode('edit')}
                    >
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
                        title: `删除 Skill「${selected.name}」？`,
                        description:
                          '会同时从已引用该版本的 Agent 中解除授权，不影响已安装到本机的文件。',
                        confirmLabel: '确认删除',
                      }}
                      action={async () => {
                        await api(`/skills/${selected.id}`, { method: 'DELETE' });
                        toast.success(`已删除 Skill「${selected.name}」`);
                      }}
                    >
                      删除
                    </Action>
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
