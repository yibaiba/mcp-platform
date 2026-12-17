import path from 'node:path';
import { Client, type FileEntryWithStats, type SFTPWrapper, type Stats } from 'ssh2';
import { z } from 'zod';
import { parseTool, validateToolValue, type Progress, type Tool } from '@platform/mcp';
import type { ConnectionAdapter, ConnectionContext } from '../mcp/adapter.js';
import type { ArtifactService } from '../artifacts/artifactService.js';
import { AppError, errorMessage } from '../../shared/errors.js';
import { allowPrivateGeneralEgress, assertSafeHostAddress } from '../../shared/ssrf.js';
import {
  assertWithinRoot,
  normalizeRootDir,
  resolveJailedPath,
  toRelativeDisplayPath,
} from './pathJail.js';
import { createHostVerifier } from './hostVerifier.js';

const READ_TEXT_MAX_BYTES = 512 * 1024;
const READ_TEXT_DEFAULT_BYTES = 64 * 1024;
const LIST_MAX_ENTRIES = 1000;
const LIST_DEFAULT_ENTRIES = 200;

type SftpConfig = NonNullable<ConnectionContext['config']['sftp']>;

type SftpSession = {
  client: Client;
  sftp: SFTPWrapper;
  realRoot: string;
  closed: boolean;
};

export function sftpTools(config: Pick<SftpConfig, 'rootDir' | 'readOnly' | 'maxFileBytes'>): Tool[] {
  const root = normalizeRootDir(config.rootDir);
  const maxMb = (config.maxFileBytes / (1024 * 1024)).toFixed(1);
  const base: Tool[] = [
    parseTool({
      name: 'sftp_list',
      description: `列出远端 SSH 主机允许目录（${root}）下的文件与子目录；超出根目录白名单的访问会被拒绝。`,
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: `相对于 ${root} 的子目录路径（留空或 "/" 表示根目录）`,
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: LIST_MAX_ENTRIES,
            default: LIST_DEFAULT_ENTRIES,
            description: '最多返回条目数',
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    }),
    parseTool({
      name: 'sftp_stat',
      description: `查询远端允许目录（${root}）内文件或目录的大小、类型、权限与修改时间。`,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: `目标文件或目录路径（限定在 ${root} 内）` },
        },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    }),
    parseTool({
      name: 'sftp_read_text',
      description: `按字节偏移分段读取远端 UTF-8 文本或日志（单次上限 ${READ_TEXT_MAX_BYTES / 1024} KiB）；大文件或二进制文件请改用 sftp_download 下载到平台产物库。`,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: `远端文件路径（限定在 ${root} 内）` },
          offset: { type: 'integer', minimum: 0, default: 0, description: '起始字节偏移量' },
          maxBytes: {
            type: 'integer',
            minimum: 1,
            maximum: READ_TEXT_MAX_BYTES,
            default: READ_TEXT_DEFAULT_BYTES,
            description: '本次最多读取字节数',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    }),
    parseTool({
      name: 'sftp_download',
      description: `通过 SFTP 流式下载远端文件到平台产物库（单文件上限 ${maxMb} MiB），返回 artifactId 与 SHA-256，不把文件内容塞入模型上下文。`,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: `远端文件路径（限定在 ${root} 内）` },
          name: { type: 'string', description: '保存到产物库时的文件名（可选，默认取远端文件名）' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    }),
  ];

  if (config.readOnly) return base;

  return [
    ...base,
    parseTool({
      name: 'sftp_upload',
      description: `将平台已授权产物（artifactId）或 UTF-8 文本（content）通过 SFTP 上传到远端允许目录（${root}），单文件上限 ${maxMb} MiB；artifactId 与 content 二选一。`,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: `远端目标文件路径（限定在 ${root} 内）` },
          artifactId: {
            type: 'string',
            format: 'uuid',
            description: '从平台产物库上传的产物 ID（需当前 Agent 已获授权）',
          },
          content: {
            type: 'string',
            description: '直接上传的 UTF-8 文本内容（与 artifactId 二选一）',
          },
          overwrite: {
            type: 'boolean',
            default: false,
            description: '目标已存在时是否允许覆盖（默认 false）',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    }),
    parseTool({
      name: 'sftp_mkdir',
      description: `在远端允许目录（${root}）内创建目录。`,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: `要创建的目录路径（限定在 ${root} 内）` },
          recursive: { type: 'boolean', default: false, description: '是否递归创建父目录' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    }),
    parseTool({
      name: 'sftp_rename',
      description: `在远端允许目录（${root}）内重命名或移动文件/目录；源路径和目标路径均不能超出白名单，且不能移动根目录本身。`,
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: '原路径' },
          to: { type: 'string', description: '新路径' },
        },
        required: ['from', 'to'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    }),
    parseTool({
      name: 'sftp_delete',
      description: `删除远端允许目录（${root}）内的单个文件（不支持递归删除目录，且禁止删除根目录本身）。`,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: `要删除的远端文件路径（限定在 ${root} 内）` },
        },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    }),
  ];
}

