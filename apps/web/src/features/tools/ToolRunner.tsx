import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { InteractionPanel } from '../interactions/InteractionPanel.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { Code, Feedback, Field } from '../../components/shared/Controls.js';
import { Textarea } from '../../components/ui/textarea.js';
import { Input } from '../../components/ui/input.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { Hint } from '../../components/ui/tooltip.js';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Code2,
  Copy,
  History,
  LoaderCircle,
  Play,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Square,
  XCircle,
} from 'lucide-react';
import { api, json, type Tool } from '../../lib/api.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { toast } from '../../components/shared/Toast.js';
import {
  buildArgumentsFromForm,
  extractSchemaFields,
  generateSampleArguments,
  seedFormValues,
  ToolArgumentsForm,
} from './ToolArgumentsForm.js';

const AppHost = lazy(() =>
  import('../apps/AppHost.js').then((module) => ({ default: module.AppHost })),
);

type ContentBlock = {
  type?: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  resource?: { uri?: string; text?: string; mimeType?: string };
};

type RunSnapshot = {
  id: number;
  at: string;
  durationMs: number;
  ok: boolean;
  isToolError: boolean;
  args: Record<string, unknown>;
  result?: unknown;
  error?: string;
};

const SAFE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_SESSION_RUNS = 8;

