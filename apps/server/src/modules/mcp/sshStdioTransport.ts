import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/client';
import { ManagedStdioTransport } from '@platform/mcp';
import type { ConnectionInput } from '@platform/contracts';
import { AppError } from '../../shared/errors.js';
import { allowPrivateGeneralEgress, assertSafeHostAddress } from '../../shared/ssrf.js';
import { parseKnownHostKey } from '../sftp/hostVerifier.js';

const execFileAsync = promisify(execFile);
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** POSIX single-quote escaping: safe against all shell expansion and metacharacters. */
export function posixShellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Builds a POSIX-safe remote exec command without interpolating untrusted shell syntax. */
export function buildRemoteSshCommand(input: {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}): string {
  const envEntries = Object.entries(input.env ?? {});
  for (const [key] of envEntries) {
    if (!ENV_KEY_PATTERN.test(key))
      throw new AppError('VALIDATION', `远端环境变量名不合法：${key}`);
  }
  const execParts: string[] = ['exec'];
  if (envEntries.length > 0) {
    execParts.push('env');
    for (const [key, value] of envEntries) execParts.push(`${key}=${posixShellQuote(value)}`);
  }
  execParts.push(posixShellQuote(input.command));
  for (const arg of input.args ?? []) execParts.push(posixShellQuote(arg));
  const execCommand = execParts.join(' ');
  return input.cwd ? `cd ${posixShellQuote(input.cwd)} && ${execCommand}` : execCommand;
}

export function buildSshArgs(input: {
  host: string;
  port: number;
  username: string;
  keyPath: string;
  knownHostsPath: string;
  strictHostKeyChecking: 'yes' | 'accept-new';
  connectTimeoutSec: number;
  remoteCommand: string;
}): string[] {
  return [
    '-T',
    '-F',
    '/dev/null',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'BatchMode=yes',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'NumberOfPasswordPrompts=0',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    `ConnectTimeout=${Math.max(1, Math.min(300, Math.round(input.connectTimeoutSec)))}`,
    '-o',
    `StrictHostKeyChecking=${input.strictHostKeyChecking}`,
    '-o',
    `UserKnownHostsFile=${input.knownHostsPath}`,
    '-i',
    input.keyPath,
    '-p',
    String(input.port),
    '--',
    `${input.username}@${input.host}`,
    input.remoteCommand,
  ];
}

function resolveSshBinary(): string {
  if (process.env.SSH_BINARY?.trim()) return process.env.SSH_BINARY.trim();
  if (process.platform === 'win32') {
    const systemOpenSsh = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
    if (existsSync(systemOpenSsh)) return systemOpenSsh;
  }
  return 'ssh';
}

async function lockPrivateKeyPermissions(keyPath: string) {
  if (process.platform === 'win32') {
    const account = userInfo().username || process.env.USERNAME;
    if (account) {
      await execFileAsync('icacls', [keyPath, '/inheritance:r', '/grant:r', `${account}:(R)`], {
        windowsHide: true,
      });
    }
    return;
  }
  await chmod(keyPath, 0o600);
}

/**
 * Runs a remote stdio MCP server over OpenSSH using an ephemeral 0600 private key file
 * inside a per-session temp directory that is removed on exit/close.
 */
export class SshStdioTransport implements Transport {
  readonly stderr = new PassThrough();
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private inner?: ManagedStdioTransport;
  private tempDir?: string;
  private knownHostsPath?: string;
  private knownHostPersisted = false;
  private stopping?: Promise<void>;

  constructor(
    private readonly config: ConnectionInput,
    private readonly options?: { onKnownHostObserved?: (knownHost: string) => void | Promise<void> },
  ) {}

