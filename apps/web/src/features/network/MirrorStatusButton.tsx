import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Zap } from 'lucide-react';
import { api } from '../../lib/api.js';
import { Button } from '../../components/ui/button.js';

export type MirrorStatus = {
  activeCount: number;
  activeLabels: string[];
  npmRegistry: boolean;
  pythonIndex: boolean;
  githubAccelerated: boolean;
  mcpRegistryAccelerated: boolean;
  hasProxy: boolean;
};

/** Compact shortcut to `/network` displaying live domestic mirror acceleration status for MCP & Skills. */
export function MirrorStatusButton() {
  const status = useQuery({
    queryKey: ['network-mirror-status'],
    queryFn: () => api<MirrorStatus>('/network/mirror-status'),
    staleTime: 60_000,
  });

  const data = status.data;
  const active = Boolean(data && (data.activeCount > 0 || data.hasProxy));
  const summary = data?.activeLabels.length
    ? `镜像加速 (${data.activeLabels.slice(0, 3).join('·')})`
    : data?.hasProxy
      ? '代理加速已开启'
      : '国内镜像加速';

  return (
    <Button
      size="sm"
      variant="outline"
      title="配置 npm / PyPI / GitHub / MCP Registry 国内镜像加速（同时作用于 MCP 与 Skills）"
      render={<Link to="/network" />}
    >
      <span
        aria-hidden="true"
        className={`inline-block size-1.5 rounded-full ${active ? 'bg-emerald-500' : 'bg-muted-foreground/40'}`}
      />
      <Zap size={13} aria-hidden="true" />
      {summary}
    </Button>
  );
}