export function createSftpAdapter(
  context: ConnectionContext,
  deps: {
    artifacts: ArtifactService;
    authorizeArtifact: (id: string) => Promise<void>;
    persistKnownHost?: (knownHost: string) => Promise<void>;
  },
): ConnectionAdapter {
  const config = context.config.sftp;
  if (!config) throw new AppError('VALIDATION', '内置 SFTP 连接缺少 SFTP 配置');
  const canonicalRoot = normalizeRootDir(config.rootDir);
  const tools = sftpTools(config);
  const lifetime = new AbortController();
  let session: SftpSession | undefined;
  let connecting: Promise<SftpSession> | undefined;

  async function openSession(signal?: AbortSignal): Promise<SftpSession> {
    lifetime.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (session && !session.closed) return session;
    if (connecting) return connecting;
    connecting = connectSftp(
      config!,
      canonicalRoot,
      context.config.connectTimeoutMs,
      lifetime.signal,
      deps.persistKnownHost,
    )
      .then((created) => {
        session = created;
        created.client.once('close', () => {
          created.closed = true;
          if (session === created) session = undefined;
        });
        return created;
      })
      .finally(() => {
        connecting = undefined;
      });
    return connecting;
  }

  return {
    status: () => (session && !session.closed ? 'connected' : 'disconnected'),
    watch: () => () => {},
    async catalog(signal) {
      const current = await openSession(signal);
      // Verify the jailed root directory exists and is accessible during discovery.
      const stat = await sftpStat(current.sftp, current.realRoot);
      if (!stat.isDirectory())
        throw new AppError('VALIDATION', `远端根目录白名单 ${canonicalRoot} 不是目录`, 400);
      return {
        tools,
        prompts: [],
        resources: [],
        templates: [],
        capabilities: { tools: {} },
        serverInfo: { name: 'mcp-platform-sftp', version: '1.0.0' },
        instructions: `通过 SFTP 访问 ${config.username}@${config.host}:${config.port} 的目录 ${canonicalRoot}（${config.readOnly ? '只读模式' : '读写模式'}）。下载大文件请使用 sftp_download 存入平台产物库。`,
      };
    },
    async discover(signal) {
      return (await this.catalog(signal)).tools;
    },
    async request() {
      throw new AppError('SFTP_OPERATION', '内置 SFTP 来源仅提供文件传输工具');
    },
    async check(signal) {
      const current = await openSession(signal);
      const stat = await sftpStat(current.sftp, current.realRoot);
      if (!stat.isDirectory()) throw new Error(`远端根目录 ${canonicalRoot} 不可用`);
    },
    async call(input) {
      const tool = tools.find((item) => item.name === input.name);
      if (!tool) throw new AppError('TOOL_NOT_FOUND', `工具 ${input.name} 不可用或未开启写权限`, 404);
      validateToolValue({ tool, field: 'inputSchema', value: input.arguments });
      const signal = AbortSignal.any([lifetime.signal, ...(input.signal ? [input.signal] : [])]);
      const current = await openSession(signal);
      signal.throwIfAborted();

      switch (input.name) {
        case 'sftp_list':
          return handleList(current, canonicalRoot, input.arguments);
        case 'sftp_stat':
          return handleStat(current, canonicalRoot, input.arguments);
        case 'sftp_read_text':
          return handleReadText(current, canonicalRoot, input.arguments, signal);
        case 'sftp_download':
          return handleDownload(current, canonicalRoot, config, context, deps, input.arguments, signal, input.onprogress);
        case 'sftp_upload':
          return handleUpload(current, canonicalRoot, config, context, deps, input.arguments, signal, input.onprogress);
        case 'sftp_mkdir':
          return handleMkdir(current, canonicalRoot, input.arguments);
        case 'sftp_rename':
          return handleRename(current, canonicalRoot, input.arguments);
        case 'sftp_delete':
          return handleDelete(current, canonicalRoot, input.arguments);
        default:
          throw new AppError('TOOL_NOT_FOUND', `未知 SFTP 工具：${input.name}`, 404);
      }
    },
    async close() {
      lifetime.abort(new Error('SFTP 连接已关闭'));
      const current = session;
      session = undefined;
      if (!current) return;
      current.closed = true;
      try {
        current.sftp.end();
      } catch {
        // Ignore teardown errors.
      }
      try {
        current.client.end();
      } catch {
        // Ignore teardown errors.
      }
    },
  };
}