  async start() {
    if (this.inner) throw new Error('SSH 托管进程已启动');
    const ssh = this.config.ssh;
    if (!ssh || !this.config.command)
      throw new AppError('VALIDATION', 'ssh-stdio 缺少 SSH 连接配置或启动命令');
    if (!ssh.knownHost && !ssh.trustFirstUse)
      throw new AppError('SSH_HOST_KEY_MISMATCH', '未配置 known_hosts 主机指纹且未开启首次信任', 403);
    try {
      await assertSafeHostAddress(ssh.host, { allowPrivate: allowPrivateGeneralEgress() });
    } catch (error) {
      throw new AppError(
        'OUTBOUND_URL_BLOCKED',
        error instanceof Error ? error.message : '安全策略拒绝连接该 SSH 主机',
        403,
      );
    }

    const remoteCommand = buildRemoteSshCommand({
      command: this.config.command,
      args: this.config.args,
      env: this.config.env,
      cwd: this.config.cwd,
    });

    const tempDir = await mkdtemp(join(tmpdir(), 'mcp-ssh-'));
    this.tempDir = tempDir;
    try {
      if (process.platform !== 'win32') await chmod(tempDir, 0o700);
      const keyPath = join(tempDir, 'id_key');
      const knownHostsPath = join(tempDir, 'known_hosts');
      this.knownHostsPath = knownHostsPath;
      const normalizedKey = `${ssh.privateKey.replace(/\r\n/g, '\n').trimEnd()}\n`;
      await writeFile(keyPath, normalizedKey, { mode: 0o600, encoding: 'utf8' });
      await lockPrivateKeyPermissions(keyPath);
      await writeFile(knownHostsPath, ssh.knownHost ? `${ssh.knownHost.trim()}\n` : '', {
        mode: 0o600,
        encoding: 'utf8',
      });

      const args = buildSshArgs({
        host: ssh.host,
        port: ssh.port,
        username: ssh.username,
        keyPath,
        knownHostsPath,
        strictHostKeyChecking: ssh.knownHost ? 'yes' : 'accept-new',
        connectTimeoutSec: Math.max(5, Math.ceil((this.config.connectTimeoutMs ?? 30_000) / 1000)),
        remoteCommand,
      });

      const inner = new ManagedStdioTransport({
        command: resolveSshBinary(),
        args,
        shutdownGraceMs: this.config.lifecycle.shutdownGraceMs,
      });
      this.inner = inner;
      inner.stderr.pipe(this.stderr);
      inner.onmessage = (message) => {
        void this.captureLearnedKnownHost();
        this.onmessage?.(message);
      };
      inner.onerror = (error) => this.onerror?.(error);
      inner.onclose = () => {
        void this.captureLearnedKnownHost().finally(() => void this.cleanupTempDir());
        this.onclose?.();
      };
      await inner.start();
    } catch (error) {
      await this.cleanupTempDir();
      this.inner = undefined;
      throw error;
    }
  }

  async send(message: JSONRPCMessage) {
    if (!this.inner) throw new Error('SSH 托管进程尚未启动');
    await this.inner.send(message);
  }

  close() {
    return (this.stopping ??= this.terminate());
  }

  private async terminate() {
    try {
      await this.inner?.close();
    } finally {
      this.inner = undefined;
      await this.captureLearnedKnownHost();
      await this.cleanupTempDir();
      this.stderr.end();
    }
  }

  private async captureLearnedKnownHost() {
    if (this.knownHostPersisted) return;
    const ssh = this.config.ssh;
    const path = this.knownHostsPath;
    if (!ssh || ssh.knownHost || !ssh.trustFirstUse || !path) return;
    try {
      const content = await readFile(path, 'utf8');
      const line = content
        .split(/\r?\n/)
        .map((item) => item.trim())
        .find((item) => item.length > 0 && !item.startsWith('#'));
      if (!line) return;
      parseKnownHostKey(line);
      this.knownHostPersisted = true;
      ssh.knownHost = line;
      ssh.trustFirstUse = false;
      await this.options?.onKnownHostObserved?.(line);
    } catch {
      // Ignore if file has not been written yet or contains an unreadable entry.
    }
  }

  private async cleanupTempDir() {
    const dir = this.tempDir;
    if (!dir) return;
    this.tempDir = undefined;
    this.knownHostsPath = undefined;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
