import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { parseCursorMcpInput, type ImportPreview } from '@platform/contracts';
import {
  AlertTriangle,
  CheckCircle2,
  FileJson,
  LoaderCircle,
  Sparkles,
  Upload,
  Wrench,
  XCircle,
} from 'lucide-react';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { CheckChoice } from '../../components/shared/CheckChoice.js';
import { SelectItem } from '../../components/ui/select.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { Textarea } from '../../components/ui/textarea.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { Code, Feedback, Field } from '../../components/shared/Controls.js';
import { toast } from '../../components/shared/Toast.js';
import { api, json, type Device } from '../../lib/api.js';
import { useMe } from '../../lib/me.js';

const SAMPLE_MCP_JSON = JSON.stringify(
  {
    mcpServers: {
      'context7-docs': {
        type: 'streamable-http',
        url: 'https://mcp.context7.com/mcp',
      },
      'local-filesystem': {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace'],
      },
    },
  },
  null,
  2,
);

type ImportOutcomeItem = {
  id: string;
  name: string;
  status: 'created' | 'connecting' | 'connected' | 'connect_failed';
  toolCount?: number;
  error?: string;
};

function parseImportSource(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('请粘贴 mcp.json 内容、上传 JSON 文件，或输入 Cursor 安装链接');
  }
  if (
    /^cursor:\/\//i.test(trimmed) ||
    /^https?:\/\/[^/\s]*cursor\.com\/.*install-mcp/i.test(trimmed)
  ) {
    const servers = parseCursorMcpInput(trimmed);
    return {
      mcpServers: Object.fromEntries(
        servers.map((srv) => [
          srv.name,
          srv.transport === 'stdio'
            ? {
                type: 'stdio',
                command: srv.command,
                args: srv.args,
                env: srv.env,
                ...(srv.cwd ? { cwd: srv.cwd } : {}),
              }
            : {
                type: srv.transport,
                url: srv.url,
                headers: srv.headers,
              },
        ]),
      ),
    };
  }
  const parsed: unknown = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('配置必须是包含 mcpServers / servers 的 JSON 对象，或 Cursor 安装链接');
  }
  return parsed as Record<string, unknown>;
}

function transportLabel(config: unknown) {
  const rec = (config && typeof config === 'object' ? config : {}) as Record<string, unknown>;
  const transport = String(rec.transport ?? '');
  if (transport === 'http') return 'Streamable HTTP';
  if (transport === 'sse') return 'Legacy SSE';
  if (transport === 'stdio') return 'Stdio';
  return transport || '未知传输';
}

function targetSummary(config: unknown, devices: Device[]) {
  const rec = (config && typeof config === 'object' ? config : {}) as Record<string, unknown>;
  if (rec.adapter === 'device') {
    const dev = devices.find((d) => d.id === rec.deviceId);
    return dev ? `设备：${dev.name}` : '待选择运行设备';
  }
  if (rec.transport === 'stdio') return '平台服务器（Host Stdio）';
  return typeof rec.url === 'string' ? rec.url : '平台服务器';
}

