import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { AppError } from '../../shared/errors.js';
import { readResponseBufferWithLimit, readResponseTextWithLimit } from '../../shared/ssrf.js';
import { filesDigest, safeRelativePath } from './packageService.js';

const MAX_DISCOVERY_CACHE_ENTRIES = 100;
const MAX_GITHUB_API_JSON_BYTES = 10 * 1024 * 1024;

export type SkillMarketRepo = {
  id: string;
  name: string;
  repo: string;
  description: string;
};

export const DEFAULT_SKILL_REPOS: readonly SkillMarketRepo[] = [
  {
    id: 'anthropic-skills',
    name: 'Anthropic 官方 Skills',
    repo: 'anthropics/skills',
    description: 'Anthropic 官方开源 Skills 集合（文档处理、前端设计、MCP 开发、工具编排等）',
  },
  {
    id: 'cursor-plugins',
    name: 'Cursor 官方插件 Skills',
    repo: 'cursor/plugins',
    description: 'Cursor 官方插件市场仓库中包含的全部 Skills',
  },
];

export type DiscoveredSkill = {
  id: string;
  name: string;
  slug: string;
  description: string;
  dirPath: string;
  fileCount: number;
  filesPreview: string[];
  commitSha: string;
  repo: string;
  repoUrl: string;
  sourceUrl: string;
};

export type SkillUpdateStatus = {
  skillId: string;
  name: string;
  status: 'up_to_date' | 'update_available' | 'unsupported' | 'error';
  currentRevision: string | null;
  latestRevision?: string;
  repo?: string;
  dirPath?: string;
  summary: string;
};

export type SkillFileDiff = {
  path: string;
  kind: 'added' | 'modified' | 'removed';
  isBinary: boolean;
  beforeText?: string;
  afterText?: string;
  beforeBytes?: number;
  afterBytes?: number;
};

export type SkillUpdatePreview = {
  skillId: string;
  name: string;
  upToDate: boolean;
  currentRevision: string | null;
  latestRevision: string;
  currentDigest: string;
  latestDigest: string;
  sourceUrl: string;
  changes: SkillFileDiff[];
};

function decodeTextSafe(b64: string): { isBinary: boolean; text: string; bytes: number } {
  const buf = Buffer.from(b64, 'base64');
  const len = Math.min(buf.byteLength, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return { isBinary: true, text: '', bytes: buf.byteLength };
  }
  return { isBinary: false, text: buf.toString('utf8'), bytes: buf.byteLength };
}

/** Extracts repo URL and subpath from a stored Skill source URL (stripping any pinned commit SHA). */
export function parseStoredSkillSource(source: string): { repoUrl: string; fullRepo: string; dirPath: string } | null {
  if (!source || !/^https?:\/\/(?:www\.)?github\.com\//i.test(source)) return null;
  try {
    const parsed = parseGitHubSkillTarget(source);
    return {
      repoUrl: `https://github.com/${parsed.owner}/${parsed.repo}`,
      fullRepo: `${parsed.owner}/${parsed.repo}`,
      dirPath: parsed.subpath,
    };
  } catch {
    return null;
  }
}

export type SkillScanResult = {
  owner: string;
  repo: string;
  fullRepo: string;
  ref: string;
  commitSha: string;
  repoUrl: string;
  skills: DiscoveredSkill[];
  cachedAt: string;
};

type ParsedTarget = {
  owner: string;
  repo: string;
  ref?: string;
  subpath: string;
};

type TreeEntry = {
  path: string;
  type: string;
  mode?: string;
  size?: number;
};

const CACHE_TTL_MS = 5 * 60_000;
const MAX_SCANNED_SKILLS = 120;
const MAX_IMPORT_FILES = 300;
const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024;
const MAX_IMPORT_TOTAL_BYTES = 20 * 1024 * 1024;

const VALID_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const OWNER_REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/;

export function normalizeSkillSlug(raw: string, fallback = 'custom-skill'): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  if (cleaned && VALID_SLUG_RE.test(cleaned)) return cleaned.slice(0, 64).replace(/-+$/, '') || fallback;
  return fallback;
}

/**
 * Parses a GitHub repository reference or tree/blob URL into { owner, repo, ref?, subpath }.
 * Accepts:
 * - `owner/repo`
 * - `owner/repo/skills/foo`
 * - `https://github.com/owner/repo`
 * - `https://github.com/owner/repo/tree/main/skills/foo`
 * - `https://github.com/owner/repo/blob/main/skills/foo/SKILL.md`
 */