async function connectSftp(
  config: SftpConfig,
  canonicalRoot: string,
  connectTimeoutMs: number,
  signal: AbortSignal,
  persistKnownHost?: (knownHost: string) => Promise<void>,
): Promise<SftpSession> {
  const client = new Client();
  let observedKnownHost: string | undefined;
  const verifier = createHostVerifier({
    knownHost: config.knownHost,
    trustFirstUse: config.trustFirstUse,
    host: config.host,
    port: config.port,
    onFirstUse: (entry) => {
      observedKnownHost = entry;
    },
  });
  const normalizedKey = `${config.privateKey.replace(/\r\n/g, '\n').trimEnd()}\n`;
  try {
    await assertSafeHostAddress(config.host, { allowPrivate: allowPrivateGeneralEgress() });
  } catch (error) {
    throw new AppError(
      'OUTBOUND_URL_BLOCKED',
      error instanceof Error ? error.message : '安全策略拒绝连接该 SFTP 主机',
      403,
    );
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (error) {
        try {
          client.end();
        } catch {
          // ignore
        }
        reject(error);
      } else {
        resolve();
      }
    };
    const onAbort = () => finish(new Error('SFTP 连接已取消'));
    signal.addEventListener('abort', onAbort, { once: true });
    client.once('ready', () => finish());
    client.once('error', (error) => {
      const hostFailure = verifier.getFailure();
      finish(hostFailure ? new AppError('SSH_HOST_KEY_MISMATCH', hostFailure, 502) : error);
    });
    client.once('close', () => {
      if (!settled) {
        const hostFailure = verifier.getFailure();
        finish(
          hostFailure
            ? new AppError('SSH_HOST_KEY_MISMATCH', hostFailure, 502)
            : new Error('SSH 连接在握手完成前关闭'),
        );
      }
    });
    client.connect({
      host: config.host,
      port: config.port,
      username: config.username,
      privateKey: normalizedKey,
      readyTimeout: Math.max(3_000, connectTimeoutMs || 30_000),
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      hostVerifier: (key: Buffer) => verifier.verify(key),
    });
  });

  const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
    client.sftp((error, wrapper) => {
      if (error) {
        client.end();
        reject(error);
      } else {
        resolve(wrapper);
      }
    });
  });

  // Persist first-observed host key (true TOFU) once handshake & SFTP subsystem succeed.
  if (observedKnownHost && !config.knownHost) {
    config.knownHost = observedKnownHost;
    config.trustFirstUse = false;
    await persistKnownHost?.(observedKnownHost).catch(() => undefined);
  }

  try {
    const realRoot = await sftpRealpath(sftp, canonicalRoot);
    return { client, sftp, realRoot, closed: false };
  } catch (error) {
    client.end();
    throw new AppError(
      'SFTP_ROOT_UNAVAILABLE',
      `无法访问远端根目录白名单 ${canonicalRoot}：${errorMessage(error)}`,
      400,
    );
  }
}

