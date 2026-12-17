import { useQuery } from '@tanstack/react-query';
import { Copy, Download, Info } from 'lucide-react';
import { api } from '../../lib/api.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { toast } from '../../components/shared/Toast.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog.js';
import { Code, Empty, Feedback, ListSkeleton } from '../../components/shared/Controls.js';

type McpJsonExportPayload = {
  mcpServers: Record<string, Record<string, unknown>>;
  exportedCount: number;
  skipped: { name: string; reason: string }[];
  notes: string[];
};

export function ExportMcpJsonDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const exported = useQuery({
    queryKey: ['connections-export-mcp-json'],
    queryFn: () => api<McpJsonExportPayload>('/import/export-mcp-json'),
    enabled: open,
    staleTime: 0,
  });

  const formattedJson = exported.data
    ? JSON.stringify({ mcpServers: exported.data.mcpServers }, null, 2)
    : '';

  async function handleCopy() {
    if (!formattedJson) return;
    try {
      await copyToClipboard(formattedJson);
      toast.success('已复制 mcp.json 到剪贴板');
    } catch {
      toast.error('复制失败');
    }
  }

  function handleDownload() {
    if (!formattedJson) return;
    const blob = new Blob([`${formattedJson}\n`], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'mcp.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast.success('已下载 mcp.json');
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>导出标准 mcp.json</DialogTitle>
          <DialogDescription>
            导出兼容 Claude Desktop / Cursor / Windsurf / MCPHub 的脱敏 <code>mcpServers</code>{' '}
            配置；所有密钥与环境变量值均已替换为 <code>&lt;REDACTED&gt;</code>。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <Feedback error={exported.error} />
          {exported.isPending ? (
            <ListSkeleton rows={3} />
          ) : exported.data ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="secondary">已导出 {exported.data.exportedCount} 个服务</Badge>
                  {exported.data.skipped.length > 0 ? (
                    <Badge variant="outline">已跳过 {exported.data.skipped.length} 个平台专属连接</Badge>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={exported.data.exportedCount === 0}
                    onClick={() => void handleCopy()}
                  >
                    <Copy size={14} aria-hidden="true" />
                    复制 JSON
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={exported.data.exportedCount === 0}
                    onClick={handleDownload}
                  >
                    <Download size={14} aria-hidden="true" />
                    下载 mcp.json
                  </Button>
                </div>
              </div>

              {exported.data.exportedCount > 0 ? (
                <div className="max-h-80 overflow-auto rounded-lg border border-border">
                  <Code value={formattedJson} />
                </div>
              ) : (
                <Empty title="当前没有可导出为标准 mcp.json 的连接" />
              )}

              {exported.data.skipped.length > 0 ? (
                <div className="rounded-lg border border-border/70 bg-muted/30 p-3 text-xs">
                  <div className="mb-1.5 font-medium text-foreground">
                    以下平台专属连接未包含在 mcp.json 中：
                  </div>
                  <ul className="m-0 space-y-1 pl-4 text-muted-foreground">
                    {exported.data.skipped.map((item) => (
                      <li key={`${item.name}:${item.reason}`}>
                        <strong className="text-foreground">{item.name}</strong>：{item.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {exported.data.notes.length > 0 ? (
                <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-muted/20 p-3 text-xs text-muted-foreground">
                  <Info size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                  <ul className="m-0 space-y-1 pl-3">
                    {exported.data.notes.map((note) => (
                      <li key={note}>{note}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
