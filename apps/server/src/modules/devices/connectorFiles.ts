import { openAsBlob } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import semver from 'semver';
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

function parseInstallerVersion(filename: string): string | null {
  const match = /^mcplatform-connector[_-](\d+\.\d+\.\d+)/.exec(filename);
  return match?.[1] ?? null;
}

function desktopInstallerMeta(
  filename: string,
): (Pick<ConnectorDesktopAsset, 'os' | 'arch' | 'label'> & { slot: string; version: string | null }) | null {
  if (!safeDesktopInstallerPattern.test(filename)) return null;
  const version = parseInstallerVersion(filename);
  const suffix = version ? ` · v${version}` : '';
  if (filename.endsWith('.dmg'))
    return { os: 'darwin', arch: 'universal', label: `macOS 安装镜像（通用 .dmg${suffix}）`, slot: 'darwin-dmg', version };
  if (filename.endsWith('.pkg'))
    return { os: 'darwin', arch: 'universal', label: `macOS 安装包（通用 .pkg${suffix}）`, slot: 'darwin-pkg', version };
  if (filename.endsWith('.exe'))
    return { os: 'windows', arch: 'universal', label: `Windows 安装程序（.exe${suffix}）`, slot: 'windows-exe', version };
  if (filename.endsWith('_amd64.deb'))
    return { os: 'linux', arch: 'amd64', label: `Linux · x64 安装包（.deb${suffix}）`, slot: 'linux-amd64-deb', version };
  if (filename.endsWith('_arm64.deb'))
    return { os: 'linux', arch: 'arm64', label: `Linux · ARM64 安装包（.deb${suffix}）`, slot: 'linux-arm64-deb', version };
  if (filename.endsWith('_x86_64.rpm'))
    return { os: 'linux', arch: 'amd64', label: `Linux · x64 安装包（.rpm${suffix}）`, slot: 'linux-amd64-rpm', version };
  if (filename.endsWith('_aarch64.rpm'))
    return { os: 'linux', arch: 'arm64', label: `Linux · ARM64 安装包（.rpm${suffix}）`, slot: 'linux-arm64-rpm', version };
  return null;
}

function compareInstallerDesc(
  a: { filename: string; version: string | null },
  b: { filename: string; version: string | null },
): number {
  if (a.version && b.version && a.version !== b.version) {
    if (semver.valid(a.version) && semver.valid(b.version)) {
      return semver.rcompare(a.version, b.version);
    }
  }
  return b.filename.localeCompare(a.filename);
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
    const installers: ConnectorDesktopAsset[] = [];
    const binaries: ConnectorDesktopAsset[] = [];
    let checksums = false;
    if (this.directories.desktopInstallers) {
      try {
        const names = await readdir(this.directories.desktopInstallers);
        const candidates: {
          filename: string;
          meta: NonNullable<ReturnType<typeof desktopInstallerMeta>>;
          size: number;
        }[] = [];
        for (const filename of names) {
          const meta = desktopInstallerMeta(filename);
          if (!meta) continue;
          const info = await stat(join(this.directories.desktopInstallers, filename));
          if (!info.isFile()) continue;
          candidates.push({ filename, meta, size: info.size });
        }
        // Keep only the newest version per platform/package slot so stale builds never duplicate UI entries.
        candidates.sort((a, b) =>
          compareInstallerDesc(
            { filename: a.filename, version: a.meta.version },
            { filename: b.filename, version: b.meta.version },
          ),
        );
        const seenSlots = new Set<string>();
        for (const entry of candidates) {
          if (seenSlots.has(entry.meta.slot)) continue;
          seenSlots.add(entry.meta.slot);
          installers.push({
            filename: entry.filename,
            label: entry.meta.label,
            os: entry.meta.os,
            arch: entry.meta.arch,
            kind: 'installer',
            size: entry.size,
            url: `/api/v1/connector/desktop/${entry.filename}`,
          });
        }
        installers.sort((a, b) => a.label.localeCompare(b.label));
        try {
          const sum = await stat(join(this.directories.desktopInstallers, 'SHA256SUMS'));
          if (sum.isFile()) checksums = true;
        } catch {
          // Optional installer checksums.
        }
      } catch {
        // Optional installers directory not built on this host.
      }
    }
    if (this.directories.desktop) {
      for (const target of desktopConnectorTargets) {
        try {
          const info = await stat(join(this.directories.desktop, target.filename));
          if (info.isFile()) {
            binaries.push({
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
        if (sum.isFile()) checksums = true;
      } catch {
        // Optional binary checksums.
      }
    }
    return { items: [...installers, ...binaries], checksums };
  }
  async open(file: ConnectorFile) {
    validateConnectorFile(file);
    if (file.kind === 'desktop' && file.name === 'SHA256SUMS') {
      const parts: string[] = [];
      for (const dir of [this.directories.desktopInstallers, this.directories.desktop]) {
        if (!dir) continue;
        try {
          const text = (await readFile(join(dir, 'SHA256SUMS'), 'utf8')).trim();
          if (text) parts.push(text);
        } catch {
          // Skip missing checksum file.
        }
      }
      if (!parts.length) {
        throw new AppError(
          'CONNECTOR_NOT_BUILT',
          '平台尚未构建桌面连接器。请管理员运行 pnpm connector:desktop:build。',
          503,
        );
      }
      const bytes = new TextEncoder().encode(`${parts.join('\n')}\n`);
      const blob = new Blob([bytes]);
      return { body: blob.stream(), size: blob.size };
    }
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
