import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parse } from 'yaml';
import { Unzip, UnzipInflate } from 'fflate';
import { skillPackage, type SkillPackage } from '@platform/contracts';
import { AppError } from '../../shared/errors.js';

export const MAX_SKILL_ARCHIVE_BYTES = 20 * 1024 * 1024;
const MAX_SKILL_ENTRIES = 500;
const MAX_SKILL_FILE_BYTES = 5 * 1024 * 1024;
const MAX_SKILL_TOTAL_BYTES = 20 * 1024 * 1024;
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
  for (const [path, content] of Object.entries(value.files)) {
    safeRelativePath(path);
    if (Buffer.from(content, 'base64').toString('base64') !== content)
      throw new AppError('INVALID_FILE', `文件不是规范 Base64：${path}`);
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
export function unpackZip(data: Uint8Array, dependencies: string[]): SkillPackage {
  if (data.byteLength > MAX_SKILL_ARCHIVE_BYTES)
    throw new AppError('SKILL_TOO_LARGE', 'Skill 压缩包体积超出限制', 413);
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