export function parseGitHubSkillTarget(rawInput: string, explicitPath?: string, explicitRef?: string): ParsedTarget {
  const trimmed = rawInput.trim().replace(/\/+$/, '');
  if (!trimmed) throw new AppError('INVALID_GITHUB_REPO', '请输入 GitHub 仓库地址或 owner/repo', 400);

  let owner = '';
  let repo = '';
  let ref = explicitRef?.trim() || undefined;
  let subpath = explicitPath?.trim().replace(/^\/+|\/+$/g, '') || '';

  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new AppError('INVALID_GITHUB_REPO', 'GitHub 地址格式无效', 400);
    }
    if (url.hostname.toLowerCase() !== 'github.com' && url.hostname.toLowerCase() !== 'www.github.com') {
      throw new AppError('INVALID_GITHUB_REPO', '目前仅支持 github.com 仓库链接', 400);
    }
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2) {
      throw new AppError('INVALID_GITHUB_REPO', 'GitHub 链接缺少 owner/repo 路径', 400);
    }
    owner = parts[0]!;
    repo = parts[1]!.replace(/\.git$/i, '');
    if ((parts[2] === 'tree' || parts[2] === 'blob') && parts.length >= 4) {
      if (!ref) ref = decodeURIComponent(parts[3]!);
      if (!subpath && parts.length >= 5) {
        subpath = parts
          .slice(4)
          .map((p) => decodeURIComponent(p))
          .join('/');
      }
    }
  } else {
    const parts = trimmed.split('/').filter(Boolean);
    if (parts.length < 2) {
      throw new AppError('INVALID_GITHUB_REPO', '请使用 owner/repo 或完整 GitHub URL 格式', 400);
    }
    owner = parts[0]!;
    repo = parts[1]!.replace(/\.git$/i, '');
    if (!subpath && parts.length >= 3) {
      subpath = parts.slice(2).join('/');
    }
  }

  if (
    !OWNER_REPO_SEGMENT.test(owner) ||
    !OWNER_REPO_SEGMENT.test(repo) ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..'
  ) {
    throw new AppError('INVALID_GITHUB_REPO', 'GitHub 仓库名称包含非法字符', 400);
  }

  if (subpath.endsWith('/SKILL.md')) subpath = subpath.slice(0, -'/SKILL.md'.length);
  else if (subpath === 'SKILL.md') subpath = '';

  if (subpath) safeRelativePath(subpath);

  return { owner, repo, ref, subpath };
}

function parseFrontmatter(markdown: string): { name?: string; description?: string; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(markdown);
  if (!match) return { body: markdown };
  try {
    const parsed = parse(match[1]!) as Record<string, unknown> | null;
    return {
      name: typeof parsed?.name === 'string' ? parsed.name.trim() : undefined,
      description: typeof parsed?.description === 'string' ? parsed.description.trim() : undefined,
      body: match[2] ?? '',
    };
  } catch {
    return { body: match[2] ?? '' };
  }
}

