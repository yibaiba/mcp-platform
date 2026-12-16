import { Unzip, UnzipInflate } from 'fflate';
import { mcpbManifest } from '@platform/contracts';
import { safeRelativePath, filesDigest } from '../skills/packageService.js';
import { AppError } from '../../shared/errors.js';

export const MAX_BUNDLE_ARCHIVE_BYTES = 50 * 1024 * 1024;
export const MAX_BUNDLE_ENTRIES = 2000;
export const MAX_BUNDLE_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_BUNDLE_TOTAL_BYTES = 100 * 1024 * 1024;

export function unpackBundle(data: Uint8Array) {
  try {
    return parseArchive(data);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('MCPB_INVALID', 'ZIP 或 manifest.json 无效；请检查文件完整性和清单格式');
  }
}
function parseArchive(data: Uint8Array) {
  if (data.byteLength > MAX_BUNDLE_ARCHIVE_BYTES)
    throw new AppError('MCPB_TOO_LARGE', 'MCPB 压缩包体积超出限制', 413);
  const executable = validateDirectory(data);
  const files = boundedUnzip(data);
  if (!files['manifest.json'])
    throw new AppError('MCPB_MANIFEST', 'MCPB 根目录必须包含 manifest.json');
  const manifest = mcpbManifest.parse(
    JSON.parse(Buffer.from(files['manifest.json'], 'base64').toString('utf8')),
  );
  safeRelativePath(manifest.server.entry_point);
  if (!files[manifest.server.entry_point]) throw new AppError('MCPB_ENTRY', '清单入口文件不存在');
  return { files, manifest, executable, digest: filesDigest(files) };
}
function boundedUnzip(data: Uint8Array): Record<string, string> {
  const files: Record<string, string> = {};
  let totalBytes = 0;
  let entries = 0;
  let failure: unknown;
  const unzipper = new Unzip((file) => {
    if (failure) return;
    entries += 1;
    if (entries > MAX_BUNDLE_ENTRIES) {
      failure = new AppError('MCPB_TOO_LARGE', 'MCPB 扩展包文件数量超出限制', 413);
      return;
    }
    if (file.name.endsWith('/')) return;
    let path: string;
    try {
      path = safeRelativePath(file.name);
    } catch (error) {
      failure = error;
      return;
    }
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
      if (fileBytes > MAX_BUNDLE_FILE_BYTES || totalBytes > MAX_BUNDLE_TOTAL_BYTES) {
        failure = new AppError('MCPB_TOO_LARGE', 'MCPB 扩展包解压体积超出限制', 413);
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
  return files;
}
function validateDirectory(data: Uint8Array) {
  const b = Buffer.from(data),
    names = new Set<string>(),
    executable: string[] = [];
  let end = b.length - 22;
  while (end >= Math.max(0, b.length - 65557) && b.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0 || end < Math.max(0, b.length - 65557))
    throw new AppError('MCPB_ZIP', '无效 ZIP 目录');
  const count = b.readUInt16LE(end + 10);
  let offset = b.readUInt32LE(end + 16);
  if (count === 65535 || offset === 0xffffffff)
    throw new AppError('MCPB_ZIP', '首版不支持 ZIP64 扩展包');
  if (count > MAX_BUNDLE_ENTRIES)
    throw new AppError('MCPB_TOO_LARGE', 'MCPB 扩展包文件数量超出限制', 413);
  let declaredTotal = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > b.length || b.readUInt32LE(offset) !== 0x02014b50)
      throw new AppError('MCPB_ZIP', '损坏的 ZIP 文件索引');
    const uncompressedSize = b.readUInt32LE(offset + 24);
    declaredTotal += uncompressedSize;
    if (uncompressedSize > MAX_BUNDLE_FILE_BYTES || declaredTotal > MAX_BUNDLE_TOTAL_BYTES)
      throw new AppError('MCPB_TOO_LARGE', 'MCPB 扩展包解压体积超出限制', 413);
    const length = b.readUInt16LE(offset + 28),
      mode = b.readUInt32LE(offset + 38) >>> 16;
    const name = b.subarray(offset + 46, offset + 46 + length).toString('utf8');
    const path = safeRelativePath(name.endsWith('/') ? name.slice(0, -1) : name);
    const normalizedKey = path.toLowerCase();
    if (
      names.has(normalizedKey) ||
      ((mode & 0xf000) !== 0 && ![0x8000, 0x4000].includes(mode & 0xf000))
    )
      throw new AppError('MCPB_PATH', '扩展包包含重复路径、符号链接或特殊文件');
    names.add(normalizedKey);
    if ((mode & 0o111) !== 0 && !name.endsWith('/')) executable.push(path);
    offset += 46 + length + b.readUInt16LE(offset + 30) + b.readUInt16LE(offset + 32);
  }
  return executable;
}
