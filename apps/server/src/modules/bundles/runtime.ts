import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';
import { getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import semver from 'semver';
import type { McpbManifest, BundleLaunch } from '@platform/contracts';
import { AppError } from '../../shared/errors.js';
import type { StdioSandbox } from '../mcp/stdioSandbox.js';

const execute = promisify(execFile);

function isSubpath(parent: string, child: string) {
  const diff = relative(parent, child);
  return diff === '' || (!diff.startsWith('..') && !isAbsolute(diff));
}

function realpathOrResolve(path: string) {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function assertSafeRuntimeCommand(
  command: string,
  options?: { bundleCwd?: string; dataDir?: string },
) {
  const hasSeparator = command.includes('/') || command.includes('\\');
  if (!hasSeparator) return;
  if (!isAbsolute(command))
    throw new AppError(
      'MCPB_RUNTIME_UNVERIFIABLE',
      '运行时检查拒绝使用相对路径解释器；请使用系统 PATH 解释器或受信任的绝对路径',
    );
  const canonical = realpathOrResolve(command);
  if (options?.bundleCwd && isSubpath(realpathOrResolve(options.bundleCwd), canonical))
    throw new AppError(
      'MCPB_RUNTIME_UNVERIFIABLE',
      '运行时检查拒绝执行扩展包目录内的可执行文件',
      403,
    );
  if (options?.dataDir && isSubpath(realpathOrResolve(options.dataDir), canonical))
    throw new AppError(
      'MCPB_RUNTIME_UNVERIFIABLE',
      '运行时检查拒绝执行平台数据目录内的可执行文件',
      403,
    );
  if (!existsSync(canonical))
    throw new AppError('MCPB_RUNTIME_UNAVAILABLE', '运行时检查失败（ENOENT）');
}

export function runtimeRequirement(manifest: McpbManifest, launch: BundleLaunch) {
  const entries = Object.entries(manifest.compatibility?.runtimes ?? {});
  return entries.map(([runtime, range]) => {
    if (!['node', 'python'].includes(runtime))
      throw new AppError('MCPB_RUNTIME_UNSUPPORTED', '扩展包声明了不支持的运行时约束');
    const name = win32.basename(launch.command).replace(/\.exe$/i, '');
    if (
      runtime !== manifest.server.type ||
      !(runtime === 'node' ? /^(node|nodejs)$/ : /^python(?:[23](?:\.[0-9]+)?)?$/).test(name)
    )
      throw new AppError(
        'MCPB_RUNTIME_UNVERIFIABLE',
        '无法确认启动命令对应的运行时；请使用明确的 Node/Python 解释器',
      );
    if (!semver.validRange(range))
      throw new AppError('MCPB_RUNTIME_RANGE', '运行时版本约束不是有效的 SemVer 范围');
    return { runtime, range };
  });
}

export async function verifyRuntime(
  manifest: McpbManifest,
  launch: BundleLaunch,
  options?: { sandbox?: StdioSandbox; dataDir?: string; ownerId?: string },
) {
  for (const { runtime, range } of runtimeRequirement(manifest, launch)) {
    assertSafeRuntimeCommand(launch.command, {
      bundleCwd: launch.cwd,
      dataDir: options?.dataDir,
    });
    const probeArgs = runtime === 'python' ? ['-I', '--version'] : ['--version'];
    const baseLaunch = {
      command: launch.command,
      args: probeArgs,
      env: {} as Record<string, string>,
    };
    const wrapped = options?.sandbox
      ? await options.sandbox.wrap(baseLaunch, `mcpb-probe:${options.ownerId ?? 'global'}`, {
          ownerId: options.ownerId,
        })
      : baseLaunch;
    let stdout: string;
    try {
      ({ stdout } = await execute(wrapped.command, wrapped.args, {
        timeout: 5000,
        encoding: 'utf8',
        cwd: tmpdir(),
        env: getDefaultEnvironment(),
      }));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new AppError(
        'MCPB_RUNTIME_UNAVAILABLE',
        `运行时版本检查失败（${['ENOENT', 'EACCES', 'EPERM'].includes(String(code)) ? code : '无法启动、超时或非零退出'}）`,
      );
    }
    const version = stdout.trim().replace(/^(Python |v)/, '');
    if (!semver.valid(version)) throw new AppError('MCPB_RUNTIME_VERSION', '解释器未返回有效版本');
    if (!semver.satisfies(version, range))
      throw new AppError('MCPB_RUNTIME_INCOMPATIBLE', `${runtime} ${version} 不满足 ${range}`);
  }
}