async function resolveVerifiedExisting(session: SftpSession, canonicalRoot: string, inputPath?: string) {
  const jailed = resolveJailedPath(canonicalRoot, inputPath);
  const real = await sftpRealpath(session.sftp, jailed);
  assertWithinRoot(session.realRoot, real);
  return { jailed, real };
}

async function resolveVerifiedParent(session: SftpSession, canonicalRoot: string, inputPath: string) {
  const jailed = resolveJailedPath(canonicalRoot, inputPath);
  const parent = path.posix.dirname(jailed);
  const realParent = await sftpRealpath(session.sftp, parent);
  assertWithinRoot(session.realRoot, realParent);
  const target = path.posix.join(realParent, path.posix.basename(jailed));
  assertWithinRoot(session.realRoot, target);
  return { jailed, realParent, target };
}

function fileKind(stats: Pick<Stats, 'isDirectory' | 'isSymbolicLink' | 'isFile'>) {
  if (stats.isDirectory()) return 'directory';
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isFile()) return 'file';
  return 'other';
}

function toolJson(data: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

async function handleList(
  session: SftpSession,
  canonicalRoot: string,
  args: Record<string, unknown>,
) {
  const input = z
    .object({
      path: z.string().optional(),
      limit: z.number().int().min(1).max(LIST_MAX_ENTRIES).default(LIST_DEFAULT_ENTRIES),
    })
    .strict()
    .parse(args);
  const { jailed, real } = await resolveVerifiedExisting(session, canonicalRoot, input.path);
  const stat = await sftpStat(session.sftp, real);
  if (!stat.isDirectory()) throw new AppError('VALIDATION', `路径 ${input.path ?? '/'} 不是目录`);
  const rawEntries = await sftpReaddir(session.sftp, real);
  rawEntries.sort((a, b) => a.filename.localeCompare(b.filename));
  const truncated = rawEntries.length > input.limit;
  const entries = rawEntries.slice(0, input.limit).map((entry) => ({
    name: entry.filename,
    path: toRelativeDisplayPath(canonicalRoot, path.posix.join(jailed, entry.filename)),
    kind: fileKind(entry.attrs),
    size: entry.attrs.size,
    modifiedAt: new Date(entry.attrs.mtime * 1000).toISOString(),
    mode: (entry.attrs.mode & 0o7777).toString(8).padStart(4, '0'),
  }));
  return toolJson({
    rootDir: canonicalRoot,
    path: toRelativeDisplayPath(canonicalRoot, jailed),
    total: rawEntries.length,
    truncated,
    entries,
  });
}

async function handleStat(
  session: SftpSession,
  canonicalRoot: string,
  args: Record<string, unknown>,
) {
  const input = z.object({ path: z.string().min(1) }).strict().parse(args);
  const { jailed, real } = await resolveVerifiedExisting(session, canonicalRoot, input.path);
  const stat = await sftpStat(session.sftp, real);
  return toolJson({
    path: toRelativeDisplayPath(canonicalRoot, jailed),
    kind: fileKind(stat),
    size: stat.size,
    modifiedAt: new Date(stat.mtime * 1000).toISOString(),
    mode: (stat.mode & 0o7777).toString(8).padStart(4, '0'),
  });
}

async function handleReadText(
  session: SftpSession,
  canonicalRoot: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
) {
  const input = z
    .object({
      path: z.string().min(1),
      offset: z.number().int().min(0).default(0),
      maxBytes: z
        .number()
        .int()
        .min(1)
        .max(READ_TEXT_MAX_BYTES)
        .default(READ_TEXT_DEFAULT_BYTES),
    })
    .strict()
    .parse(args);
  const { jailed, real } = await resolveVerifiedExisting(session, canonicalRoot, input.path);
  const stat = await sftpStat(session.sftp, real);
  if (!stat.isFile()) throw new AppError('VALIDATION', '目标路径不是普通文件');
  if (input.offset >= stat.size) {
    return toolJson({
      path: toRelativeDisplayPath(canonicalRoot, jailed),
      offset: input.offset,
      bytesRead: 0,
      totalSize: stat.size,
      eof: true,
      text: '',
    });
  }
  const length = Math.min(input.maxBytes, stat.size - input.offset);
  const buf = await readRange(session.sftp, real, input.offset, length, signal);
  const text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  return toolJson({
    path: toRelativeDisplayPath(canonicalRoot, jailed),
    offset: input.offset,
    bytesRead: buf.length,
    totalSize: stat.size,
    eof: input.offset + buf.length >= stat.size,
    text,
  });
}

async function handleDownload(
  session: SftpSession,
  canonicalRoot: string,
  config: SftpConfig,
  context: ConnectionContext,
  deps: { artifacts: ArtifactService },
  args: Record<string, unknown>,
  signal: AbortSignal,
  onprogress?: (progress: Progress) => void,
) {
  const input = z
    .object({
      path: z.string().min(1),
      name: z.string().trim().min(1).max(255).optional(),
    })
    .strict()
    .parse(args);
  const { jailed, real } = await resolveVerifiedExisting(session, canonicalRoot, input.path);
  const stat = await sftpStat(session.sftp, real);
  if (!stat.isFile()) throw new AppError('VALIDATION', '仅支持下载普通文件');
  if (stat.size > config.maxFileBytes) {
    throw new AppError(
      'FILE_TOO_LARGE',
      `远端文件大小（${stat.size} 字节）超过此连接单文件上限（${config.maxFileBytes} 字节）`,
      413,
    );
  }
  const storeResult = await deps.artifacts.resultWriter(context.ownerId, context.id);
  const filename = input.name ?? path.posix.basename(jailed);
  const total = stat.size;
  let transferred = 0;

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const nodeStream = session.sftp.createReadStream(real, { highWaterMark: 64 * 1024 });
      const onAbort = () => nodeStream.destroy(new Error('SFTP 下载已取消'));
      signal.addEventListener('abort', onAbort, { once: true });
      nodeStream.on('data', (chunk: Buffer | string) => {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        transferred += bytes.length;
        if (transferred > config.maxFileBytes) {
          nodeStream.destroy(new AppError('FILE_TOO_LARGE', '下载文件超出单文件大小上限', 413));
          return;
        }
        controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        onprogress?.({ progress: transferred, total });
      });
      nodeStream.once('end', () => {
        signal.removeEventListener('abort', onAbort);
        controller.close();
      });
      nodeStream.once('error', (error: Error) => {
        signal.removeEventListener('abort', onAbort);
        controller.error(error);
      });
    },
  });

  const artifact = await storeResult({ name: filename, body });
  return toolJson({
    artifactId: artifact.id,
    name: artifact.name,
    size: artifact.size,
    sha256: artifact.sha256,
    remotePath: toRelativeDisplayPath(canonicalRoot, jailed),
    note: '文件已存入平台产物库，可通过 platform_artifacts_read 或产物下载链接获取。',
  });
}