export function ImportPanel({
  devices,
  defaultOpen = false,
  onImported,
}: {
  devices: Device[];
  defaultOpen?: boolean;
  onImported?: (count: number) => void;
}) {
  const me = useMe();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [rawText, setRawText] = useState('');
  const [targetValue, setTargetValue] = useState('');
  const [autoDiscover, setAutoDiscover] = useState(true);
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [review, setReview] = useState<{
    baseInput: Record<string, unknown>;
    preview: ImportPreview[];
  }>();
  const [selectedNames, setSelectedNames] = useState<Set<string>>(new Set());
  const [outcomes, setOutcomes] = useState<ImportOutcomeItem[]>();

  const activeDevices = devices.filter((device) => !device.revoked);
  const allowDirectStdio = Boolean(me.data?.hostStdio);

  async function runPreview(overrideText?: string, overrideTarget?: string) {
    setError(null);
    setOutcomes(undefined);
    setPreviewing(true);
    try {
      const parsed = parseImportSource(overrideText ?? rawText);
      const chosen = overrideTarget ?? targetValue;
      const baseInput: Record<string, unknown> = {
        ...parsed,
        ...(chosen === '__direct__'
          ? { stdioTarget: 'direct' }
          : chosen
            ? { deviceId: chosen }
            : {}),
      };
      const preview = await api<ImportPreview[]>('/import/preview', {
        method: 'POST',
        body: json(baseInput),
      });
      setReview({ baseInput, preview });
      // Pre-select all valid, non-conflicting, enabled servers cleanly
      const defaults = new Set(
        preview
          .filter((row) => !row.errors.length && !row.conflict && !row.disabled)
          .map((row) => row.name),
      );
      // If everything valid is only conflicting, still allow user to inspect/select manually
      setSelectedNames(defaults);
    } catch (err) {
      setReview(undefined);
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setPreviewing(false);
    }
  }

  async function handleApply() {
    if (!review) return;
    const names = review.preview
      .filter((row) => selectedNames.has(row.name) && !row.errors.length)
      .map((row) => row.name);
    if (!names.length) {
      setError(new Error('请至少勾选 1 个无错误的服务后再导入'));
      return;
    }
    setError(null);
    setApplying(true);
    try {
      const created = await api<{ id: string }[]>('/import/apply', {
        method: 'POST',
        body: json({ ...review.baseInput, selectedNames: names }),
      });
      const initial: ImportOutcomeItem[] = created.map((item, idx) => ({
        id: item.id,
        name: names[idx] ?? item.id,
        status: autoDiscover ? 'connecting' : 'created',
      }));
      setOutcomes(initial);
      setReview(undefined);
      await queryClient.invalidateQueries({ queryKey: ['connections'] });
      await queryClient.invalidateQueries({ queryKey: ['tools'] });

      if (autoDiscover && created.length) {
        const settled = await Promise.all(
          initial.map(async (entry): Promise<ImportOutcomeItem> => {
            try {
              const tools = await api<unknown[]>(`/connections/${entry.id}/discover`, {
                method: 'POST',
              });
              return {
                ...entry,
                status: 'connected',
                toolCount: Array.isArray(tools) ? tools.length : 0,
              };
            } catch (discoverErr) {
              return {
                ...entry,
                status: 'connect_failed',
                error:
                  discoverErr instanceof Error ? discoverErr.message : '自动连接失败，可稍后手动连接',
              };
            }
          }),
        );
        setOutcomes(settled);
        await queryClient.invalidateQueries({ queryKey: ['connections'] });
        await queryClient.invalidateQueries({ queryKey: ['tools'] });
        const okCount = settled.filter((s) => s.status === 'connected').length;
        toast.success(`已导入 ${created.length} 个连接（${okCount} 个已自动连上）`);
      } else {
        toast.success(`已导入 ${created.length} 个连接`);
      }
      onImported?.(created.length);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setApplying(false);
    }
  }

  async function handleFileUpload(file: File | undefined) {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      setError(new Error('JSON 文件过大（上限 2 MiB）'));
      return;
    }
    try {
      const text = await file.text();
      setRawText(text);
      await runPreview(text);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    }
  }

  const validRows = review?.preview.filter((row) => !row.errors.length) ?? [];
  const selectedValidCount = validRows.filter((row) => selectedNames.has(row.name)).length;

  return (
    <Disclosure defaultOpen={defaultOpen} title="批量导入 mcp.json / Cursor 配置" className="panel padded">
      <div className="grid gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          <div className="flex items-start gap-1.5 leading-relaxed">
            <FileJson size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>
              兼容 Claude Desktop / Cursor / MCPHub（<code>mcpServers</code>）、VS Code（
              <code>servers</code>）、Windsurf（<code>serverUrl</code>）与{' '}
              <code>cursor://</code> 链接
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(event) => {
                void handleFileUpload(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={12} aria-hidden="true" />
              上传 .json 文件
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                setRawText(SAMPLE_MCP_JSON);
                setReview(undefined);
                setOutcomes(undefined);
                setError(null);
              }}
            >
              <Sparkles size={12} aria-hidden="true" />
              填入示例
            </Button>
          </div>
        </div>

        <Field
          label="粘贴 mcp.json / mcp_settings.json 或 Cursor 安装链接"
          hint="支持一次粘贴多个服务；预览阶段可逐条勾选要导入的项目，OAuth 凭证不会自动迁移。"
        >
          <Textarea
            name="config"
            rows={8}
            value={rawText}
            placeholder={'{\n  "mcpServers": {\n    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] },\n    "docs": { "url": "https://mcp.example.com/mcp" }\n  }\n}'}
            onChange={(event) => {
              setRawText(event.target.value);
              setReview(undefined);
              setError(null);
            }}
          />
        </Field>

        <Field
          label="Stdio 本地命令的默认运行位置"
          hint="仅影响 stdio 类型服务；HTTP/SSE 远端服务会自动直连平台。"
        >
          <SelectControl
            value={targetValue}
            onValueChange={(next) => {
              setTargetValue(next);
              setReview(undefined);
            }}
          >
            <SelectItem value="">使用 JSON 中的 deviceId（或仅导入 HTTP/SSE）</SelectItem>
            {allowDirectStdio ? (
              <SelectItem value="__direct__">平台服务器直接运行（Host Stdio · 管理员）</SelectItem>
            ) : null}
            {activeDevices.map((device) => (
              <SelectItem key={device.id} value={device.id}>
                设备：{device.name}
                {device.online ? '（在线）' : '（离线）'}
              </SelectItem>
            ))}
          </SelectControl>
        </Field>

        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            disabled={previewing || !rawText.trim()}
            onClick={() => void runPreview()}
          >
            {previewing ? (
              <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
            ) : null}
            {previewing ? '正在解析与校验…' : '解析并预览'}
          </Button>
          <CheckChoice
            name="autoDiscover"
            value="true"
            checked={autoDiscover}
            onCheckedChange={(checked) => setAutoDiscover(Boolean(checked))}
          >
            导入后自动连接并发现工具
          </CheckChoice>
        </div>

        <Feedback error={error} />

        {review ? (
          <div className="grid gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
              <div className="text-sm font-medium">
                解析出 {review.preview.length} 个服务（有效 {validRows.length} 个，已选{' '}
                {selectedValidCount} 个）
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setSelectedNames(new Set(validRows.map((r) => r.name)))}
                >
                  全选有效项
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setSelectedNames(new Set())}
                >
                  清空勾选
                </Button>
              </div>
            </div>

            {review.preview.map((row) => {
              const hasErrors = row.errors.length > 0;
              const checked = !hasErrors && selectedNames.has(row.name);
              return (
                <div
                  key={row.name}
                  className={`rounded-lg border p-3 ${
                    hasErrors
                      ? 'border-destructive/40 bg-destructive/5'
                      : checked
                        ? 'border-primary/40 bg-card'
                        : 'border-border/70 bg-muted/20 opacity-80'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <CheckChoice
                        name={`pick_${row.name}`}
                        value={row.name}
                        checked={checked}
                        disabled={hasErrors}
                        onCheckedChange={(next) =>
                          setSelectedNames((prev) => {
                            const copy = new Set(prev);
                            if (next) copy.add(row.name);
                            else copy.delete(row.name);
                            return copy;
                          })
                        }
                      >
                        <span className="font-medium">{row.name}</span>
                      </CheckChoice>
                      <Badge variant="outline">{transportLabel(row.config)}</Badge>
                      {row.conflict ? <Badge variant="secondary">同名已存在</Badge> : null}
                      {row.disabled ? <Badge variant="secondary">原配置已禁用</Badge> : null}
                    </div>
                    <span className="truncate text-xs text-muted-foreground">
                      {targetSummary(row.config, activeDevices)}
                    </span>
                  </div>

                  {row.errors.length ? (
                    <div className="mt-2 space-y-1">
                      {row.errors.map((message) => (
                        <p
                          className="m-0 flex items-center gap-1.5 text-xs text-destructive"
                          role="alert"
                          key={message}
                        >
                          <XCircle size={13} aria-hidden="true" />
                          <span>{message}</span>
                        </p>
                      ))}
                    </div>
                  ) : null}

                  {row.warnings.length ? (
                    <div className="mt-2 space-y-1">
                      {row.warnings.map((warning) => (
                        <p
                          key={`${warning.field}:${warning.message}`}
                          className="m-0 flex items-center gap-1.5 text-xs text-amber-600 dark:text-amber-400"
                        >
                          <AlertTriangle size={12} aria-hidden="true" />
                          <span>{warning.message}</span>
                        </p>
                      ))}
                    </div>
                  ) : null}

                  <div className="mt-2">
                    <Disclosure title="查看映射后的连接配置">
                      <Code value={row.config} />
                    </Disclosure>
                  </div>
                </div>
              );
            })}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                disabled={applying || selectedValidCount === 0}
                onClick={() => void handleApply()}
              >
                {applying ? (
                  <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                ) : null}
                {applying
                  ? '正在批量导入…'
                  : `一键导入已选的 ${selectedValidCount} 个连接`}
              </Button>
              {validRows.length === 0 ? (
                <span className="text-xs text-muted-foreground">
                  请先修正上述错误（例如为 stdio 服务选择运行设备），再重新解析预览。
                </span>
              ) : null}
            </div>
          </div>
        ) : null}

        {outcomes?.length ? (
          <div className="grid gap-2 rounded-lg border border-border/70 bg-muted/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-sm">导入结果（{outcomes.length} 项）</strong>
              <Button size="xs" variant="outline" render={<Link to="/tools" />}>
                <Wrench size={12} aria-hidden="true" />
                去在线调试工具
              </Button>
            </div>
            {outcomes.map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/50 bg-background px-2.5 py-2 text-xs"
              >
                <div className="flex items-center gap-2">
                  {item.status === 'connecting' ? (
                    <LoaderCircle size={14} className="animate-spin text-muted-foreground" />
                  ) : item.status === 'connect_failed' ? (
                    <AlertTriangle size={14} className="text-amber-500" />
                  ) : (
                    <CheckCircle2 size={14} className="text-emerald-500" />
                  )}
                  <span className="font-medium">{item.name}</span>
                </div>
                <div className="flex items-center gap-2">
                  {item.status === 'connecting' ? (
                    <span className="text-muted-foreground">正在发现工具…</span>
                  ) : item.status === 'connected' ? (
                    <>
                      <span className="text-emerald-600 dark:text-emerald-400">
                        已连接 · 发现 {item.toolCount ?? 0} 个工具
                      </span>
                      <Button
                        size="xs"
                        variant="ghost"
                        render={<Link to="/tools" search={{ connectionId: item.id }} />}
                      >
                        调试
                      </Button>
                    </>
                  ) : item.status === 'connect_failed' ? (
                    <span className="text-amber-600 dark:text-amber-400">
                      已创建，连接未成功：{item.error}
                    </span>
                  ) : (
                    <span className="text-emerald-600 dark:text-emerald-400">已创建（待连接）</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </Disclosure>
  );
}
