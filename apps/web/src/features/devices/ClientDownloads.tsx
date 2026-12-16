import { useQuery } from '@tanstack/react-query';
import { Download, ExternalLink, Laptop, Terminal } from 'lucide-react';
import { connectorTargets } from '@platform/contracts';
import { Button } from '../../components/ui/button.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { Feedback } from '../../components/shared/Controls.js';
import { api } from '../../lib/api.js';
import { DeviceInstaller } from './DeviceInstaller.js';

export const DESKTOP_RELEASES_URL = 'https://github.com/yibaiba/mcp-platform/releases/latest';

export type DesktopAsset = {
  filename: string;
  label: string;
  os: 'darwin' | 'windows' | 'linux';
  arch: 'arm64' | 'amd64' | 'universal';
  kind: 'binary' | 'installer';
  size: number;
  url: string;
};

export function detectBrowserOs(): 'darwin' | 'windows' | 'linux' {
  if (typeof navigator === 'undefined') return 'darwin';
  const ua = `${navigator.userAgent} ${navigator.platform}`.toLowerCase();
  if (ua.includes('win')) return 'windows';
  if (ua.includes('mac') || ua.includes('darwin')) return 'darwin';
  return 'linux';
}

export function formatSizeMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function useDesktopAssets() {
  return useQuery({
    queryKey: ['connector-desktop-available'],
    queryFn: () => api<{ items: DesktopAsset[]; checksums: boolean }>('/connector/desktop/available'),
    staleTime: 60_000,
  });
}

export function DesktopDownloadActions({ compact = false }: { compact?: boolean }) {
  const desktopAssets = useDesktopAssets();
  const browserOs = detectBrowserOs();
  const desktopItems = desktopAssets.data?.items ?? [];
  const recommendedDesktop =
    desktopItems.find((item) => item.os === browserOs && item.kind === 'binary') ??
    desktopItems.find((item) => item.os === browserOs && item.kind === 'installer') ??
    desktopItems[0];

  return (
    <div className="space-y-3">
      <Feedback error={desktopAssets.error} />
      <div className="flex flex-wrap items-center gap-2">
        {recommendedDesktop ? (
          <Button
            size="sm"
            render={
              <a href={recommendedDesktop.url} download={recommendedDesktop.filename}>
                <Download size={14} aria-hidden="true" />
                从当前平台下载（{recommendedDesktop.label} · {formatSizeMb(recommendedDesktop.size)}）
              </a>
            }
          />
        ) : null}
        <Button
          variant="outline"
          size="sm"
          render={
            <a href={DESKTOP_RELEASES_URL} target="_blank" rel="noreferrer">
              <ExternalLink size={14} aria-hidden="true" />
              GitHub Releases
            </a>
          }
        />
      </div>
      {desktopItems.length ? (
        compact ? (
          <Disclosure title={`本机自托管下载（共 ${desktopItems.length} 个平台文件）`}>
            <DesktopAssetList items={desktopItems} checksums={Boolean(desktopAssets.data?.checksums)} />
          </Disclosure>
        ) : (
          <DesktopAssetList items={desktopItems} checksums={Boolean(desktopAssets.data?.checksums)} />
        )
      ) : desktopAssets.isSuccess ? (
        <p className="m-0 text-xs text-muted-foreground">
          当前服务器暂未打包桌面端二进制，可前往 GitHub Releases 下载，或在宿主机运行{' '}
          <code>connector/scripts/build-desktop.sh</code> 构建后刷新。
        </p>
      ) : null}
    </div>
  );
}

function DesktopAssetList({ items, checksums }: { items: DesktopAsset[]; checksums: boolean }) {
  return (
    <div className="grid gap-1.5 text-sm">
      {items.map((item) => (
        <div key={item.filename} className="flex flex-wrap items-center gap-2">
          <a href={item.url} download={item.filename} className="text-primary hover:underline">
            {item.label}
          </a>
          <small className="text-muted-foreground">
            <code>{item.filename}</code> · {formatSizeMb(item.size)}
          </small>
        </div>
      ))}
      {checksums ? (
        <a
          href="/api/v1/connector/desktop/SHA256SUMS"
          download="SHA256SUMS"
          className="text-xs text-muted-foreground hover:underline"
        >
          SHA-256 校验文件（SHA256SUMS）
        </a>
      ) : null}
    </div>
  );
}

/** Shared self-hosted Desktop & CLI connector download hub for DevicesPage drawer and AboutPage. */
export function ClientDownloads({ onStartPairing }: { onStartPairing?: () => void }) {
  return (
    <div className="grid gap-6">
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="m-0 flex items-center gap-2 text-base font-medium">
            <Laptop size={16} aria-hidden="true" />
            原生桌面端（推荐）
          </h3>
          {onStartPairing ? (
            <Button size="sm" variant="outline" onClick={onStartPairing}>
              去生成配对码
            </Button>
          ) : null}
        </div>
        <p className="m-0 text-sm text-muted-foreground">
          纯 Go 原生跨平台桌面应用（无 Electron），支持直接扫描与管理本机 MCP/Skills；配对后常驻托盘并主动外连平台，无需开放任何入站端口。
        </p>
        <DesktopDownloadActions />
      </section>

      <section className="space-y-3 border-t border-border pt-5">
        <h3 className="m-0 flex items-center gap-2 text-base font-medium">
          <Terminal size={16} aria-hidden="true" />
          终端 CLI 连接器（服务器 / 无界面环境）
        </h3>
        <DeviceInstaller />
        <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
          <span>直链下载：</span>
          {connectorTargets.map((target) => (
            <a
              key={target.filename}
              href={`/api/v1/connector/downloads/${target.filename}`}
              download={target.filename}
              className="text-primary hover:underline"
            >
              {target.label}
            </a>
          ))}
          <a
            href="/api/v1/connector/downloads/SHA256SUMS"
            download="SHA256SUMS"
            className="hover:underline"
          >
            SHA256SUMS
          </a>
        </div>
      </section>
    </div>
  );
}
