import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = (value << 8) | n;
  }
  return value >>> 0;
}

function inIpv4Cidr(ipInt: number, baseIp: string, prefixLen: number): boolean {
  const base = ipv4ToInt(baseIp);
  if (base === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (base & mask);
}

/**
 * Classifies an IPv4 or IPv6 literal as cloud-metadata/link-local, loopback, or private/reserved.
 * Handles IPv4-mapped IPv6 addresses (`::ffff:169.254.169.254`, `::ffff:7f00:1`).
 */
export function classifyIpAddress(rawIp: string): 'public' | 'metadata' | 'loopback' | 'private' {
  const trimmed = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0]!.toLowerCase();
  const family = isIP(trimmed);
  if (family === 4) {
    const ipInt = ipv4ToInt(trimmed);
    if (ipInt === null) return 'private';
    if (inIpv4Cidr(ipInt, '169.254.0.0', 16)) return 'metadata';
    if (inIpv4Cidr(ipInt, '127.0.0.0', 8) || inIpv4Cidr(ipInt, '0.0.0.0', 8)) return 'loopback';
    if (
      inIpv4Cidr(ipInt, '10.0.0.0', 8) ||
      inIpv4Cidr(ipInt, '172.16.0.0', 12) ||
      inIpv4Cidr(ipInt, '192.168.0.0', 16) ||
      inIpv4Cidr(ipInt, '100.64.0.0', 10) ||
      inIpv4Cidr(ipInt, '192.0.0.0', 24) ||
      inIpv4Cidr(ipInt, '198.18.0.0', 15) ||
      inIpv4Cidr(ipInt, '224.0.0.0', 4) ||
      inIpv4Cidr(ipInt, '240.0.0.0', 4)
    ) {
      return 'private';
    }
    return 'public';
  }

  if (family === 6) {
    // Check IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
    if (trimmed.startsWith('::ffff:')) {
      const rest = trimmed.slice('::ffff:'.length);
      if (isIP(rest) === 4) return classifyIpAddress(rest);
      const hexParts = rest.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0]!, 16);
        const lo = parseInt(hexParts[1]!, 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          return classifyIpAddress(ipv4);
        }
      }
    }
    if (trimmed === '::1' || trimmed === '::') return 'loopback';
    if (trimmed.startsWith('fe8') || trimmed.startsWith('fe9') || trimmed.startsWith('fea') || trimmed.startsWith('feb')) {
      return 'metadata';
    }
    if (trimmed.startsWith('fc') || trimmed.startsWith('fd') || trimmed.startsWith('ff')) {
      return 'private';
    }
    return 'public';
  }

  return 'private';
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  options?: {
    allowPrivate?: boolean;
    skipDns?: boolean;
  },
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('URL 格式无效');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('仅支持 http:// 或 https:// 协议');
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw new Error('URL 缺少主机名');

  if (host === 'metadata.google.internal' || host === 'metadata.goog' || host === 'metadata') {
    throw new Error('安全策略禁止访问云元数据地址');
  }
  if (!options?.allowPrivate && (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.localhost'))) {
    throw new Error('安全策略禁止访问本机回环地址（如需放行内网，请由管理员配置允许策略）');
  }

  const checkIp = (ip: string) => {
    const kind = classifyIpAddress(ip);
    if (kind === 'metadata') {
      throw new Error('安全策略禁止访问链路本地 / 云元数据 IP（169.254.0.0/16）');
    }
    if (!options?.allowPrivate && (kind === 'loopback' || kind === 'private')) {
      throw new Error(`安全策略禁止访问本机或内网 IP 地址（${ip}）`);
    }
  };

  if (isIP(host)) {
    checkIp(host);
    return url;
  }

  if (!options?.skipDns) {
    let resolved: { address: string }[];
    try {
      resolved = await lookup(host, { all: true, verbatim: true });
    } catch {
      // Let the underlying HTTP client report DNS/network errors cleanly if resolution fails.
      return url;
    }
    for (const entry of resolved) {
      checkIp(entry.address);
    }
  }

  return url;
}