function ensureValidSkillMarkdown(markdown: string, slug: string, fallbackDesc: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(markdown);
  if (match) {
    try {
      const parsed = (parse(match[1]!) as Record<string, unknown> | null) ?? {};
      const nextMeta: Record<string, unknown> = {
        ...parsed,
        name: slug,
        description:
          typeof parsed.description === 'string' && parsed.description.trim()
            ? parsed.description.trim()
            : fallbackDesc,
      };
      return `---\n${stringify(nextMeta).trim()}\n---\n${match[2] ?? ''}`;
    } catch {
      // Fall through to wrap clean frontmatter
    }
  }
  return `---\nname: ${slug}\ndescription: ${JSON.stringify(fallbackDesc)}\n---\n\n${markdown}`;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

const githubImportSchema = z
  .object({
    url: z.string().trim().min(1).max(500),
    path: z.string().trim().max(300).optional(),
    ref: z.string().trim().max(120).optional(),
    dependencies: z.array(z.string()).default([]),
  })
  .strict();

export class SkillDiscoveryService {
  private readonly cache = new Map<string, { expiresAt: number; result: SkillScanResult }>();

  constructor(
    private readonly deps: {
      fetch?: typeof globalThis.fetch;
      apiBaseUrl?: string;
      rawBaseUrl?: string;
    } = {},
  ) {}

  private get fetchFn() {
    return this.deps.fetch ?? globalThis.fetch;
  }

  private get apiBase() {
    return (this.deps.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  }

  private get rawBase() {
    return (this.deps.rawBaseUrl ?? 'https://raw.githubusercontent.com').replace(/\/+$/, '');
  }

  private apiHeaders(): Record<string, string> {
    const token = process.env.GITHUB_TOKEN?.trim();
    return {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'mcp-platform-skills/1.0',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  private async fetchJson<T>(url: string, label: string): Promise<T> {
    const response = await this.fetchFn(url, {
      headers: this.apiHeaders(),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404) {
      throw new AppError('SKILL_REPO_NOT_FOUND', `未找到 ${label}，请检查仓库名称或分支是否存在`, 404);
    }
    if (response.status === 403) {
      throw new AppError(
        'GITHUB_RATE_LIMIT',
        `GitHub API 访问受限（HTTP 403，可能触发匿名速率限制），可稍后重试或在环境变量配置 GITHUB_TOKEN`,
        502,
      );
    }
    if (!response.ok) {
      throw new AppError('SKILL_DISCOVERY_FAILED', `读取 ${label} 失败（HTTP ${response.status}）`, 502);
    }
    const text = await readResponseTextWithLimit(
      response,
      MAX_GITHUB_API_JSON_BYTES,
      `GitHub API 响应 ${label} 超过 10 MiB 限制`,
    );
    return JSON.parse(text) as T;
  }

  private async resolveCommitAndTree(target: ParsedTarget): Promise<{
    ref: string;
    commitSha: string;
    blobs: TreeEntry[];
  }> {
    let ref = target.ref;
    if (!ref) {
      const repoInfo = await this.fetchJson<{ default_branch?: string }>(
        `${this.apiBase}/repos/${target.owner}/${target.repo}`,
        `仓库 ${target.owner}/${target.repo}`,
      );
      ref = repoInfo.default_branch || 'main';
    }

    let commitSha = ref;
    if (!/^[a-f0-9]{40}$/i.test(ref)) {
      const commitInfo = await this.fetchJson<{ sha?: string }>(
        `${this.apiBase}/repos/${target.owner}/${target.repo}/commits/${encodeURIComponent(ref)}`,
        `分支或标签 ${ref}`,
      );
      if (!commitInfo.sha || !/^[a-f0-9]{40}$/i.test(commitInfo.sha)) {
        throw new AppError('SKILL_DISCOVERY_FAILED', `无法解析 ${ref} 对应的 Commit SHA`, 502);
      }
      commitSha = commitInfo.sha;
    }

    const treeData = await this.fetchJson<{ tree?: TreeEntry[] }>(
      `${this.apiBase}/repos/${target.owner}/${target.repo}/git/trees/${commitSha}?recursive=1`,
      `${target.owner}/${target.repo} 文件树`,
    );

    const blobs = (treeData.tree ?? []).filter(
      (entry) => entry.type === 'blob' && entry.path && entry.mode !== '120000',
    );
    return { ref, commitSha, blobs };
  }

  private encodeRawPath(filePath: string) {
    return filePath
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
  }

  private async fetchRawBuffer(
    owner: string,
    repo: string,
    commitSha: string,
    filePath: string,
  ): Promise<Buffer> {
    const url = `${this.rawBase}/${owner}/${repo}/${commitSha}/${this.encodeRawPath(filePath)}`;
    const response = await this.fetchFn(url, {
      headers: { 'User-Agent': 'mcp-platform-skills/1.0' },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new AppError('SKILL_FILE_FETCH_FAILED', `下载文件 ${filePath} 失败（HTTP ${response.status}）`, 502);
    }
    try {
      return await readResponseBufferWithLimit(
        response,
        MAX_IMPORT_FILE_BYTES,
        `文件 ${filePath} 超过单文件 5MB 限制`,
      );
    } catch (error) {
      throw new AppError(
        'SKILL_TOO_LARGE',
        error instanceof Error ? error.message : `文件 ${filePath} 超过单文件 5MB 限制`,
        413,
      );
    }
  }

  listCuratedRepos(): readonly SkillMarketRepo[] {
    return DEFAULT_SKILL_REPOS;
  }

  async scanRepo(input: {
    repo: string;
    ref?: string;
    path?: string;
    refresh?: boolean;
  }): Promise<SkillScanResult> {
    const target = parseGitHubSkillTarget(input.repo, input.path, input.ref);
    const cacheKey = `${target.owner}/${target.repo}@${target.ref ?? ''}:${target.subpath}`;
    const cached = this.cache.get(cacheKey);
    if (!input.refresh && cached && cached.expiresAt > Date.now()) {
      return cached.result;
    }

    const { ref, commitSha, blobs } = await this.resolveCommitAndTree(target);
    const prefix = target.subpath ? `${target.subpath}/` : '';

    const skillMdFiles = blobs
      .filter((entry) => {
        if (prefix && !entry.path.startsWith(prefix)) return false;
        return entry.path === 'SKILL.md' || entry.path.endsWith('/SKILL.md');
      })
      .slice(0, MAX_SCANNED_SKILLS);

    const repoUrl = `https://github.com/${target.owner}/${target.repo}`;
    const fullRepo = `${target.owner}/${target.repo}`;

    const discovered = await mapWithConcurrency(skillMdFiles, 8, async (entry) => {
      const dirPath =
        entry.path === 'SKILL.md' ? '' : entry.path.slice(0, -'/SKILL.md'.length);
      const dirPrefix = dirPath ? `${dirPath}/` : '';
      const dirFiles = blobs
        .filter((b) => (dirPrefix ? b.path.startsWith(dirPrefix) : true))
        .map((b) => (dirPrefix ? b.path.slice(dirPrefix.length) : b.path));

      const fallbackDirName = dirPath.split('/').filter(Boolean).pop() ?? target.repo;
      let displayName = fallbackDirName;
      let description = `来自 ${fullRepo} 的 Skill`;

      try {
        const raw = await this.fetchRawBuffer(target.owner, target.repo, commitSha, entry.path);
        const parsed = parseFrontmatter(raw.toString('utf8'));
        if (parsed.name) displayName = parsed.name;
        if (parsed.description) description = parsed.description;
      } catch {
        // Keep fallback metadata so one unreadable file never fails the scan
      }

      const slug = normalizeSkillSlug(displayName, normalizeSkillSlug(fallbackDirName));
      const sourceUrl = dirPath
        ? `${repoUrl}/tree/${commitSha}/${dirPath}`
        : `${repoUrl}/tree/${commitSha}`;

      return {
        id: `${fullRepo}:${dirPath || '.'}`,
        name: displayName,
        slug,
        description,
        dirPath,
        fileCount: dirFiles.length,
        filesPreview: dirFiles.slice(0, 8),
        commitSha,
        repo: fullRepo,
        repoUrl,
        sourceUrl,
      } satisfies DiscoveredSkill;
    });

    const result: SkillScanResult = {
      owner: target.owner,
      repo: target.repo,
      fullRepo,
      ref,
      commitSha,
      repoUrl,
      skills: discovered.sort((a, b) => a.slug.localeCompare(b.slug)),
      cachedAt: new Date().toISOString(),
    };

    if (this.cache.size >= MAX_DISCOVERY_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, result });
    return result;
  }

  /**
   * Smart 1-click GitHub importer: accepts a repo URL, tree/blob URL, or `owner/repo` + optional path,
   * automatically resolves the immutable 40-char commit SHA, and downloads all files in that Skill directory.
   */
  async importFromGitHub(rawInput: unknown) {
    const value = githubImportSchema.parse(rawInput);
    const target = parseGitHubSkillTarget(value.url, value.path, value.ref);
    const { commitSha, blobs } = await this.resolveCommitAndTree(target);

    let dirPath = target.subpath;
    const expectedSkillMd = dirPath ? `${dirPath}/SKILL.md` : 'SKILL.md';
    const hasExactSkill = blobs.some((b) => b.path === expectedSkillMd);

    if (!hasExactSkill) {
      // If the user pasted a repo root that contains exactly 1 SKILL.md, pick it automatically!
      const prefix = dirPath ? `${dirPath}/` : '';
      const candidates = blobs.filter(
        (b) =>
          (!prefix || b.path.startsWith(prefix)) &&
          (b.path === 'SKILL.md' || b.path.endsWith('/SKILL.md')),
      );
      if (candidates.length === 1) {
        const only = candidates[0]!.path;
        dirPath = only === 'SKILL.md' ? '' : only.slice(0, -'/SKILL.md'.length);
      } else if (candidates.length > 1) {
        throw new AppError(
          'MULTIPLE_SKILLS_FOUND',
          `该仓库包含 ${candidates.length} 个 Skills，请先在「Skill 市场」扫描该仓库并选择具体目录一键导入`,
          400,
        );
      } else {
        throw new AppError(
          'INVALID_SKILL',
          `未在 ${dirPath || '仓库根目录'} 中找到 SKILL.md，请确认目录路径`,
          400,
        );
      }
    }

    const dirPrefix = dirPath ? `${dirPath}/` : '';
    const matchingBlobs = blobs.filter((b) => (dirPrefix ? b.path.startsWith(dirPrefix) : true));
    if (matchingBlobs.length > MAX_IMPORT_FILES) {
      throw new AppError('SKILL_TOO_LARGE', `Skill 目录文件数超过 ${MAX_IMPORT_FILES} 限制`, 413);
    }

    let totalBytes = 0;
    const downloaded = await mapWithConcurrency(matchingBlobs, 8, async (blob) => {
      const relPath = safeRelativePath(dirPrefix ? blob.path.slice(dirPrefix.length) : blob.path);
      const buf = await this.fetchRawBuffer(target.owner, target.repo, commitSha, blob.path);
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_IMPORT_TOTAL_BYTES) {
        throw new AppError('SKILL_TOO_LARGE', 'Skill 目录总大小超过 20MB 限制', 413);
      }
      return { relPath, buf };
    });

    const files: Record<string, string> = {};
    for (const item of downloaded) {
      files[item.relPath] = item.buf.toString('base64');
    }

    const rawSkillMd = Buffer.from(files['SKILL.md'] ?? '', 'base64').toString('utf8');
    const parsedMeta = parseFrontmatter(rawSkillMd);
    const dirSlug = dirPath.split('/').filter(Boolean).pop() ?? target.repo;
    const slug = normalizeSkillSlug(parsedMeta.name ?? dirSlug, normalizeSkillSlug(dirSlug));
    const fallbackDesc = `Imported from ${target.owner}/${target.repo}${dirPath ? `/${dirPath}` : ''}`;

    const normalizedSkillMd = ensureValidSkillMarkdown(rawSkillMd, slug, fallbackDesc);
    files['SKILL.md'] = Buffer.from(normalizedSkillMd, 'utf8').toString('base64');

    const repoUrl = `https://github.com/${target.owner}/${target.repo}`;
    return {
      package: {
        name: slug,
        files,
        dependencies: value.dependencies,
      },
      source: dirPath ? `${repoUrl}/tree/${commitSha}/${dirPath}` : repoUrl,
      revision: commitSha,
    };
  }

  /** Batch-checks upstream GitHub commit status for a list of stored Skills (deduped by repo). */
  async checkUpdates(
    skills: readonly {
      id: string;
      name: string;
      source: string;
      revision: string | null;
      digest: string;
    }[],
  ): Promise<Record<string, SkillUpdateStatus>> {
    const updates: Record<string, SkillUpdateStatus> = {};
    const repoMap = new Map<
      string,
      {
        repoUrl: string;
        fullRepo: string;
        items: { id: string; name: string; revision: string | null; dirPath: string }[];
      }
    >();

    for (const skill of skills) {
      const parsed = parseStoredSkillSource(skill.source);
      if (!parsed) {
        updates[skill.id] = {
          skillId: skill.id,
          name: skill.name,
          status: 'unsupported',
          currentRevision: skill.revision,
          summary: '非 GitHub 来源（在线创建或 ZIP 上传）',
        };
        continue;
      }
      const group = repoMap.get(parsed.fullRepo) ?? {
        repoUrl: parsed.repoUrl,
        fullRepo: parsed.fullRepo,
        items: [],
      };
      group.items.push({
        id: skill.id,
        name: skill.name,
        revision: skill.revision,
        dirPath: parsed.dirPath,
      });
      repoMap.set(parsed.fullRepo, group);
    }

    await mapWithConcurrency([...repoMap.values()], 4, async (group) => {
      try {
        const target = parseGitHubSkillTarget(group.repoUrl);
        const { commitSha, blobs } = await this.resolveCommitAndTree(target);
        for (const item of group.items) {
          if (item.revision && item.revision.toLowerCase() === commitSha.toLowerCase()) {
            updates[item.id] = {
              skillId: item.id,
              name: item.name,
              status: 'up_to_date',
              currentRevision: item.revision,
              latestRevision: commitSha,
              repo: group.fullRepo,
              dirPath: item.dirPath,
              summary: '已是上游最新提交',
            };
            continue;
          }
          const expectedSkillMd = item.dirPath ? `${item.dirPath}/SKILL.md` : 'SKILL.md';
          const stillExists = blobs.some((b) => b.path === expectedSkillMd);
          if (!stillExists) {
            updates[item.id] = {
              skillId: item.id,
              name: item.name,
              status: 'error',
              currentRevision: item.revision,
              latestRevision: commitSha,
              repo: group.fullRepo,
              dirPath: item.dirPath,
              summary: `上游目录 ${item.dirPath || '/'} 中已找不到 SKILL.md`,
            };
            continue;
          }
          updates[item.id] = {
            skillId: item.id,
            name: item.name,
            status: 'update_available',
            currentRevision: item.revision,
            latestRevision: commitSha,
            repo: group.fullRepo,
            dirPath: item.dirPath,
            summary: `上游有新提交（${commitSha.slice(0, 8)}），可预览差异后更新`,
          };
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : '检查上游仓库失败';
        for (const item of group.items) {
          updates[item.id] = {
            skillId: item.id,
            name: item.name,
            status: 'error',
            currentRevision: item.revision,
            repo: group.fullRepo,
            dirPath: item.dirPath,
            summary: msg,
          };
        }
      }
    });

    return updates;
  }

  /** Fetches the latest upstream version of a stored GitHub Skill, preserving its name & dependencies. */
  async fetchLatestForSkill(skill: {
    name: string;
    source: string;
    dependencies: string[];
  }) {
    const parsed = parseStoredSkillSource(skill.source);
    if (!parsed) {
      throw new AppError('SKILL_UPDATE_UNSUPPORTED', '仅支持从 GitHub 导入的 Skill 检查或拉取上游更新', 400);
    }
    const latest = await this.importFromGitHub({
      url: parsed.repoUrl,
      path: parsed.dirPath || undefined,
      dependencies: skill.dependencies,
    });
    // Preserve the stored Skill's slug so the new version groups cleanly under the same Skill name
    const rawMd = Buffer.from(latest.package.files['SKILL.md'] ?? '', 'base64').toString('utf8');
    const normalizedMd = ensureValidSkillMarkdown(
      rawMd,
      skill.name,
      `Updated from ${parsed.fullRepo}`,
    );
    latest.package.name = skill.name;
    latest.package.files['SKILL.md'] = Buffer.from(normalizedMd, 'utf8').toString('base64');
    return latest;
  }

  /** Downloads the latest upstream files and returns a file-by-file diff against the stored Skill. */
  async previewSkillUpdate(skill: {
    id: string;
    name: string;
    source: string;
    revision: string | null;
    digest: string;
    dependencies: string[];
    files: Record<string, string>;
  }): Promise<SkillUpdatePreview> {
    const latest = await this.fetchLatestForSkill(skill);
    const nextFiles = latest.package.files;
    const latestDigest = filesDigest(nextFiles);

    const allPaths = [...new Set([...Object.keys(skill.files), ...Object.keys(nextFiles)])].sort(
      (a, b) => (a === 'SKILL.md' ? -1 : b === 'SKILL.md' ? 1 : a.localeCompare(b)),
    );

    const changes: SkillFileDiff[] = [];
    for (const filePath of allPaths) {
      const prevB64 = skill.files[filePath];
      const nextB64 = nextFiles[filePath];
      if (prevB64 === nextB64) continue;

      if (!prevB64 && nextB64) {
        const after = decodeTextSafe(nextB64);
        changes.push({
          path: filePath,
          kind: 'added',
          isBinary: after.isBinary,
          afterText: after.isBinary ? undefined : after.text,
          afterBytes: after.bytes,
        });
      } else if (prevB64 && !nextB64) {
        const before = decodeTextSafe(prevB64);
        changes.push({
          path: filePath,
          kind: 'removed',
          isBinary: before.isBinary,
          beforeText: before.isBinary ? undefined : before.text,
          beforeBytes: before.bytes,
        });
      } else if (prevB64 && nextB64) {
        const before = decodeTextSafe(prevB64);
        const after = decodeTextSafe(nextB64);
        const isBinary = before.isBinary || after.isBinary;
        changes.push({
          path: filePath,
          kind: 'modified',
          isBinary,
          beforeText: isBinary ? undefined : before.text,
          afterText: isBinary ? undefined : after.text,
          beforeBytes: before.bytes,
          afterBytes: after.bytes,
        });
      }
    }

    return {
      skillId: skill.id,
      name: skill.name,
      upToDate: latestDigest === skill.digest,
      currentRevision: skill.revision,
      latestRevision: latest.revision,
      currentDigest: skill.digest,
      latestDigest,
      sourceUrl: latest.source,
      changes,
    };
  }
}