async function handleUpload(
  session: SftpSession,
  canonicalRoot: string,
  config: SftpConfig,
  context: ConnectionContext,
  deps: { artifacts: ArtifactService; authorizeArtifact: (id: string) => Promise<void> },
  args: Record<string, unknown>,
  signal: AbortSignal,
  onprogress?: (progress: Progress) => void,
) {
  const input = z
    .object({
      path: z.string().min(1),
      artifactId: z.uuid().optional(),
      content: z.string().optional(),
      overwrite: z.boolean().default(false),
    })
    .strict()
    .parse(args);
  if ((input.artifactId ? 1 : 0) + (input.content !== undefined ? 1 : 0) !== 1)
    throw new AppError('VALIDATION', '请二选一提供 artifactId 或 content');

  const { jailed, target } = await resolveVerifiedParent(session, canonicalRoot, input.path);
  if (target === session.realRoot)
    throw new AppError('VALIDATION', '不能把根目录本身作为上传目标文件');

  let existed = false;
  let existingLstat: Awaited<ReturnType<typeof sftpLstat>> | undefined;
  try {
    existingLstat = await sftpLstat(session.sftp, target);
    existed = true;
  } catch (error) {
    const code = (error as { code?: number | string } | null)?.code;
    // SFTP status code 2 (STATUS_CODE.NO_SUCH_FILE) or POSIX ENOENT means target does not exist yet.
    if (code !== 2 && code !== 'ENOENT') throw error;
  }
  if (existingLstat) {
    if (existingLstat.isSymbolicLink()) {
      throw new AppError('PATH_OUTSIDE_ROOT', '禁止向符号链接路径覆盖写入，防止越出根目录限制', 403);
    }
    if (!input.overwrite)
      throw new AppError(
        'FILE_EXISTS',
        `远端文件 ${toRelativeDisplayPath(canonicalRoot, jailed)} 已存在（如需覆盖请设置 overwrite=true）`,
        409,
      );
    if (existingLstat.isDirectory())
      throw new AppError('VALIDATION', '目标路径已存在同名目录，无法覆盖写入');
  }

  let bytesWritten = 0;
  const flags = input.overwrite ? 'w' : 'wx';
  if (input.artifactId) {
    await deps.authorizeArtifact(input.artifactId);
    const blob = await deps.artifacts.blob(context.ownerId, input.artifactId);
    if (blob.size > config.maxFileBytes) {
      throw new AppError(
        'FILE_TOO_LARGE',
        `产物大小（${blob.size} 字节）超过此连接单文件上限（${config.maxFileBytes} 字节）`,
        413,
      );
    }
    bytesWritten = await writeWebStream(
      session.sftp,
      target,
      blob.stream(),
      blob.size,
      config.maxFileBytes,
      signal,
      onprogress,
      flags,
    );
  } else {
    const dataBuffer = Buffer.from(input.content!, 'utf8');
    if (dataBuffer.length > config.maxFileBytes) {
      throw new AppError(
        'FILE_TOO_LARGE',
        `上传内容大小（${dataBuffer.length} 字节）超过此连接单文件上限（${config.maxFileBytes} 字节）`,
        413,
      );
    }
    await writeBuffer(session.sftp, target, dataBuffer, signal, onprogress, flags);
    bytesWritten = dataBuffer.length;
  }

  return toolJson({
    path: toRelativeDisplayPath(canonicalRoot, jailed),
    bytesWritten,
    overwritten: existed,
  });
}

