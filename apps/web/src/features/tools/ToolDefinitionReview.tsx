import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ShieldAlert } from 'lucide-react';
import { api, type PendingToolReview } from '../../lib/api.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '../../components/ui/sheet.js';
import { Action, Feedback } from '../../components/shared/Controls.js';
import { toast } from '../../components/shared/Toast.js';

const FIELD_LABELS: Record<PendingToolReview['diff'][number]['field'], string> = {
  title: '显示标题 (title)',
  description: '工具说明 (description)',
  inputSchema: '输入参数定义 (inputSchema)',
  outputSchema: '输出结构定义 (outputSchema)',
  annotations: '安全注解 (annotations)',
};

function formatDiffValue(value: unknown): string {
  if (value === null || value === undefined) return '（无）';
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}

/** Surfaces upstream tool definition drift (Rug-Pull protection) with field-level Before/After diff and explicit approval. */
export function ToolDefinitionReview() {
  const [open, setOpen] = useState(false);
  const reviews = useQuery({
    queryKey: ['pending-tool-reviews'],
    queryFn: () => api<PendingToolReview[]>('/tools/pending-reviews'),
  });

  if (reviews.isError) return <Feedback error={reviews.error} />;
  const items = reviews.data ?? [];
  if (!items.length) return null;

  const blockedCount = items.filter((item) => item.pinToolDefinitions).length;

  return (
    <>
      <div className="attention" role="alert">
        <ShieldAlert size={16} aria-hidden="true" />
        <div className="grow">
          <strong>
            检测到 {items.length} 个工具的上游定义发生变更
            {blockedCount ? `（其中 ${blockedCount} 个已锁定并暂停调用）` : ''}
          </strong>
          <p>请核对上游修改的描述、参数或安全注解，确认无风险后再放行。</p>
        </div>
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          复核变更
        </Button>
      </div>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent size="wide">
          <SheetHeader>
            <SheetTitle>工具定义变更复核（防 Rug-Pull）</SheetTitle>
            <SheetDescription>
              上游刷新目录时检测到定义与上次确认的摘要不一致。确认放行仅更新基线，不会自动触发工具调用。
            </SheetDescription>
          </SheetHeader>
          <div className="mt-4 space-y-4">
            {items.map((item) => (
              <section key={item.id} className="rounded-lg border p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <strong className="text-sm">{item.name}</strong>
                    <p className="m-0 text-xs text-muted-foreground">
                      连接：{item.connectionName} · 变更时间：
                      {new Date(item.definitionChangedAt).toLocaleString()}
                    </p>
                  </div>
                  <Badge variant={item.pinToolDefinitions ? 'destructive' : 'secondary'}>
                    {item.pinToolDefinitions ? '已锁定拦截' : '仅提示'}
                  </Badge>
                </div>

                {item.diff.length ? (
                  <div className="space-y-3">
                    {item.diff.map((entry) => (
                      <div key={entry.field} className="space-y-1">
                        <div className="text-xs font-medium">{FIELD_LABELS[entry.field]}</div>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <div className="rounded border bg-muted/40 p-2">
                            <div className="text-[11px] text-muted-foreground">
                              变更前（已确认）
                            </div>
                            <pre className="mt-1 whitespace-pre-wrap break-words text-xs">
                              {formatDiffValue(entry.before)}
                            </pre>
                          </div>
                          <div className="rounded border border-amber-500/40 bg-amber-500/5 p-2">
                            <div className="text-[11px] text-muted-foreground">
                              变更后（当前上游）
                            </div>
                            <pre className="mt-1 whitespace-pre-wrap break-words text-xs">
                              {formatDiffValue(entry.after)}
                            </pre>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="m-0 text-xs text-muted-foreground">
                    工具定义摘要已变化（新摘要 {item.definitionHash.slice(0, 12)}）。
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Action
                    invalidate={[
                      ['pending-tool-reviews'],
                      ['tools'],
                      ['connections'],
                      ['context-footprint'],
                    ]}
                    action={async () => {
                      await api(`/tools/${item.id}/approve-definition`, { method: 'POST' });
                      toast.success(`已确认「${item.name}」的新定义并放行`);
                      if (items.length <= 1) setOpen(false);
                    }}
                  >
                    确认新定义并放行
                  </Action>
                  <Action
                    danger
                    confirmation={{
                      title: `立即停止连接「${item.connectionName}」？`,
                      description:
                        '怀疑上游存在恶意篡改时可立即停止该连接，中断其会话并阻止所有后续调用。',
                      confirmLabel: '停止连接',
                    }}
                    invalidate={[['connections'], ['tools'], ['pending-tool-reviews']]}
                    action={async () => {
                      await api(`/connections/${item.connectionId}/stop`, { method: 'POST' });
                      toast.success(`已停止连接「${item.connectionName}」`);
                    }}
                  >
                    停止此连接
                  </Action>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setOpen(false)}
                    render={<Link to="/connections" hash={`connection-${item.connectionId}`} />}
                  >
                    前往连接处理
                  </Button>
                </div>
              </section>
            ))}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
