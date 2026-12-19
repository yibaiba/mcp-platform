import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FilePlus2, FileText, Save, Trash2 } from 'lucide-react';
import { api, json } from '../../lib/api.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { Badge } from '../../components/ui/badge.js';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '../../components/ui/sheet.js';
import { toast } from '../../components/shared/Toast.js';
import {
  buildSkillTemplate,
  decodeBase64Text,
  extractFrontmatterSummary,
  formatBytes,
  utf8ToBase64,
  type SkillDetail,
} from './skillEncoding.js';

type EditableFile = {
  path: string;
  isText: boolean;
  text: string;
  rawBase64?: string;
  byteLength: number;
};

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function SkillEditorDrawer({
  open,
  mode,
  initialSkill,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  mode: 'create' | 'edit';
  initialSkill?: SkillDetail;
  onOpenChange: (open: boolean) => void;
  onSaved: (createdId: string) => void;
}) {
  const qc = useQueryClient();
  const [slug, setSlug] = useState('my-custom-skill');
  const [description, setDescription] = useState('');
  const [files, setFiles] = useState<EditableFile[]>([]);
  const [activePath, setActivePath] = useState('SKILL.md');
  const [newFilePath, setNewFilePath] = useState('');

  useEffect(() => {
    if (!open) return;
    if (mode === 'edit' && initialSkill) {
      setSlug(initialSkill.name);
      const entries = Object.entries(initialSkill.files).map(([path, b64]) => {
        const decoded = decodeBase64Text(b64);
        return {
          path,
          isText: decoded.isText,
          text: decoded.text,
          rawBase64: decoded.isText ? undefined : b64,
          byteLength: decoded.byteLength,
        };
      });
      entries.sort((a, b) => (a.path === 'SKILL.md' ? -1 : b.path === 'SKILL.md' ? 1 : a.path.localeCompare(b.path)));
      const md = entries.find((f) => f.path === 'SKILL.md');
      setDescription(md ? (extractFrontmatterSummary(md.text).description ?? '') : '');
      setFiles(entries);
      setActivePath('SKILL.md');
      setNewFilePath('');
    } else {
      const defaultSlug = 'my-custom-skill';
      const defaultDesc = '定义清晰的工作流指令与检查清单，通过 Skills over MCP 暴露给任意 Agent。';
      setSlug(defaultSlug);
      setDescription(defaultDesc);
      const mdText = buildSkillTemplate(defaultSlug, defaultDesc);
      setFiles([
        {
          path: 'SKILL.md',
          isText: true,
          text: mdText,
          byteLength: new TextEncoder().encode(mdText).byteLength,
        },
      ]);
      setActivePath('SKILL.md');
      setNewFilePath('');
    }
  }, [open, mode, initialSkill]);

  function syncFrontmatter(nextSlug: string, nextDesc: string) {
    setFiles((prev) =>
      prev.map((file) => {
        if (file.path !== 'SKILL.md' || !file.isText) return file;
        const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(file.text);
        if (!match) {
          return {
            ...file,
            text: buildSkillTemplate(nextSlug, nextDesc),
          };
        }
        const lines = match[1]!.split(/\r?\n/);
        let hasName = false;
        let hasDesc = false;
        const nextLines = lines.map((line) => {
          if (/^\s*name\s*:/.test(line)) {
            hasName = true;
            return `name: ${nextSlug}`;
          }
          if (/^\s*description\s*:/.test(line)) {
            hasDesc = true;
            return `description: ${nextDesc || 'Skill description'}`;
          }
          return line;
        });
        if (!hasName) nextLines.unshift(`name: ${nextSlug}`);
        if (!hasDesc) nextLines.push(`description: ${nextDesc || 'Skill description'}`);
        return {
          ...file,
          text: `---\n${nextLines.join('\n')}\n---\n${match[2] ?? ''}`,
        };
      }),
    );
  }

  function updateFileText(path: string, text: string) {
    setFiles((prev) =>
      prev.map((f) =>
        f.path === path ? { ...f, text, byteLength: new TextEncoder().encode(text).byteLength } : f,
      ),
    );
    if (path === 'SKILL.md') {
      const summary = extractFrontmatterSummary(text);
      if (summary.name && SLUG_RE.test(summary.name)) setSlug(summary.name);
      if (summary.description !== undefined) setDescription(summary.description);
    }
  }

  function addExtraFile() {
    const cleaned = newFilePath.trim().replace(/^\/+/, '');
    if (!cleaned) return;
    if (cleaned.includes('..') || cleaned.includes('\\')) {
      toast.error('文件路径不能包含 .. 或反斜杠');
      return;
    }
    if (files.some((f) => f.path === cleaned)) {
      toast.error(`文件 ${cleaned} 已存在`);
      return;
    }
    setFiles((prev) => [
      ...prev,
      { path: cleaned, isText: true, text: `# ${cleaned}\n`, byteLength: cleaned.length + 3 },
    ]);
    setActivePath(cleaned);
    setNewFilePath('');
  }

  function removeExtraFile(path: string) {
    if (path === 'SKILL.md') return;
    setFiles((prev) => prev.filter((f) => f.path !== path));
    if (activePath === path) setActivePath('SKILL.md');
  }

  const saveMutation = useMutation({
    mutationFn: async () => {
      const trimmedSlug = slug.trim();
      if (!SLUG_RE.test(trimmedSlug)) {
        throw new Error('Skill 名称仅支持小写字母、数字和短横线（如 code-reviewer）');
      }
      const encodedFiles: Record<string, string> = {};
      for (const f of files) {
        encodedFiles[f.path] = f.isText ? utf8ToBase64(f.text) : (f.rawBase64 ?? '');
      }
      if (!encodedFiles['SKILL.md']) {
        throw new Error('缺少根目录 SKILL.md 文件');
      }
      return api<{ id: string; name: string }>('/skills', {
        method: 'POST',
        body: json({
          name: trimmedSlug,
          files: encodedFiles,
          dependencies: mode === 'edit' && initialSkill ? initialSkill.dependencies : [],
        }),
      });
    },
    onSuccess: async (saved) => {
      toast.success(
        mode === 'edit'
          ? `已保存「${saved.name}」的新版本`
          : `已创建 Skill「${saved.name}」`,
      );
      await qc.refetchQueries({ queryKey: ['skills'] });
      void qc.invalidateQueries({ queryKey: ['skill-detail', saved.id] });
      onSaved(saved.id);
      onOpenChange(false);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '保存 Skill 失败');
    },
  });

  const activeFile = files.find((f) => f.path === activePath) ?? files[0];
  const slugValid = SLUG_RE.test(slug.trim());

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="sm:max-w-2xl overflow-y-auto">
        <SheetHeader>
          <SheetTitle>{mode === 'edit' ? `编辑 Skill：${initialSkill?.name}` : '在线新建 Skill'}</SheetTitle>
          <SheetDescription>
            {mode === 'edit'
              ? 'Skill 版本不可变：保存后会基于新内容摘要生成一个新的版本，原有版本保持可追溯。'
              : '直接编写 SKILL.md 与附属文档，保存后即可授权给任意 Agent（Skills over MCP）或下发到设备。'}
          </SheetDescription>
        </SheetHeader>

        <div className="mt-4 flex flex-col gap-3.5">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="text-xs font-medium" htmlFor="skill-slug-input">
                Skill 标识（小写字母/数字/短横线）
              </label>
              <Input
                id="skill-slug-input"
                value={slug}
                onChange={(e) => {
                  const next = e.target.value.toLowerCase();
                  setSlug(next);
                  if (SLUG_RE.test(next.trim())) syncFrontmatter(next.trim(), description);
                }}
                placeholder="例如：sql-auditor"
                className="mt-1 h-8 font-mono text-xs"
              />
              {!slugValid ? (
                <p className="m-0 mt-1 text-[11px] text-destructive">
                  格式需匹配 ^[a-z0-9]+(?:-[a-z0-9]+)*$
                </p>
              ) : null}
            </div>
            <div>
              <label className="text-xs font-medium" htmlFor="skill-desc-input">
                简短描述（写入 frontmatter description）
              </label>
              <Input
                id="skill-desc-input"
                value={description}
                onChange={(e) => {
                  const next = e.target.value;
                  setDescription(next);
                  if (slugValid) syncFrontmatter(slug.trim(), next);
                }}
                placeholder="说明该 Skill 何时触发、做什么"
                className="mt-1 h-8 text-xs"
              />
            </div>
          </div>

          {/* File tabs + add file */}
          <div className="rounded-lg border bg-background/60 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b">
              <div className="flex flex-wrap gap-1.5">
                {files.map((f) => {
                  const isActive = f.path === activeFile?.path;
                  return (
                    <div
                      key={f.path}
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs ${
                        isActive
                          ? 'border-primary bg-primary/10 font-medium text-foreground'
                          : 'bg-background text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setActivePath(f.path)}
                        className="inline-flex items-center gap-1 font-mono text-[11px]"
                      >
                        <FileText size={12} aria-hidden="true" />
                        {f.path}
                      </button>
                      {f.path !== 'SKILL.md' ? (
                        <button
                          type="button"
                          aria-label={`移除文件 ${f.path}`}
                          onClick={() => removeExtraFile(f.path)}
                          className="ml-0.5 opacity-60 hover:text-destructive hover:opacity-100"
                        >
                          <Trash2 size={11} aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              <div className="flex items-center gap-1.5">
                <Input
                  value={newFilePath}
                  onChange={(e) => setNewFilePath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addExtraFile();
                    }
                  }}
                  placeholder="附属路径如 references/guide.md"
                  className="h-7 w-48 font-mono text-[11px]"
                />
                <Button type="button" size="sm" variant="outline" onClick={addExtraFile}>
                  <FilePlus2 size={13} aria-hidden="true" />
                  添加文件
                </Button>
              </div>
            </div>

            {activeFile ? (
              activeFile.isText ? (
                <div className="mt-2.5">
                  <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
                    <span className="font-mono">{activeFile.path}</span>
                    <span>{formatBytes(activeFile.byteLength)}</span>
                  </div>
                  <Textarea
                    rows={16}
                    spellCheck={false}
                    value={activeFile.text}
                    onChange={(e) => updateFileText(activeFile.path, e.target.value)}
                    className="[field-sizing:fixed] font-mono text-xs leading-relaxed"
                  />
                </div>
              ) : (
                <div className="mt-3 rounded-md border border-dashed p-5 text-center text-xs text-muted-foreground">
                  <Badge variant="secondary" className="mb-1.5">
                    二进制文件
                  </Badge>
                  <div>
                    <code>{activeFile.path}</code>（{formatBytes(activeFile.byteLength)}）保存新版本时将原样保留。
                  </div>
                </div>
              )
            ) : null}
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button
              type="button"
              disabled={saveMutation.isPending || !slugValid}
              onClick={() => saveMutation.mutate()}
            >
              <Save size={14} aria-hidden="true" />
              {saveMutation.isPending
                ? '保存中…'
                : mode === 'edit'
                  ? '保存为新版本'
                  : '创建 Skill'}
            </Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
