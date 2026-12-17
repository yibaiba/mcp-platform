import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parse } from 'yaml';
import { Unzip, UnzipInflate } from 'fflate';
import { skillPackage, type SkillPackage } from '@platform/contracts';
import { AppError } from '../../shared/errors.js';

export const MAX_SKILL_ARCHIVE_BYTES = 20 * 1024 * 1024;
export const MAX_SKILL_ENTRIES = 500;
export const MAX_SKILL_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_SKILL_TOTAL_BYTES = 20 * 1024 * 1024;
export function safeRelativePath(path: string) {
  if (
    !path ||
    path.includes('\\') ||
    path.includes('\0') ||
    path.includes(':') ||
    path.startsWith('/') ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new AppError('INVALID_PATH', `不安全的相对路径：${path}`);
  return path;
}
export function filesDigest(files: Record<string, string>) {
  const manifest = Object.keys(files)
    .sort()
    .map(
      (path) =>
        `${path}\0${createHash('sha256').update(Buffer.from(files[path]!, 'base64')).digest('hex')}\n`,
    )
    .join('');
  return createHash('sha256').update(manifest).digest('hex');
}
export function validatePackage(input: unknown) {
  const value = skillPackage.parse(input);
  const entries = Object.entries(value.files);
  if (entries.length > MAX_SKILL_ENTRIES)
    throw new AppError('SKILL_TOO_LARGE', 'Skill 文件数量超出限制（最多 500 个）', 413);
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const [path, content] of entries) {
    safeRelativePath(path);
    const key = path.toLowerCase();
    if (seen.has(key)) throw new AppError('INVALID_PATH', `Skill 包含重复路径：${path}`);
    seen.add(key);
    const decoded = Buffer.from(content, 'base64');
    if (decoded.toString('base64') !== content)
      throw new AppError('INVALID_FILE', `文件不是规范 Base64：${path}`);
    if (decoded.byteLength > MAX_SKILL_FILE_BYTES)
      throw new AppError('SKILL_TOO_LARGE', `Skill 文件 ${path} 超过 5 MiB 限制`, 413);
    totalBytes += decoded.byteLength;
    if (totalBytes > MAX_SKILL_TOTAL_BYTES)
      throw new AppError('SKILL_TOO_LARGE', 'Skill 总内容体积超出 20 MiB 限制', 413);
  }
  const source = Buffer.from(value.files['SKILL.md'] ?? '', 'base64').toString('utf8');
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
  if (!frontmatter) throw new AppError('INVALID_SKILL', 'SKILL.md 必须包含 YAML frontmatter');
  const metadata = z
    .object({ name: z.literal(value.name), description: z.string().min(1) })
    .passthrough()
    .parse(parse(frontmatter[1]!));
  return { ...value, metadata, digest: filesDigest(value.files) };
}
function assertNoZipSymlinks(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let eocdOffset = -1;
  const minOffset = Math.max(0, data.byteLength - 65_557);
  for (let i = data.byteLength - 22; i >= minOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return;
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  let offset = cdOffset;
  const end = Math.min(data.byteLength, cdOffset + cdSize);
  while (offset + 46 <= end) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const versionMadeBy = view.getUint16(offset + 4, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const extAttrs = view.getUint32(offset + 38, true);
    if (versionMadeBy >>> 8 === 3) {
      const mode = (extAttrs >>> 16) & 0xf000;
      if (mode === 0xa000 || (mode !== 0 && mode !== 0x8000 && mode !== 0x4000)) {
        throw new AppError('UNSAFE_ZIP_ENTRY', 'Skill 压缩包不支持符号链接或特殊文件');
      }
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
}

export function unpackZip(data: Uint8Array, dependencies: string[]): SkillPackage {
  if (data.byteLength > MAX_SKILL_ARCHIVE_BYTES)
    throw new AppError('SKILL_TOO_LARGE', 'Skill 压缩包体积超出限制', 413);
  assertNoZipSymlinks(data);
  const files: Record<string, string> = {};
  const seen = new Set<string>();
  let entries = 0;
  let totalBytes = 0;
  let failure: unknown;
  const unzipper = new Unzip((file) => {
    if (failure) return;
    entries += 1;
    if (entries > MAX_SKILL_ENTRIES) {
      failure = new AppError('SKILL_TOO_LARGE', 'Skill 压缩包文件数量超出限制', 413);
      return;
    }
    if (file.name.endsWith('/')) {
      try {
        safeRelativePath(file.name.slice(0, -1));
      } catch (error) {
        failure = error;
      }
      return;
    }
    let path: string;
    try {
      path = safeRelativePath(file.name);
    } catch (error) {
      failure = error;
      return;
    }
    const key = path.toLowerCase();
    if (seen.has(key)) {
      failure = new AppError('INVALID_PATH', `Skill 压缩包包含重复路径：${path}`);
      return;
    }
    seen.add(key);
    const chunks: Uint8Array[] = [];
    let fileBytes = 0;
    file.ondata = (err, chunk, final) => {
      if (failure) return;
      if (err) {
        failure = err;
        return;
      }
      fileBytes += chunk.byteLength;
      totalBytes += chunk.byteLength;
      if (fileBytes > MAX_SKILL_FILE_BYTES || totalBytes > MAX_SKILL_TOTAL_BYTES) {
        failure = new AppError('SKILL_TOO_LARGE', 'Skill 压缩包解压体积超出限制', 413);
        file.terminate();
        return;
      }
      if (chunk.byteLength) chunks.push(chunk);
      if (final) files[path] = Buffer.concat(chunks, fileBytes).toString('base64');
    };
    file.start();
  });
  unzipper.register(UnzipInflate);
  const SLICE_BYTES = 4096;
  for (let offset = 0; offset < data.byteLength; offset += SLICE_BYTES) {
    const end = Math.min(offset + SLICE_BYTES, data.byteLength);
    unzipper.push(data.subarray(offset, end), end >= data.byteLength);
    if (failure) break;
  }
  if (failure) throw failure;
  const source = Buffer.from(files['SKILL.md'] ?? '', 'base64').toString('utf8');
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source);
  if (!frontmatter) throw new AppError('INVALID_SKILL', 'ZIP 根目录必须包含 SKILL.md');
  const metadata = z.object({ name: z.string() }).passthrough().parse(parse(frontmatter[1]!));
  return { name: metadata.name, files, dependencies };
}
