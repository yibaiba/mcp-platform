export type SkillDetail = {
  id: string;
  name: string;
  digest: string;
  source: string;
  revision: string | null;
  createdAt: string;
  dependencies: string[];
  files: Record<string, string>;
};

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function decodeBase64Text(b64: string): { isText: boolean; text: string; byteLength: number } {
  const bytes = base64ToBytes(b64);
  // Treat buffers containing NUL bytes as binary
  const sampleLen = Math.min(bytes.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return { isText: false, text: '', byteLength: bytes.length };
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { isText: true, text, byteLength: bytes.length };
  } catch {
    return { isText: false, text: '', byteLength: bytes.length };
  }
}

export function extractFrontmatterSummary(markdown: string): {
  name?: string;
  description?: string;
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(markdown);
  if (!match) return { body: markdown };
  const lines = match[1]!.split(/\r?\n/);
  let name: string | undefined;
  let description: string | undefined;
  for (const line of lines) {
    const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    const key = m[1]!;
    const rawVal = m[2]!.trim().replace(/^["']|["']$/g, '');
    if (key === 'name') name = rawVal;
    if (key === 'description') description = rawVal;
  }
  return { name, description, body: match[2] ?? '' };
}

export function buildSkillTemplate(slug: string, description: string): string {
  const safeSlug = slug.trim() || 'my-custom-skill';
  const safeDesc = description.trim() || '描述这个 Skill 解决什么问题、何时应触发它。';
  return `---
name: ${safeSlug}
description: ${safeDesc}
---

# ${safeSlug}

## 使用场景
当用户需要完成相关任务时，遵循以下步骤：

1. 明确输入与目标边界
2. 调用所需工具或参考附属文档执行
3. 输出简洁、可验证的最终结论
`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function skillSourceLabel(source: string): string {
  if (source.startsWith('https://github.com/')) return 'GitHub';
  if (source === 'zip') return 'ZIP 导入';
  if (source === 'upload') return '在线创建';
  if (/^https?:\/\//.test(source)) return 'Git';
  return source;
}
