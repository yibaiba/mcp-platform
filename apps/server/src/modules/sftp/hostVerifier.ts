import { createHash, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../shared/errors.js';

/** Formats a raw SSH wire-format public key blob as OpenSSH `SHA256:...` fingerprint. */
export function hostKeyFingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

/**
 * Extracts the raw SSH public key blob from a standard OpenSSH `known_hosts` entry:
 * `<host-pattern> <key-type> <base64-key> [comment]`
 * or a bare `<key-type> <base64-key>` pair.
 */
export function parseKnownHostKey(knownHost: string): { keyType: string; key: Buffer } {
  const trimmed = knownHost.trim();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  // Strip optional `@cert-authority` / `@revoked` marker if not supported
  if (tokens[0]?.startsWith('@'))
    throw new AppError('VALIDATION', '暂不支持带 @ 标记的 known_hosts 条目，请使用标准主机公钥行');
  let keyType: string | undefined;
  let base64Key: string | undefined;
  if (tokens.length >= 3) {
    keyType = tokens[1];
    base64Key = tokens[2];
  } else if (tokens.length === 2) {
    keyType = tokens[0];
    base64Key = tokens[1];
  }
  if (!keyType || !base64Key || !/^[A-Za-z0-9@._-]+$/.test(keyType))
    throw new AppError(
      'VALIDATION',
      'known_hosts 格式无效，应为 "<主机> <算法> <Base64公钥>"（可用 ssh-keyscan 获取）',
    );
  const key = Buffer.from(base64Key, 'base64');
  if (key.length < 16 || key.toString('base64').replace(/=+$/, '') !== base64Key.replace(/=+$/, ''))
    throw new AppError('VALIDATION', 'known_hosts 中的 Base64 公钥无效');
  return { keyType, key };
}

/**
 * Builds an ssh2 `hostVerifier` callback with constant-time key verification and clear diagnostics.
 */
export function createHostVerifier(options: { knownHost?: string; trustFirstUse: boolean }) {
  let failure: string | undefined;
  const expected = options.knownHost ? parseKnownHostKey(options.knownHost) : undefined;
  return {
    verify(key: Buffer): boolean {
      if (!expected) {
        if (options.trustFirstUse) return true;
        failure = `未配置 known_hosts 主机指纹且未开启首次信任（远端指纹：${hostKeyFingerprint(key)}）`;
        return false;
      }
      if (key.length === expected.key.length && timingSafeEqual(key, expected.key)) return true;
      failure = `远端 SSH 主机指纹校验失败：期望 ${hostKeyFingerprint(expected.key)}，实际收到 ${hostKeyFingerprint(key)}。请确认未遭遇中间人攻击后再核对 known_hosts。`;
      return false;
    },
    getFailure: () => failure,
  };
}
