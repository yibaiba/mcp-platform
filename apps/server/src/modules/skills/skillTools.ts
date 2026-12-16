import { parse } from 'yaml';
import { z } from 'zod';
import type { Tool } from '@platform/mcp';
import type { SkillService } from './skillService.js';
import type { ProfileService } from '../agent-profiles/profileService.js';
import type { Access } from '../permissions/accessService.js';
import { safeRelativePath } from './packageService.js';
import { AppError } from '../../shared/errors.js';

const SKILL_READ_DEFAULT_BYTES = 64 * 1024;
const SKILL_READ_MAX_BYTES = 256 * 1024;
const names = ['platform_skills_catalog', 'platform_skills_read'] as const;

export const isSkillTool = (name: string) => (names as readonly string[]).includes(name);

export function extractSkillDescription(files: Record<string, string>): string {
  const raw = files['SKILL.md'];
  if (!raw) return '';
  try {
    const source = Buffer.from(raw, 'base64').toString('utf8');
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
    if (!frontmatter) return '';
    const parsed = parse(frontmatter[1]!) as { description?: unknown } | null;
    return typeof parsed?.description === 'string' ? parsed.description.trim() : '';
  } catch {
    return '';
  }
}

export async function skillToolset(
  deps: { skills: SkillService; profiles: ProfileService },
  access: Access,
) {
  const profile = await deps.profiles.owned(access.ownerId, access.profileId!);
  const skillIds = profile.skillVersionIds ?? [];
  const tools: Tool[] = skillIds.length
    ? [
        {
          name: names[0],
          description:
            '列出当前 Agent 已挂载的平台 Skills（名称、说明、版本摘要与文件清单）；未挂载到此 Agent 的 Skill 不会列出。',
          inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
        },
        {
          name: names[1],
          description:
            '读取当前 Agent 已挂载 Skill 的 SKILL.md 完整说明或指定附件文件；支持按 id 或 name 定位，并支持分段偏移读取。',
          inputSchema: {
            type: 'object' as const,
            properties: {
              id: { type: 'string', format: 'uuid', description: 'Skill 版本 ID（与 name 二选一）' },
              name: { type: 'string', minLength: 1, description: 'Skill 名称（与 id 二选一）' },
              file: {
                type: 'string',
                default: 'SKILL.md',
                description: 'Skill 包内相对路径（默认 SKILL.md）',
              },
              offset: { type: 'integer', minimum: 0, default: 0, description: '起始字节偏移量' },
              maxBytes: {
                type: 'integer',
                minimum: 1,
                maximum: SKILL_READ_MAX_BYTES,
                default: SKILL_READ_DEFAULT_BYTES,
                description: '最多读取字节数',
              },
              encoding: {
                type: 'string',
                enum: ['utf8', 'base64'],
                default: 'utf8',
                description: '返回编码（文本默认 utf8，二进制文件请用 base64）',
              },
            },
            additionalProperties: false,
          },
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
        },
      ]
    : [];

  return {
    tools,
    handles: isSkillTool,
    async call(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (!isSkillTool(name)) throw new AppError('UNKNOWN_TOOL', '未知 Skill 工具');
      const current = await deps.profiles.owned(access.ownerId, access.profileId!);
      const allowedIds = current.skillVersionIds ?? [];
      if (!allowedIds.length)
        throw new AppError('SKILL_FORBIDDEN', '当前 Agent 未挂载任何平台 Skill', 403);

      const rows = await deps.skills.versions(access.ownerId, allowedIds);

      if (name === names[0]) {
        z.object({}).strict().parse(args);
        const items = rows.map((row) => ({
          id: row.id,
          name: row.name,
          description: extractSkillDescription(row.files),
          digest: row.digest,
          revision: row.revision,
          files: Object.keys(row.files).sort(),
        }));
        return jsonResult({ skills: items });
      }

      const input = z
        .object({
          id: z.uuid().optional(),
          name: z.string().trim().min(1).optional(),
          file: z.string().trim().min(1).default('SKILL.md'),
          offset: z.number().int().min(0).default(0),
          maxBytes: z
            .number()
            .int()
            .min(1)
            .max(SKILL_READ_MAX_BYTES)
            .default(SKILL_READ_DEFAULT_BYTES),
          encoding: z.enum(['utf8', 'base64']).default('utf8'),
        })
        .strict()
        .parse(args);

      if (!input.id && !input.name)
        throw new AppError('VALIDATION', '请提供 Skill 的 id 或 name');

      const matched = input.id
        ? rows.find((row) => row.id === input.id)
        : rows.find((row) => row.name === input.name);
      if (!matched)
        throw new AppError('SKILL_FORBIDDEN', '指定的 Skill 不存在或未挂载到当前 Agent', 403);

      const filePath = safeRelativePath(input.file);
      const rawBase64 = matched.files[filePath];
      if (rawBase64 === undefined)
        throw new AppError('SKILL_FILE_NOT_FOUND', `Skill「${matched.name}」中不存在文件：${filePath}`, 404);

      const buffer = Buffer.from(rawBase64, 'base64');
      const slice = buffer.subarray(input.offset, input.offset + input.maxBytes);
      const content =
        input.encoding === 'base64'
          ? slice.toString('base64')
          : new TextDecoder('utf-8', { fatal: false }).decode(slice);

      return jsonResult({
        id: matched.id,
        name: matched.name,
        digest: matched.digest,
        file: filePath,
        encoding: input.encoding,
        offset: input.offset,
        bytesRead: slice.length,
        totalSize: buffer.length,
        eof: input.offset + slice.length >= buffer.length,
        content,
      });
    },
  };
}

function jsonResult(data: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}
