import { PageHeader } from '../../components/shared/PageHeader.js';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ScrollText } from 'lucide-react';
import { api, isForbidden } from '../../lib/api.js';
import {
  Action,
  Code,
  Empty,
  Field,
  Feedback,
  Forbidden,
  ListSkeleton,
  date,
} from '../../components/shared/Controls.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { Badge } from '../../components/ui/badge.js';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { toast } from '../../components/shared/Toast.js';
type Log = {
  id: string;
  at: string;
  level: string;
  event: string;
  code?: string;
  method?: string;
  route?: string;
  status?: number;
  durationMs?: number;
};

function formatLogDetail(log: Log): string | null {
  const endpoint = [log.method, log.route].filter(Boolean).join(' ');
  const parts = [
    endpoint,
    log.status !== undefined && log.status !== null ? `HTTP ${log.status}` : '',
    log.durationMs !== undefined && log.durationMs !== null ? `${log.durationMs} ms` : '',
    log.code ?? '',
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

export default function SystemLogsPage() {
  const [filters, setFilters] = useState({ from: '', before: '', level: '', event: '' });
  const [cursor, setCursor] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [latest, setLatest] = useState<Log | null>(null);
  const [streamError, setStreamError] = useState<Error | null>(null);
  const [preview, setPreview] = useState<{ count: number; token: string } | null>(null);
  const params = new URLSearchParams();
  for (const [key, raw] of Object.entries(filters)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if ((key === 'from' || key === 'before') && Number.isFinite(Date.parse(trimmed))) {
      params.set(key, new Date(trimmed).toISOString());
    } else {
      params.set(key, trimmed);
    }
  }
  const search = params.toString();
  const hasFilters = Boolean(search);
  const updateFilter = (key: keyof typeof filters, value: string) => {
    setFilters((prev) => ({ ...prev, [key]: value }));
    setCursor(null);
    setPreview(null);
  };
  const logs = useQuery({
    queryKey: ['system-logs', search, cursor],
    queryFn: ({ signal }) =>
      api<{ items: Log[]; nextCursor: string | null }>(
        `/admin/logs?${search}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        { signal },
      ),
  });
  useEffect(() => {
    if (!streaming) return;
    setStreamError(null);
    const source = new EventSource('/api/v1/admin/logs/stream');
    source.addEventListener('log', (event) => {
      try {
        setLatest(JSON.parse((event as MessageEvent<string>).data) as Log);
      } catch {
        setStreamError(new Error('收到无法解析的日志事件'));
      }
    });
    source.addEventListener('error', () => {
      source.close();
      setStreaming(false);
      setStreamError(new Error('日志流已断开或权限已撤销；可手动重新订阅'));
    });
    return () => source.close();
  }, [streaming]);
  if (isForbidden(logs.error)) return <Forbidden title="运行记录" />;
  return (
    <>
      <PageHeader
        title="运行记录"
        info="记录元数据与错误类别；默认永久保留，自动清理由部署配置显式启用。"
      />
      <Feedback error={logs.error ?? streamError} />
      <div className="form-grid">
        <Field label="开始时间">
          <Input
            type="datetime-local"
            value={filters.from}
            onChange={(e) => updateFilter('from', e.target.value)}
          />
        </Field>
        <Field label="结束时间">
          <Input
            type="datetime-local"
            value={filters.before}
            onChange={(e) => updateFilter('before', e.target.value)}
          />
        </Field>
        <Field label="日志级别">
          <SelectControl value={filters.level} onValueChange={(v) => updateFilter('level', v)}>
            <SelectItem value="">全部级别</SelectItem>
            <SelectItem value="info">info</SelectItem>
            <SelectItem value="warn">warn</SelectItem>
            <SelectItem value="error">error</SelectItem>
          </SelectControl>
        </Field>
        <Field label="事件类型">
          <Input
            value={filters.event}
            placeholder="例如：http_request / server_started"
            onChange={(e) => updateFilter('event', e.target.value)}
          />
        </Field>
      </div>
      <div className="my-4 flex flex-wrap items-center gap-3">
        <Button variant="outline" onClick={() => setStreaming(!streaming)}>
          {streaming ? '停止实时订阅' : '实时订阅'}
        </Button>
        {hasFilters ? (
          <Button
            variant="ghost"
            onClick={() => {
              setFilters({ from: '', before: '', level: '', event: '' });
              setCursor(null);
              setPreview(null);
            }}
          >
            清除筛选
          </Button>
        ) : null}
        <Action
          invalidate={false}
          action={async () =>
            setPreview(
              await api('/admin/logs/cleanup/preview', {
                method: 'POST',
                body: JSON.stringify(Object.fromEntries(new URLSearchParams(search))),
              }),
            )
          }
        >
          预览清理范围
        </Action>
        {preview ? (
          <>
            <span role="status" className="text-sm text-muted-foreground">
              将清理 {preview.count} 条日志
            </span>
            <Action
              danger
              confirmation={{
                title: `清理 ${preview.count} 条日志？`,
                description: '清理后无法恢复。',
                confirmLabel: '清理',
              }}
              action={async () => {
                await api('/admin/logs/cleanup', {
                  method: 'POST',
                  body: JSON.stringify({ token: preview.token }),
                });
                const count = preview.count;
                setPreview(null);
                setCursor(null);
                toast.success(`已清理 ${count} 条系统日志`);
              }}
            >
              执行清理
            </Action>
          </>
        ) : null}
      </div>
      {latest ? (
        <Card className="panel padded">
          <h2>最近收到的实时事件</h2>
          <Code value={latest} />
        </Card>
      ) : null}
      <Card className="panel">
        <div className="panel-heading">
          <h2>历史日志 · 每页 50 条</h2>
        </div>
        {logs.isPending ? <ListSkeleton /> : null}
        {logs.data?.items.length ? (
          logs.data.items.map((log) => {
            const detail = formatLogDetail(log);
            return (
              <div className="row" key={log.id}>
                <div className="min-w-0 grow space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant="outline"
                      className={
                        log.level === 'error'
                          ? 'border-destructive/40 text-destructive'
                          : log.level === 'warn'
                            ? 'border-warning/40 text-warning'
                            : undefined
                      }
                    >
                      {log.level}
                    </Badge>
                    <strong className="text-sm">{log.event}</strong>
                    <small className="text-muted-foreground">{date(log.at)}</small>
                  </div>
                  {detail ? <p className="break-all text-xs text-muted-foreground">{detail}</p> : null}
                </div>
              </div>
            );
          })
        ) : logs.isSuccess ? (
          <Empty
            icon={ScrollText}
            variant={hasFilters ? 'filtered' : 'default'}
            title={hasFilters ? '没有符合筛选条件的日志' : '暂无系统日志'}
          />
        ) : null}
      </Card>
      <div className="my-4 flex flex-wrap items-center gap-3">
        <Button variant="outline" disabled={!cursor} onClick={() => setCursor(null)}>
          返回第一页
        </Button>
        <Button
          variant="outline"
          disabled={!logs.data?.nextCursor}
          onClick={() => setCursor(logs.data!.nextCursor)}
        >
          下一页
        </Button>
      </div>
    </>
  );
}
