import path from 'node:path';
import { AppError } from '../../shared/errors.js';

/** Normalizes a configured POSIX root directory to a canonical absolute path. */
export function normalizeRootDir(rootDir: string): string {
  const trimmed = rootDir.trim();
  if (!trimmed.startsWith('/'))
    throw new AppError('VALIDATION', '根目录白名单必须是绝对 POSIX 路径（以 / 开头）');
  if (trimmed.includes('\0') || /[\r\n]/.test(trimmed))
    throw new AppError('VALIDATION', '根目录路径包含非法字符');
  const resolved = path.posix.resolve('/', trimmed);
  return resolved === '/' ? '/' : resolved.replace(/\/+$/, '');
}

/**
 * Resolves a caller-supplied path strictly within `rootDir`.
 * Rejects `..` traversal or any attempt to escape the configured root jail.
 */
export function resolveJailedPath(rootDir: string, inputPath?: string): string {
  const root = normalizeRootDir(rootDir);
  if (inputPath === undefined) return root;
  if (inputPath.includes('\0') || /[\r\n]/.test(inputPath))
    throw new AppError('VALIDATION', '文件路径包含非法控制字符');
  const raw = inputPath.trim();
  if (!raw || raw === '.' || raw === '/') return root;

  // Allow either relative paths ("logs/app.log" or "/logs/app.log") or full paths already under root.
  const candidate =
    raw === root || (root !== '/' && raw.startsWith(`${root}/`))
      ? path.posix.resolve(raw)
      : path.posix.resolve(root, raw.replace(/^\/+/, ''));

  assertWithinRoot(root, candidate);
  return candidate;
}

/** Asserts that a canonicalized or realpath-resolved target stays within the canonical root. */
export function assertWithinRoot(canonicalRoot: string, canonicalTarget: string): void {
  const root = canonicalRoot === '/' ? '/' : canonicalRoot.replace(/\/+$/, '');
  const target = canonicalTarget === '/' ? '/' : canonicalTarget.replace(/\/+$/, '');
  if (root === '/') {
    if (!target.startsWith('/'))
      throw new AppError('PATH_OUTSIDE_ROOT', '目标路径超出允许的根目录白名单范围', 403);
    return;
  }
  if (target !== root && !target.startsWith(`${root}/`))
    throw new AppError('PATH_OUTSIDE_ROOT', '目标路径超出允许的根目录白名单范围', 403);
}

/** Formats an absolute path under `rootDir` as a clean `/`-prefixed relative display path. */
export function toRelativeDisplayPath(rootDir: string, fullPath: string): string {
  const root = normalizeRootDir(rootDir);
  const normalized = path.posix.resolve(fullPath);
  if (root === '/') return normalized;
  if (normalized === root) return '/';
  if (normalized.startsWith(`${root}/`)) return normalized.slice(root.length);
  return normalized;
}
