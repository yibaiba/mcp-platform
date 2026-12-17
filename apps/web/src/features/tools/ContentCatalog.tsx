import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Clock, Copy, Play, Square } from 'lucide-react';
import { api, json, type Connection, type ContentEntry } from '../../lib/api.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { toast } from '../../components/shared/Toast.js';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { Input } from '../../components/ui/input.js';
import {
  Code,
  Empty,
  Feedback,
  Field,
  ListSkeleton,
  value,
} from '../../components/shared/Controls.js';
import { Disclosure } from '../../components/shared/Disclosure.js';

type ContentKindFilter = 'all' | 'prompt' | 'resource' | 'template';

export function ContentCatalog({
  connectionNames,
  connections = [],
  profileId,
  connectionId,
  deviceId,
  q,
  onClearFilters,
  onCountChange,
}: {
  connectionNames: Map<string, string>;
  connections?: readonly Connection[];
  profileId?: string;
  connectionId?: string;
  deviceId?: string;
  q?: string;
  onClearFilters?: () => void;
  onCountChange?: (counts: { filtered: number; total: number; pending: boolean; error: boolean }) => void;
}) {
  const catalog = useQuery({
    queryKey: ['catalog', profileId],
    queryFn: async () =>
      profileId
        ? (await api<{ content: ContentEntry[] }>(`/profiles/${profileId}/agent/catalog`)).content
        : api<ContentEntry[]>('/catalog'),
  });
  const [kindFilter, setKindFilter] = useState<ContentKindFilter>('all');
  const [selectedId, setSelectedId] = useState<string>();
  const [result, setResult] = useState<unknown>();
  const [durationMs, setDurationMs] = useState<number>();
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<Error | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const connectionById = new Map(connections.map((item) => [item.id, item]));
  const query = (q ?? '').trim().toLocaleLowerCase();
  const totalCount = catalog.data?.length ?? 0;
  const filtered = (catalog.data ?? []).filter((entry) => {
    if (kindFilter !== 'all' && entry.kind !== kindFilter) return false;
    if (connectionId && entry.connectionId !== connectionId) return false;
    if (deviceId) {
      const conn = connectionById.get(entry.connectionId);
      if (deviceId === 'platform') {
        if (!conn || conn.deviceId) return false;
      } else if (conn?.deviceId !== deviceId) {
        return false;
      }
    }
    if (!query) return true;
    return [
      entry.name,
      entry.locator,
      entry.definition.description,
      connectionNames.get(entry.connectionId),
    ]
      .filter(Boolean)
      .join(' ')
      .toLocaleLowerCase()
      .includes(query);
  });

  const selected = filtered.find((entry) => entry.id === selectedId);
  const hasFilters = Boolean(connectionId || deviceId || query || kindFilter !== 'all');

  useEffect(() => {
    onCountChange?.({
      filtered: filtered.length,
      total: totalCount,
      pending: catalog.isPending,
      error: catalog.isError,
    });
  }, [filtered.length, totalCount, catalog.isPending, catalog.isError, onCountChange]);

  useEffect(() => () => abortRef.current?.abort(), []);

  function cancelRun() {
    abortRef.current?.abort();
    abortRef.current = null;
    setRunning(false);
  }

  async function runEntry(entry: ContentEntry, data: FormData) {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setRunError(null);
    const startedAt = performance.now();
    try {
      const path =
        entry.kind === 'prompt'
          ? `${profileId ? `/profiles/${profileId}/agent` : '/catalog'}/prompts/${entry.id}/get`
          : profileId
            ? `/profiles/${profileId}/agent/resources/read`
            : '/catalog/resources/read';
      const body =
        entry.kind === 'prompt'
          ? {
              arguments: Object.fromEntries(
                (entry.definition.arguments ?? [])
                  .map((argument) => [argument.name, value(data, `arg:${argument.name}`)])
                  .filter(([, input]) => input !== ''),
              ),
            }
          : { uri: value(data, 'uri') };
      const response = await api(path, {
        method: 'POST',
        body: json(body),
        signal: controller.signal,
      });
      setResult(response);
      setDurationMs(Math.max(1, Math.round(performance.now() - startedAt)));
    } catch (error) {
      if ((error as { name?: string })?.name !== 'AbortError') {
        setRunError(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setRunning(false);
      }
    }
  }

  return (
    <section className="space-y-4" aria-label="提示词与资源">
      <Feedback error={catalog.error} />
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="类型筛选">
        {(
          [
            ['all', '全部'],
            ['prompt', 'Prompt'],
            ['resource', 'Resource'],
            ['template', '资源模板'],
          ] as const
        ).map(([id, label]) => (
          <Button
            key={id}
            size="xs"
            variant={kindFilter === id ? 'secondary' : 'ghost'}
            aria-pressed={kindFilter === id}
            onClick={() => setKindFilter(id)}
          >
            {label}
          </Button>
        ))}
      </div>
      <div className="tool-layout">
        <Card className="panel">
          {catalog.isPending ? (
            <ListSkeleton />
          ) : filtered.length ? (
            filtered.map((entry) => (
              <Button
                key={entry.id}
                className={`tool-option ${selected?.id === entry.id ? 'selected' : ''}`}
                aria-pressed={selected?.id === entry.id}
                onClick={() => {
                  cancelRun();
                  setSelectedId(entry.id);
                  setResult(undefined);
                  setDurationMs(undefined);
                  setRunError(null);
                }}
              >
                <strong>{entry.name}</strong>
                <small>
                  {entry.kind === 'prompt'
                    ? 'Prompt'
                    : entry.kind === 'resource'
                      ? 'Resource'
                      : '资源模板'}{' '}
                  · {connectionNames.get(entry.connectionId) ?? '未知连接'}
                </small>
                <p>{entry.definition.description ?? entry.locator}</p>
              </Button>
            ))
          ) : catalog.isSuccess ? (
            <Empty
              variant={hasFilters && catalog.data.length ? 'filtered' : 'default'}
              title={
                hasFilters && catalog.data.length
                  ? '当前筛选条件下没有匹配的提示词或资源'
                  : '没有可用的提示词或资源'
              }
              action={
                hasFilters && catalog.data.length ? (
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setKindFilter('all');
                      onClearFilters?.();
                    }}
                  >
                    清除筛选
                  </Button>
                ) : undefined
              }
            />
          ) : null}
        </Card>
        <Card className="panel padded">
          {selected ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="m-0">{selected.name}</h3>
                <Badge variant="outline">
                  {selected.kind === 'prompt'
                    ? 'Prompt'
                    : selected.kind === 'resource'
                      ? 'Resource'
                      : '资源模板'}
                </Badge>
              </div>
              <Disclosure title="完整定义">
                <Code value={selected.definition} />
              </Disclosure>
              <form
                key={selected.id}
                className="grid gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void runEntry(selected, new FormData(event.currentTarget));
                }}
              >
                {selected.kind === 'prompt' ? (
                  selected.definition.arguments?.map((argument) => (
                    <Field key={argument.name} label={argument.name} hint={argument.description}>
                      <Input name={`arg:${argument.name}`} required={argument.required} />
                    </Field>
                  ))
                ) : (
                  <Field
                    label="资源 URI"
                    hint={
                      selected.kind === 'template' ? '将模板变量替换为实际值后读取。' : undefined
                    }
                  >
                    <Input
                      name="uri"
                      required
                      defaultValue={`mcp-platform://${selected.connectionId}/${selected.locator}`}
                    />
                  </Field>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" disabled={running}>
                    <Play size={14} aria-hidden="true" />
                    {running
                      ? '执行中…'
                      : selected.kind === 'prompt'
                        ? '获取 Prompt'
                        : '读取 Resource'}
                  </Button>
                  {running ? (
                    <Button type="button" variant="outline" onClick={cancelRun}>
                      <Square size={13} aria-hidden="true" />
                      中止
                    </Button>
                  ) : null}
                </div>
              </form>
              <Feedback error={runError} />
              {result !== undefined ? (
                <div className="space-y-2 border-t border-border pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <h3 className="m-0 text-sm font-medium">返回结果</h3>
                      {durationMs !== undefined ? (
                        <Badge variant="secondary" className="gap-1 font-mono text-[11px]">
                          <Clock size={11} aria-hidden="true" />
                          {durationMs} ms
                        </Badge>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={async () => {
                        const text =
                          typeof result === 'string' ? result : JSON.stringify(result, null, 2);
                        try {
                          await copyToClipboard(text);
                          toast.success('已复制返回结果');
                        } catch {
                          toast.error('复制失败');
                        }
                      }}
                    >
                      <Copy size={12} aria-hidden="true" />
                      复制结果
                    </Button>
                  </div>
                  <Code value={result} />
                </div>
              ) : null}
            </div>
          ) : (
            <Empty
              title={
                selectedId ? '所选条目不在当前筛选范围内' : '选择左侧 Prompt、Resource 或资源模板'
              }
            />
          )}
        </Card>
      </div>
    </section>
  );
}