async function handleMkdir(
  session: SftpSession,
  canonicalRoot: string,
  args: Record<string, unknown>,
) {
  const input = z
    .object({
      path: z.string().min(1),
      recursive: z.boolean().default(false),
    })
    .strict()
    .parse(args);
  const jailed = resolveJailedPath(canonicalRoot, input.path);
  if (jailed === canonicalRoot)
    return toolJson({ path: '/', created: false });

  if (!input.recursive) {
    const { target } = await resolveVerifiedParent(session, canonicalRoot, input.path);
    await sftpMkdir(session.sftp, target);
    return toolJson({ path: toRelativeDisplayPath(canonicalRoot, jailed), created: true });
  }

  // Create segments step by step strictly under realRoot.
  const rel = path.posix.relative(canonicalRoot, jailed);
  const segments = rel.split('/').filter(Boolean);
  let cursor = session.realRoot;
  let created = false;
  for (const segment of segments) {
    cursor = path.posix.join(cursor, segment);
    assertWithinRoot(session.realRoot, cursor);
    try {
      const existing = await sftpStat(session.sftp, cursor);
      if (!existing.isDirectory()) throw new AppError('VALIDATION', `路径 ${segment} 已存在且不是目录`);
      const realCursor = await sftpRealpath(session.sftp, cursor);
      assertWithinRoot(session.realRoot, realCursor);
      cursor = realCursor;
    } catch (error) {
      if (error instanceof AppError) throw error;
      await sftpMkdir(session.sftp, cursor);
      created = true;
    }
  }
  return toolJson({ path: toRelativeDisplayPath(canonicalRoot, jailed), created });
}

