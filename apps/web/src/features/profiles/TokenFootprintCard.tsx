import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import type { ContextFootprint } from '../../lib/api.js';

const STRATEGY_LABEL: Record<NonNullable<ContextFootprint['strategy']>, string> = {
  lexical: '本地词法（免 Embedding）',
  exact: '精确余弦检索',
  hnsw: 'HNSW 近似检索',
};

export function TokenFootprintCard({
  footprint,
  onOptimize,
}: {
  footprint: ContextFootprint;
  onOptimize?: () => void;
}) {
  const savedTokens =
    footprint.savedTokens ?? Math.max(0, footprint.full.tokens - footprint.exposed.tokens);
  const savedPercent =
    footprint.savedPercent ??
    (footprint.full.tokens > 0
      ? Number(((savedTokens / footprint.full.tokens) * 100).toFixed(1))
      : 0);
  const usesDiscovery = footprint.mode === 'search' || footprint.mode === 'code';
  const searchOverheadOnly =
    usesDiscovery && savedTokens === 0 && footprint.exposed.tokens >= footprint.full.tokens;
  const exposedRatio =
    footprint.full.tokens > 0
      ? Math.min(
          100,
          Math.max(0, Math.round((footprint.exposed.tokens / footprint.full.tokens) * 100)),
        )
      : 0;
  const modeLabel =
    footprint.mode === 'code'
      ? `Code Mode · ${footprint.strategy ? STRATEGY_LABEL[footprint.strategy] : '搜索'}`
      : footprint.mode === 'search'
        ? `智能发现 · ${footprint.strategy ? STRATEGY_LABEL[footprint.strategy] : '搜索'}`
        : '直接目录';

  return (
    <section
      aria-label="上下文 Token 占用对比"
      className="rounded-lg border bg-muted/30 p-4 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="text-sm font-medium">上下文 Token 对比</strong>
          <Badge variant="outline">{modeLabel}</Badge>
        </div>
        {savedTokens > 0 ? (
          <Badge variant="secondary">
            节省 {savedTokens.toLocaleString()} tokens（{savedPercent}%）
          </Badge>
        ) : usesDiscovery ? (
          <Badge variant="outline">工具较少（含发现/编排工具）</Badge>
        ) : (
          <Badge variant="outline">当前为全量暴露</Badge>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="rounded-md border bg-background p-3">
          <div className="text-xs text-muted-foreground">完整授权目录</div>
          <div className="mt-1 text-lg font-semibold tabular-nums">
            {footprint.full.tokens.toLocaleString()}{' '}
            <span className="text-xs font-normal">tokens</span>
          </div>
          <div className="text-xs text-muted-foreground">{footprint.full.tools} 个工具定义</div>
        </div>
        <div className="rounded-md border bg-background p-3">
          <div className="text-xs text-muted-foreground">客户端实际加载</div>
          <div className="mt-1 text-lg font-semibold tabular-nums">
            {footprint.exposed.tokens.toLocaleString()}{' '}
            <span className="text-xs font-normal">tokens</span>
          </div>
          <div className="text-xs text-muted-foreground">{footprint.exposed.tools} 个暴露工具</div>
        </div>
      </div>

      <div className="space-y-1">
        <div
          className="h-2 w-full overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label="当前客户端加载占完整目录比例"
          aria-valuenow={exposedRatio}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="h-full rounded-full bg-primary transition-all"
            style={{ width: `${exposedRatio}%` }}
          />
        </div>
        <p className="m-0 text-xs text-muted-foreground">
          {searchOverheadOnly
            ? `当前仅授权 ${footprint.full.tools} 个工具，搜索模式固定附带 ${footprint.exposed.tools} 个发现工具；授权工具增多后将显著节省上下文（本地 ${footprint.encoding} 估算）。`
            : `按本地 ${footprint.encoding} 编码估算（约占完整目录的 ${exposedRatio}%），仅用于上下文开销参考，不代表模型账单。`}
        </p>
        {!usesDiscovery && onOptimize ? (
          <div className="pt-1">
            <Button type="button" size="sm" variant="outline" onClick={onOptimize}>
              开启智能发现 / Code Mode（免 Embedding 省 Token）
            </Button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
