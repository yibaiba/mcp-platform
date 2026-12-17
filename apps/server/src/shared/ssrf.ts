import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const BLOCKED_LOOPBACK_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
]);

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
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
 * Parses any valid IPv6 literal (including compressed `::`, full 8-group, and embedded dotted-quad IPv4)
 * into eight 16-bit unsigned integers.
 */
function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw.toLowerCase();
  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1 or 64:ff9b::169.254.169.254) into 2 hex groups
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4Int = ipv4ToInt(addr.slice(lastColon + 1));
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(':');
    const nums: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      nums.push(parseInt(part, 16));
    }
    return nums;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(halves[0]!);
  const right = parseSide(halves[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function classifyIpv4FromGroups(hi: number, lo: number): 'public' | 'metadata' | 'loopback' | 'private' {
  const ipv4 = `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
  return classifyIpAddress(ipv4);
}

/**
 * Classifies any IPv4 or IPv6 literal as cloud-metadata/link-local, loopback, private/reserved, or public.
 * Covers uncompressed IPv6, IPv4-mapped (`::ffff:0:0/96`), IPv4-translated (`::ffff:0:0:0/96`),
 * IPv4-compatible (`::/96`), NAT64 (`64:ff9b::/96` & `64:ff9b:1::/48`), and 6to4 (`2002::/16`).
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
      inIpv4Cidr(ipInt, '192.0.2.0', 24) ||
      inIpv4Cidr(ipInt, '198.18.0.0', 15) ||
      inIpv4Cidr(ipInt, '198.51.100.0', 24) ||
      inIpv4Cidr(ipInt, '203.0.113.0', 24) ||
      inIpv4Cidr(ipInt, '224.0.0.0', 4) ||
      inIpv4Cidr(ipInt, '240.0.0.0', 4)
    ) {
      return 'private';
    }
    return 'public';
  }

  if (family === 6) {
    const g = parseIpv6Groups(trimmed);
    if (!g) return 'private';

    const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    // Unspecified :: or loopback ::1
    if (allZeroPrefix6 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) {
      return 'loopback';
    }
    // Deprecated IPv4-compatible ::w.x.y.z
    if (allZeroPrefix6 && (g[6] !== 0 || g[7]! > 1)) {
      return classifyIpv4FromGroups(g[6]!, g[7]!);
    }
    // IPv4-mapped ::ffff:w.x.y.z
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return classifyIpv4FromGroups(g[6]!, g[7]!);
    }
    // IPv4-translated ::ffff:0:w.x.y.z
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return classifyIpv4FromGroups(g[6]!, g[7]!);
    }
    // NAT64 well-known prefix 64:ff9b::/96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return classifyIpv4FromGroups(g[6]!, g[7]!);
    }
    // Local-use NAT64 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) {
      return 'private';
    }
    // 6to4 2002::/16 embeds IPv4 in groups 1 and 2
    if (g[0] === 0x2002) {
      return classifyIpv4FromGroups(g[1]!, g[2]!);
    }
    // Link-local fe80::/10
    if ((g[0]! & 0xffc0) === 0xfe80) {
      return 'metadata';
    }
    // Unique local fc00::/7, multicast ff00::/8, discard 100::/64, documentation 2001:db8::/32
    if (
      (g[0]! & 0xfe00) === 0xfc00 ||
      (g[0]! & 0xff00) === 0xff00 ||
      (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) ||
      (g[0] === 0x2001 && g[1] === 0x0db8)
    ) {
      return 'private';
    }
    return 'public';
  }

  return 'private';
}

/**
 * Returns whether general self-hosted LAN/loopback egress (direct MCP, OpenAPI, local Ollama embeddings, Git)
 * is allowed. Cloud metadata (`169.254.0.0/16`, `fe80::/10`, `metadata.google.internal`) is ALWAYS blocked.
 * Set `BLOCK_PRIVATE_EGRESS=true` in multi-tenant cloud deployments to block all RFC1918 & loopback egress.
 */
export function allowPrivateGeneralEgress(): boolean {
  return process.env.BLOCK_PRIVATE_EGRESS !== 'true';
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

  // Strip trailing DNS root dots (e.g. `localhost.` or `metadata.google.internal.`)
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) throw new Error('URL 缺少主机名');

  if (BLOCKED_METADATA_HOSTS.has(host)) {
    throw new Error('安全策略禁止访问云元数据地址');
  }
  if (!options?.allowPrivate && (BLOCKED_LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost'))) {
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
      // Fail closed on unresolvable hostnames so DNS glitches cannot bypass IP classification.
      throw new Error(`无法解析目标域名（${host}），安全策略已拒绝出站连接`);
    }
    if (resolved.length === 0) {
      throw new Error(`目标域名（${host}）未返回有效 IP，安全策略已拒绝出站连接`);
    }
    for (const entry of resolved) {
      checkIp(entry.address);
    }
  }

  return url;
}