async function handleRename(
  session: SftpSession,
  canonicalRoot: string,
  args: Record<string, unknown>,
) {
  const input = z.object({ from: z.string().min(1), to: z.string().min(1) }).strict().parse(args);
  const source = await resolveVerifiedExisting(session, canonicalRoot, input.from);
  if (source.real === session.realRoot)
    throw new AppError('VALIDATION', '禁止重命名或移动根目录白名单本身');
  const dest = await resolveVerifiedParent(session, canonicalRoot, input.to);
  if (dest.target === session.realRoot)
    throw new AppError('VALIDATION', '目标路径不能覆盖根目录本身');
  await sftpRename(session.sftp, source.real, dest.target);
  return toolJson({
    from: toRelativeDisplayPath(canonicalRoot, source.jailed),
    to: toRelativeDisplayPath(canonicalRoot, dest.jailed),
  });
}

async function handleDelete(
  session: SftpSession,
  canonicalRoot: string,
  args: Record<string, unknown>,
) {
  const input = z.object({ path: z.string().min(1) }).strict().parse(args);
  const { jailed, target } = await resolveVerifiedParent(session, canonicalRoot, input.path);
  if (target === session.realRoot)
    throw new AppError('VALIDATION', '禁止删除根目录白名单本身');
  const stat = await sftpLstat(session.sftp, target);
  if (stat.isDirectory())
    throw new AppError('VALIDATION', 'sftp_delete 仅支持删除单个文件，不支持删除目录');
  await sftpUnlink(session.sftp, target);
  return toolJson({ path: toRelativeDisplayPath(canonicalRoot, jailed), deleted: true });
}

function sftpRealpath(sftp: SFTPWrapper, p: string): Promise<string> {
  return new Promise((resolve, reject) =>
    sftp.realpath(p, (err, absPath) => (err ? reject(err) : resolve(absPath))),
  );
}
function sftpStat(sftp: SFTPWrapper, p: string): Promise<Stats> {
  return new Promise((resolve, reject) =>
    sftp.stat(p, (err, stats) => (err ? reject(err) : resolve(stats))),
  );
}
function sftpLstat(sftp: SFTPWrapper, p: string): Promise<Stats> {
  return new Promise((resolve, reject) =>
    sftp.lstat(p, (err, stats) => (err ? reject(err) : resolve(stats))),
  );
}
function sftpReaddir(sftp: SFTPWrapper, p: string): Promise<FileEntryWithStats[]> {
  return new Promise((resolve, reject) =>
    sftp.readdir(p, (err, list) => (err ? reject(err) : resolve(list))),
  );
}
function sftpMkdir(sftp: SFTPWrapper, p: string): Promise<void> {
  return new Promise((resolve, reject) => sftp.mkdir(p, (err) => (err ? reject(err) : resolve())));
}
function sftpRename(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  return new Promise((resolve, reject) =>
    sftp.rename(from, to, (err) => (err ? reject(err) : resolve())),
  );
}
function sftpUnlink(sftp: SFTPWrapper, p: string): Promise<void> {
  return new Promise((resolve, reject) => sftp.unlink(p, (err) => (err ? reject(err) : resolve())));
}

