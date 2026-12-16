import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { MarketSource, MarketSourceKind } from '@platform/contracts';
import { ExternalLink, Globe, Plus, RotateCcw, Server, Trash2 } from 'lucide-react';
import { api, json } from '../../lib/api.js';
import { useMe } from '../../lib/me.js';
import { toast } from '../../components/shared/Toast.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { Input } from '../../components/ui/input.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { Feedback, Field } from '../../components/shared/Controls.js';
import { SheetDescription, SheetHeader, SheetTitle } from '../../components/ui/sheet.js';

function slugifyId(name: string, existing: readonly MarketSource[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'custom-market';
  if (!existing.some((item) => item.id === base)) return base;
  let suffix = 2;
  while (existing.some((item) => item.id === `${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

export function MarketSourcesDrawer({ sources }: { sources: readonly MarketSource[] }) {
  const queryClient = useQueryClient();
  const isAdmin = useMe().data?.role === 'admin';

  const [kind, setKind] = useState<MarketSourceKind>('github-marketplace');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const directories = sources.filter((item) => item.kind === 'directory');
  const searchable = sources.filter(
    (item) => item.kind === 'registry' || item.kind === 'github-marketplace',
  );

  const persist = async (next: MarketSource[], message: string) => {
    setSaving(true);
    setError(null);
    try {
      await api<MarketSource[]>('/market/sources', {
        method: 'PUT',
        body: json({ sources: next }),
      });
      await queryClient.invalidateQueries({ queryKey: ['market-sources'] });
      toast.success(message);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setSaving(false);
    }
  };

  const handleAdd = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    const trimmedDesc = description.trim();
    if (!trimmedName || !trimmedUrl) return;
    const nextItem: MarketSource = {
      id: slugifyId(trimmedName, sources),
      name: trimmedName,
      kind,
      url: trimmedUrl,
      ...(trimmedDesc ? { description: trimmedDesc } : {}),
    };
    await persist([...sources, nextItem], `已添加市场源「${trimmedName}」`);
    setName('');
    setUrl('');
    setDescription('');
  };

  const handleRemove = async (target: MarketSource) => {
    const next = sources.filter((item) => item.id !== target.id);
    await persist(next, `已移除「${target.name}」`);
  };

  const handleReset = async () => {
    setSaving(true);
    setError(null);
    try {
      await api<MarketSource[]>('/market/sources/reset', { method: 'POST' });
      await queryClient.invalidateQueries({ queryKey: ['market-sources'] });
      toast.success('已恢复默认市场源配置');
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      <SheetHeader>
        <SheetTitle>市场源与外部目录设置</SheetTitle>
        <SheetDescription>
          配置 Cursor 等外部 MCP 市场网页链接，或接入自建/镜像的 MCP Registry v0.1 在线 API 源。
        </SheetDescription>
      </SheetHeader>

      <Feedback error={error} />

      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="m-0 flex items-center gap-1.5 text-sm font-semibold">
            <Globe size={15} className="text-primary" aria-hidden="true" />
            外部 MCP 市场目录链接（{directories.length}）
          </h3>
        </div>
        <p className="m-0 text-xs text-muted-foreground">
          Cursor 市场、MCP.so 等站点以网页目录展示；打开浏览后复制「Add to Cursor」安装链接或
          mcp.json，即可回到市场页一键导入。
        </p>
        <div className="space-y-2">
          {directories.map((item) => (
            <div
              key={item.id}
              className="flex items-start justify-between gap-2 rounded-md border bg-background/60 p-2.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <a
                    href={item.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs font-semibold hover:underline"
                  >
                    {item.name}
                    <ExternalLink size={11} aria-hidden="true" />
                  </a>
                  {item.builtin ? <Badge variant="secondary">默认</Badge> : null}
                </div>
                <p className="m-0 mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                  {item.url}
                </p>
                {item.description ? (
                  <p className="m-0 mt-1 text-xs text-muted-foreground">{item.description}</p>
                ) : null}
              </div>
              {isAdmin ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={saving}
                  aria-label={`移除 ${item.name}`}
                  onClick={() => void handleRemove(item)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      </section>

      <section className="space-y-2.5 border-t pt-4">
        <h3 className="m-0 flex items-center gap-1.5 text-sm font-semibold">
          <Server size={15} className="text-primary" aria-hidden="true" />
          在线可搜索市场源（{searchable.length}）
        </h3>
        <p className="m-0 text-xs text-muted-foreground">
          支持官方/私有 MCP Registry v0.1 API，以及包含{' '}
          <code>.cursor-plugin/marketplace.json</code> 或{' '}
          <code>.claude-plugin/marketplace.json</code> 的 GitHub 插件仓库（如{' '}
          <code>github.com/cursor/plugins</code>）。
        </p>
        <div className="space-y-2">
          {searchable.map((item) => (
            <div
              key={item.id}
              className="flex items-start justify-between gap-2 rounded-md border bg-background/60 p-2.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs font-semibold">{item.name}</span>
                  <Badge variant="outline">
                    {item.kind === 'github-marketplace' ? 'GitHub 插件仓库' : 'Registry API'}
                  </Badge>
                  {item.builtin ? <Badge variant="secondary">默认</Badge> : null}
                </div>
                <p className="m-0 mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                  {item.url}
                </p>
                {item.description ? (
                  <p className="m-0 mt-1 text-xs text-muted-foreground">{item.description}</p>
                ) : null}
              </div>
              {isAdmin ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={saving || searchable.length <= 1}
                  title={
                    searchable.length <= 1
                      ? '至少保留一个在线可搜索市场源'
                      : `移除 ${item.name}`
                  }
                  aria-label={`移除 ${item.name}`}
                  onClick={() => void handleRemove(item)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      </section>

      {isAdmin ? (
        <section className="space-y-3 border-t pt-4">
          <h3 className="m-0 text-sm font-semibold">添加新市场源 / 外部链接</h3>
          <form onSubmit={(event) => void handleAdd(event)} className="space-y-3">
            <Field label="类型">
              <SelectControl
                value={kind}
                onValueChange={(value) => setKind(value as MarketSourceKind)}
              >
                <SelectItem value="github-marketplace">
                  GitHub 插件市场仓库（站内直连拉取，如 cursor/plugins）
                </SelectItem>
                <SelectItem value="registry">在线 Registry v0.1 API 源（支持站内搜索）</SelectItem>
                <SelectItem value="directory">外部市场网页链接（如 cursor.directory / Glama）</SelectItem>
              </SelectControl>
            </Field>
            <Field label="名称">
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={
                  kind === 'github-marketplace'
                    ? '例如：Cursor 官方插件库 / 团队插件仓库'
                    : kind === 'directory'
                      ? '例如：Cursor MCP 目录 / Glama'
                      : '例如：团队内网 MCP Registry'
                }
                required
              />
            </Field>
            <Field
              label="链接地址"
              hint={
                kind === 'github-marketplace'
                  ? '填写 GitHub 仓库地址（如 https://github.com/cursor/plugins）或 raw marketplace.json 地址。'
                  : kind === 'directory'
                    ? '填写完整的 https:// 网页地址。'
                    : '填写以 /v0.1/ 结尾的 MCP Registry API 根地址（仅管理员可配置）。'
              }
            >
              <Input
                type="url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder={
                  kind === 'github-marketplace'
                    ? 'https://github.com/cursor/plugins'
                    : kind === 'directory'
                      ? 'https://cursor.directory/mcp'
                      : 'https://registry.example.com/v0.1/'
                }
                required
              />
            </Field>
            <Field label="备注说明（可选）">
              <Input
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="简短说明这个市场的用途或特色"
              />
            </Field>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <Button type="submit" disabled={saving}>
                <Plus size={14} aria-hidden="true" />
                {saving ? '保存中…' : '添加到市场'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => void handleReset()}
              >
                <RotateCcw size={13} aria-hidden="true" />
                恢复默认源
              </Button>
            </div>
          </form>
        </section>
      ) : (
        <p className="border-t pt-3 text-xs text-muted-foreground">
          市场源配置由平台管理员统一管理；你可以直接点击上方市场链接浏览，并用「从 Cursor 链接导入」安装所需服务。
        </p>
      )}
    </div>
  );
}
