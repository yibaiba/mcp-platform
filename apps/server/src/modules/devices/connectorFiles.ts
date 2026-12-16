import { openAsBlob } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { connectorTargets, desktopConnectorTargets } from '@platform/contracts';
import { AppError } from '../../shared/errors.js';

export type ConnectorDesktopAsset = {
  filename: string;
  label: string;
  os: 'darwin' | 'windows' | 'linux';
  arch: 'arm64' | 'amd64' | 'universal';
  kind: 'binary' | 'installer';
  size: number;
  url: string;
};

type ConnectorFile = { kind: 'download' | 'installer' | 'desktop'; name: string };
export interface ConnectorFiles {
  open(file: ConnectorFile): Promise<{ body: ReadableStream<Uint8Array>; size: number }>;
  listDesktop?(): Promise<{ items: ConnectorDesktopAsset[]; checksums: boolean }>;
}
const downloads = new Set<string>([
  ...connectorTargets.map((target) => target.filename),
  'SHA256SUMS',
]);
const desktopBinaries = new Set<string>([
  ...desktopConnectorTargets.map((target) => target.filename),
  'SHA256SUMS',
]);
const installers = new Set(['install.sh', 'install.ps1']);
const safeDesktopInstallerPattern =
  /^mcplatform-connector[_-][0-9A-Za-z._-]+\.(dmg|pkg|exe|deb|rpm)$/;

function desktopInstallerMeta(
  filename: string,
): Pick<ConnectorDesktopAsset, 'os' | 'arch' | 'label'> | null {
  if (!safeDesktopInstallerPattern.test(filename)) return null;
  if (filename.endsWith('.dmg'))
    return { os: 'darwin', arch: 'universal', label: 'macOS 安装镜像（通用 .dmg）' };
  if (filename.endsWith('.pkg'))
    return { os: 'darwin', arch: 'universal', label: 'macOS 安装包（通用 .pkg）' };
  if (filename.endsWith('.exe'))
    return { os: 'windows', arch: 'universal', label: 'Windows 安装程序（.exe）' };
  if (filename.endsWith('_amd64.deb'))
    return { os: 'linux', arch: 'amd64', label: 'Linux · x64 安装包（.deb）' };
  if (filename.endsWith('_arm64.deb'))
    return { os: 'linux', arch: 'arm64', label: 'Linux · ARM64 安装包（.deb）' };
  if (filename.endsWith('_x86_64.rpm'))
    return { os: 'linux', arch: 'amd64', label: 'Linux · x64 安装包（.rpm）' };
  if (filename.endsWith('_aarch64.rpm'))
    return { os: 'linux', arch: 'arm64', label: 'Linux · ARM64 安装包（.rpm）' };
  return null;
}

export function validateConnectorFile(file: ConnectorFile) {
  if (file.kind === 'desktop') {
    if (!desktopBinaries.has(file.name) && !safeDesktopInstallerPattern.test(file.name)) {
      throw new AppError('NOT_FOUND', '桌面连接器文件不存在', 404);
    }
    return;
  }
  const allowed = file.kind === 'download' ? downloads : installers;
  if (!allowed.has(file.name)) throw new AppError('NOT_FOUND', '连接器文件不存在', 404);
}

export class DiskConnectorFiles implements ConnectorFiles {
  constructor(
    private readonly directories: {
      downloads: string;
      installers: string;
      desktop?: string;
      desktopInstallers?: string;
    },
  ) {}
  async listDesktop() {
    const items: ConnectorDesktopAsset[] = [];
    let checksums = false;
    if (this.directories.desktop) {
      for (const target of desktopConnectorTargets) {
        try {
          const info = await stat(join(this.directories.desktop, target.filename));
          if (info.isFile()) {
            items.push({
              filename: target.filename,
              label: target.label,
              os: target.os,
              arch: target.arch,
              kind: 'binary',
              size: info.size,
              url: `/api/v1/connector/desktop/${target.filename}`,
            });
          }
        } catch {
          // Skip missing target.
        }
      }
      try {
        const sum = await stat(join(this.directories.desktop, 'SHA256SUMS'));
        checksums = sum.isFile();
      } catch {
        checksums = false;
      }
    }
    if (this.directories.desktopInstallers) {
      try {
        const names = await readdir(this.directories.desktopInstallers);
        for (const filename of names.sort()) {
          const meta = desktopInstallerMeta(filename);
          if (!meta) continue;
          const info = await stat(join(this.directories.desktopInstallers, filename));
          if (!info.isFile()) continue;
          items.push({
            filename,
            label: meta.label,
            os: meta.os,
            arch: meta.arch,
            kind: 'installer',
            size: info.size,
            url: `/api/v1/connector/desktop/${filename}`,
          });
        }
      } catch {
        // Optional installers directory not built on this host.
      }
    }
    return { items, checksums };
  }
  async open(file: ConnectorFile) {
    validateConnectorFile(file);
    let directory: string | undefined;
    if (file.kind === 'download') directory = this.directories.downloads;
    else if (file.kind === 'installer') directory = this.directories.installers;
    else {
      directory = safeDesktopInstallerPattern.test(file.name)
        ? this.directories.desktopInstallers
        : this.directories.desktop;
    }
    if (!directory) {
      throw new AppError(
        'CONNECTOR_NOT_BUILT',
        '平台尚未构建桌面连接器。请管理员运行 pnpm connector:desktop:build。',
        503,
      );
    }
    try {
      const path = join(directory, file.name);
      await stat(path);
      const blob = await openAsBlob(path);
      return { body: blob.stream(), size: blob.size };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new AppError(
          'CONNECTOR_NOT_BUILT',
          file.kind === 'desktop'
            ? '平台尚未构建桌面连接器。请管理员运行 pnpm connector:desktop:build。'
            : '平台尚未构建连接器。请管理员运行 pnpm connector:build，或更新包含连接器的部署镜像。',
          503,
        );
      throw error;
    }
  }
}