function readRange(
  sftp: SFTPWrapper,
  p: string,
  offset: number,
  length: number,
  signal: AbortSignal,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const stream = sftp.createReadStream(p, {
      start: offset,
      end: offset + length - 1,
      highWaterMark: 32 * 1024,
    });
    const onAbort = () => stream.destroy(new Error('SFTP 读取已取消'));
    signal.addEventListener('abort', onAbort, { once: true });
    stream.on('data', (chunk: Buffer | string) =>
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk),
    );
    stream.once('end', () => {
      signal.removeEventListener('abort', onAbort);
      resolve(Buffer.concat(chunks));
    });
    stream.once('error', (error: Error) => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
}

function writeBuffer(
  sftp: SFTPWrapper,
  p: string,
  data: Buffer,
  signal: AbortSignal,
  onprogress?: (progress: Progress) => void,
  flags: 'w' | 'wx' = 'w',
): Promise<void> {
  return new Promise((resolve, reject) => {
    const stream = sftp.createWriteStream(p, { flags, highWaterMark: 64 * 1024 });
    let settled = false;
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => {
      stream.destroy();
      done(new Error('SFTP 上传已取消'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    stream.once('close', () => done());
    stream.once('error', (error: Error) => done(error));

    const chunkSize = 64 * 1024;
    let offset = 0;
    const push = () => {
      while (offset < data.length) {
        if (signal.aborted) return;
        const end = Math.min(offset + chunkSize, data.length);
        const slice = data.subarray(offset, end);
        offset = end;
        onprogress?.({ progress: offset, total: data.length });
        if (!stream.write(slice)) {
          stream.once('drain', push);
          return;
        }
      }
      stream.end();
    };
    push();
  });
}

function writeWebStream(
  sftp: SFTPWrapper,
  p: string,
  readable: ReadableStream<Uint8Array>,
  totalBytes: number,
  maxBytes: number,
  signal: AbortSignal,
  onprogress?: (progress: Progress) => void,
  flags: 'w' | 'wx' = 'w',
): Promise<number> {
  return new Promise((resolve, reject) => {
    const stream = sftp.createWriteStream(p, { flags, highWaterMark: 64 * 1024 });
    const reader = readable.getReader();
    let settled = false;
    let written = 0;
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (error) {
        void reader.cancel(error).catch(() => undefined);
        reject(error);
      } else {
        resolve(written);
      }
    };
    const onAbort = () => {
      const err = new Error('SFTP 上传已取消');
      stream.destroy();
      done(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    stream.once('close', () => done());
    stream.once('error', (error: Error) => done(error));

    void (async () => {
      try {
        while (!settled) {
          if (signal.aborted) return;
          const { done: eof, value } = await reader.read();
          if (eof) {
            stream.end();
            return;
          }
          if (!value || value.byteLength === 0) continue;
          written += value.byteLength;
          if (written > maxBytes) {
            const err = new AppError('FILE_TOO_LARGE', '上传文件超出单文件大小上限', 413);
            stream.destroy();
            done(err);
            return;
          }
          const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          onprogress?.({ progress: written, total: totalBytes });
          if (!stream.write(buf)) {
            await new Promise<void>((res) => stream.once('drain', res));
          }
        }
      } catch (error) {
        const err = error instanceof Error ? error : new Error(errorMessage(error));
        stream.destroy();
        done(err);
      }
    })();
  });
}