function tryPrettyJson(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function PlaygroundResultView({ result }: { result: unknown }) {
  if (!result || typeof result !== 'object') {
    return <Code value={result} />;
  }
  const obj = result as {
    content?: ContentBlock[];
    structuredContent?: unknown;
    isError?: boolean;
    interactionId?: string;
    _meta?: Record<string, unknown>;
  };
  const blocks = Array.isArray(obj.content) ? obj.content : [];
  if (!blocks.length && obj.structuredContent === undefined) {
    return <Code value={result} />;
  }
  return (
    <div className="grid gap-3">
      {blocks.map((block, index) => {
        if (block.type === 'text' && typeof block.text === 'string') {
          const parsedJson = tryPrettyJson(block.text);
          if (parsedJson !== undefined) {
            return (
              <div key={index} className="rounded-lg border border-border/70 bg-muted/20 p-2.5">
                <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                  JSON 响应块 #{index + 1}
                </div>
                <Code value={parsedJson} />
              </div>
            );
          }
          return (
            <div key={index} className="rounded-lg border border-border/70 bg-muted/20 p-3">
              <pre className="m-0 max-h-96 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground">
                {block.text}
              </pre>
            </div>
          );
        }
        if (
          block.type === 'image' &&
          typeof block.data === 'string' &&
          block.mimeType &&
          SAFE_IMAGE_MIMES.has(block.mimeType.toLowerCase())
        ) {
          return (
            <div key={index} className="rounded-lg border border-border/70 bg-muted/20 p-3">
              <div className="mb-2 text-[11px] text-muted-foreground">
                图片响应（{block.mimeType}）
              </div>
              <img
                src={`data:${block.mimeType};base64,${block.data}`}
                alt={`工具返回图片 ${index + 1}`}
                className="max-h-80 max-w-full rounded border border-border/60 object-contain"
              />
            </div>
          );
        }
        if (block.type === 'resource' || block.type === 'resource_link') {
          const uri = block.resource?.uri ?? block.uri ?? '未知资源';
          const text = block.resource?.text;
          return (
            <div key={index} className="rounded-lg border border-border/70 bg-muted/20 p-3 text-xs">
              <div className="font-medium text-foreground">
                资源：<code>{uri}</code>
              </div>
              {text ? (
                <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded bg-background/70 p-2 font-mono text-xs">
                  {text}
                </pre>
              ) : null}
            </div>
          );
        }
        return <Code key={index} value={block} />;
      })}
      {obj.structuredContent !== undefined ? (
        <div className="rounded-lg border border-border/70 bg-muted/20 p-2.5">
          <div className="mb-1 text-[11px] font-medium text-muted-foreground">
            结构化输出（structuredContent）
          </div>
          <Code value={obj.structuredContent} />
        </div>
      ) : null}
    </div>
  );
}

export function ToolRunner({
  selected,
  profileId,
  location,
  identity,
}: {
  selected: Tool;
  profileId?: string;
  location: string;
  identity: string;
}) {
  const root = profileId ? `/profiles/${profileId}/agent` : '';
  const schemaFields = useMemo(
    () => extractSchemaFields(selected.definition.inputSchema),
    [selected.definition.inputSchema],
  );
  const [inputMode, setInputMode] = useState<'form' | 'json'>('form');
  const [formValues, setFormValues] = useState<Record<string, string | boolean>>(() =>
    seedFormValues(schemaFields),
  );
  const [rawArgs, setRawArgs] = useState(() => {
    const seeded = seedFormValues(schemaFields);
    try {
      return JSON.stringify(buildArgumentsFromForm(schemaFields, seeded), null, 2);
    } catch {
      return '{}';
    }
  });
  const [deadline, setDeadline] = useState('');
  const [result, setResult] = useState<unknown>();
  const [resultView, setResultView] = useState<'smart' | 'raw'>('smart');
  const [durationMs, setDurationMs] = useState<number | null>(null);
  const [runError, setRunError] = useState<Error | null>(null);
  const [running, setRunning] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedResult, setCopiedResult] = useState(false);
  const [runs, setRuns] = useState<RunSnapshot[]>([]);
  const nextRunId = useRef(1);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => controller.current?.abort(), []);

  const rawJsonStatus = useMemo(() => {
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { valid: false, message: '参数顶层必须是 JSON 对象（{ ... }）' };
      }
      return { valid: true, message: 'JSON 语法合法' };
    } catch {
      return { valid: false, message: 'JSON 语法无效，请检查括号与引号' };
    }
  }, [rawArgs]);

  const switchMode = (next: 'form' | 'json') => {
    if (next === inputMode) return;
    if (next === 'json') {
      try {
        const built = buildArgumentsFromForm(schemaFields, formValues);
        setRawArgs(JSON.stringify(built, null, 2));
      } catch {
        const partial: Record<string, unknown> = {};
        for (const field of schemaFields) {
          const v = formValues[field.name];
          if (field.type === 'boolean' && v === true) partial[field.name] = true;
          else if (typeof v === 'string' && v.trim() !== '') partial[field.name] = v;
        }
        setRawArgs(JSON.stringify(partial, null, 2));
      }
    } else {
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          setFormValues(seedFormValues(schemaFields, parsed as Record<string, unknown>));
        }
      } catch {
        // Keep previous form values if raw JSON is incomplete.
      }
    }
    setInputMode(next);
  };

  const applySample = () => {
    const sample = generateSampleArguments(schemaFields);
    setFormValues(seedFormValues(schemaFields, sample));
    setRawArgs(JSON.stringify(sample, null, 2));
    setRunError(null);
  };

  const resetInputs = () => {
    const seeded = seedFormValues(schemaFields);
    setFormValues(seeded);
    setRawArgs('{}');
    setDeadline('');
    setRunError(null);
  };

  const formatRawJson = () => {
    try {
      const parsed = JSON.parse(rawArgs);
      setRawArgs(JSON.stringify(parsed, null, 2));
    } catch {
      toast.error('当前 JSON 存在语法错误，无法格式化');
    }
  };

  async function executeTool() {
    if (running) return;
    setRunError(null);
    let parsedArgs: Record<string, unknown>;
    try {
      if (inputMode === 'form') {
        parsedArgs = buildArgumentsFromForm(schemaFields, formValues);
      } else {
        const parsed: unknown = JSON.parse(rawArgs);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('JSON 参数顶层必须是对象（例如 {}）');
        }
        parsedArgs = parsed as Record<string, unknown>;
      }
    } catch (err) {
      setRunError(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    controller.current = new AbortController();
    setRunning(true);
    const started = performance.now();
    try {
      const response = await api(`${root}/tools/${selected.id}/call`, {
        method: 'POST',
        body: json({
          arguments: parsedArgs,
          interactionDeadline: deadline ? new Date(deadline).toISOString() : undefined,
        }),
        signal: controller.current.signal,
      });
      const elapsed = Math.max(1, Math.round(performance.now() - started));
      const isToolErr = Boolean((response as { isError?: boolean } | null)?.isError);
      setResult(response);
      setDurationMs(elapsed);
      setRuns((prev) => [
        {
          id: nextRunId.current++,
          at: new Date().toLocaleTimeString(),
          durationMs: elapsed,
          ok: !isToolErr,
          isToolError: isToolErr,
          args: parsedArgs,
          result: response,
        },
        ...prev.slice(0, MAX_SESSION_RUNS - 1),
      ]);
    } catch (err) {
      const elapsed = Math.max(1, Math.round(performance.now() - started));
      const errorObj = err instanceof Error ? err : new Error(String(err));
      setRunError(errorObj);
      setDurationMs(elapsed);
      setRuns((prev) => [
        {
          id: nextRunId.current++,
          at: new Date().toLocaleTimeString(),
          durationMs: elapsed,
          ok: false,
          isToolError: false,
          args: parsedArgs,
          error: errorObj.message,
        },
        ...prev.slice(0, MAX_SESSION_RUNS - 1),
      ]);
    } finally {
      controller.current = null;
      setRunning(false);
    }
  }

  const resultMeta = (result as { _meta?: Record<string, unknown> } | undefined)?._meta;
  const appSession = resultMeta?.['platform/appSession'];
  const dlpRedacted = Boolean(
    resultMeta?.['platform/dlpRedacted'] ||
      (typeof resultMeta?.['platform/dlpRedactedCount'] === 'number' &&
        (resultMeta['platform/dlpRedactedCount'] as number) > 0),
  );
  const isToolError = Boolean((result as { isError?: boolean } | undefined)?.isError);
  const interactionId = (result as { interactionId?: string } | undefined)?.interactionId;

  return (
    <div
      className="grid gap-3"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          event.preventDefault();
          void executeTool();
        }
      }}
    >
      <div className="runner-title">
        <h2 className="truncate">{selected.name}</h2>
        <Hint content={copied ? '已复制' : `复制标识 ${selected.id}`}>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="复制工具标识"
            onClick={() =>
              void copyToClipboard(selected.id)
                .then(() => {
                  setCopied(true);
                  toast.success('工具标识已复制');
                  setTimeout(() => setCopied(false), 1500);
                })
                .catch(() => setCopied(false))
            }
          >
            {copied ? (
              <Check aria-hidden="true" className="copy-done" />
            ) : (
              <Copy aria-hidden="true" />
            )}
          </Button>
        </Hint>
        <Hint content="调用记录">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="查看此工具的调用记录"
            render={<Link to="/activity" search={{ profileId, toolId: selected.id }} />}
          >
            <History aria-hidden="true" />
          </Button>
        </Hint>
      </div>
      <p className="runner-meta">
        {location} · {identity}
      </p>
      {selected.unavailable ? (
        <p className="attention" role="status">
          <AlertTriangle size={16} aria-hidden="true" />
          <span className="grow">
            {selected.unavailable.message}。现在执行会失败并记入调用记录。
          </span>
        </p>
      ) : null}
      {selected.definition.description ? (
        <p className="m-0 text-sm text-muted-foreground">{selected.definition.description}</p>
      ) : null}
      <Disclosure title="查看 Schema 定义">
        <h3>参数结构</h3>
        <Code value={selected.definition.inputSchema} />
        <h3>完整定义</h3>
        <Code value={selected.definition} />
      </Disclosure>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="segmented" role="group" aria-label="参数填写方式">
          <Button
            type="button"
            size="sm"
            variant={inputMode === 'form' ? 'secondary' : 'ghost'}
            aria-pressed={inputMode === 'form'}
            onClick={() => switchMode('form')}
          >
            表单
          </Button>
          <Button
            type="button"
            size="sm"
            variant={inputMode === 'json' ? 'secondary' : 'ghost'}
            aria-pressed={inputMode === 'json'}
            onClick={() => switchMode('json')}
          >
            JSON
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {schemaFields.length > 0 ? (
            <Button type="button" size="xs" variant="outline" onClick={applySample}>
              <Sparkles size={12} aria-hidden="true" />
              填入示例
            </Button>
          ) : null}
          {inputMode === 'json' ? (
            <Button type="button" size="xs" variant="ghost" onClick={formatRawJson}>
              <Code2 size={12} aria-hidden="true" />
              格式化
            </Button>
          ) : null}
          <Button type="button" size="xs" variant="ghost" onClick={resetInputs}>
            <RotateCcw size={12} aria-hidden="true" />
            重置
          </Button>
        </div>
      </div>

      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void executeTool();
        }}
      >
        {inputMode === 'form' ? (
          <ToolArgumentsForm
            fields={schemaFields}
            values={formValues}
            onChange={(name, next) =>
              setFormValues((prev) => ({
                ...prev,
                [name]: next,
              }))
            }
          />
        ) : (
          <Field
            label="参数（JSON 对象）"
            hint={rawJsonStatus.valid ? '支持 Cmd/Ctrl + Enter 快速执行' : rawJsonStatus.message}
          >
            <Textarea
              name="args"
              value={rawArgs}
              onChange={(event) => setRawArgs(event.target.value)}
              rows={8}
              className="font-mono text-xs"
              required
            />
          </Field>
        )}
        <Disclosure keepMounted title="高级选项">
          <Field label="交互等待截止时间" hint="留空不限制等待用户补充信息的时间。">
            <Input
              name="deadline"
              type="datetime-local"
              value={deadline}
              onChange={(event) => setDeadline(event.target.value)}
            />
          </Field>
        </Disclosure>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            disabled={running || (inputMode === 'json' && !rawJsonStatus.valid)}
          >
            {running ? (
              <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
            ) : (
              <Play size={14} aria-hidden="true" />
            )}
            {running ? '正在执行…' : '试运行工具'}
          </Button>
          {running ? (
            <Button type="button" variant="outline" onClick={() => controller.current?.abort()}>
              <Square size={12} aria-hidden="true" />
              取消请求
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">快捷键：Cmd/Ctrl + Enter</span>
          )}
        </div>
      </form>

      <Feedback error={runError} />

      {result !== undefined ? (
        <div className="grid gap-2.5 border-t border-border/70 pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <strong className="text-sm">返回结果</strong>
              {isToolError ? (
                <Badge variant="destructive">
                  <XCircle size={12} aria-hidden="true" />
                  工具返回错误
                </Badge>
              ) : (
                <Badge variant="secondary">
                  <CheckCircle2 size={12} className="text-emerald-500" aria-hidden="true" />
                  执行成功
                </Badge>
              )}
              {durationMs !== null ? (
                <Badge variant="outline">
                  <Clock size={11} aria-hidden="true" />
                  {durationMs} ms
                </Badge>
              ) : null}
              {dlpRedacted ? (
                <Badge variant="outline" className="border-amber-500/40 text-amber-600 dark:text-amber-400">
                  <ShieldAlert size={11} aria-hidden="true" />
                  已触发 DLP 脱敏
                </Badge>
              ) : null}
            </div>
            <div className="flex items-center gap-1.5">
              <div className="segmented" role="group" aria-label="结果展示格式">
                <Button
                  type="button"
                  size="xs"
                  variant={resultView === 'smart' ? 'secondary' : 'ghost'}
                  onClick={() => setResultView('smart')}
                >
                  智能视图
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={resultView === 'raw' ? 'secondary' : 'ghost'}
                  onClick={() => setResultView('raw')}
                >
                  原始 JSON
                </Button>
              </div>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() =>
                  void copyToClipboard(JSON.stringify(result, null, 2))
                    .then(() => {
                      setCopiedResult(true);
                      toast.success('返回结果已复制');
                      setTimeout(() => setCopiedResult(false), 1500);
                    })
                    .catch(() => setCopiedResult(false))
                }
              >
                {copiedResult ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                {copiedResult ? '已复制' : '复制'}
              </Button>
            </div>
          </div>

          {resultView === 'smart' ? (
            <PlaygroundResultView result={result} />
          ) : (
            <Code value={result} />
          )}

          {interactionId ? <InteractionPanel id={interactionId} onResult={setResult} /> : null}
          {typeof appSession === 'string' ? (
            <Suspense fallback={<p>加载 App…</p>}>
              <AppHost key={appSession} sessionId={appSession} />
            </Suspense>
          ) : null}
        </div>
      ) : null}

      {runs.length > 0 ? (
        <Disclosure title={`本次调试记录（${runs.length}）`}>
          <div className="grid gap-1.5">
            {runs.map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  {item.ok ? (
                    <CheckCircle2 size={13} className="shrink-0 text-emerald-500" />
                  ) : (
                    <XCircle size={13} className="shrink-0 text-destructive" />
                  )}
                  <span className="text-muted-foreground">{item.at}</span>
                  <span>{item.durationMs} ms</span>
                  <code className="truncate text-[11px] text-muted-foreground">
                    {JSON.stringify(item.args)}
                  </code>
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setFormValues(seedFormValues(schemaFields, item.args));
                      setRawArgs(JSON.stringify(item.args, null, 2));
                      toast.success('已回填该次调试参数');
                    }}
                  >
                    回填参数
                  </Button>
                  {item.result !== undefined ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        setResult(item.result);
                        setDurationMs(item.durationMs);
                        setRunError(null);
                      }}
                    >
                      查看结果
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </Disclosure>
      ) : null}
    </div>
  );
}
