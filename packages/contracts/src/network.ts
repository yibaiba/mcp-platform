import { z } from 'zod';
const endpoint = z.string().refine((value) => {
  if (!value) return true;
  try {
    const url = new URL(value);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.search
    );
  } catch {
    return false;
  }
}, '请输入不含凭证、查询参数或片段的 HTTP(S) 地址');
const template = (kind: 'download' | 'clone') =>
  z.string().refine((value) => {
    if (!value) return true;
    const tokens: string[] = value.match(/\{[^{}]*\}/g) ?? [];
    const allowed: string[] =
      kind === 'download' ? ['{url}', '{encodedUrl}'] : ['{owner}', '{repo}'];
    if (tokens.some((token) => !allowed.includes(token))) return false;
    if (
      kind === 'download' ? tokens.length !== 1 : !allowed.every((token) => tokens.includes(token))
    )
      return false;
    try {
      const url = new URL(
        value
          .replaceAll('{url}', 'https://github.com/owner/repo/archive/ref.zip')
          .replaceAll('{encodedUrl}', 'https%3A%2F%2Fgithub.com%2Fowner%2Frepo')
          .replaceAll('{owner}', 'owner')
          .replaceAll('{repo}', 'repo'),
      );
      return (
        ['http:', 'https:'].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.hash &&
        !/[{}]/.test(url.host) &&
        !value.split('://')[1]?.split('/')[0]?.includes('{')
      );
    } catch {
      return false;
    }
  }, '模板必须有固定 HTTP(S) 主机并使用指定占位符');
export const networkSettings = z
  .object({
    httpProxy: endpoint.default(''),
    httpsProxy: endpoint.default(''),
    noProxy: z.string().default(''),
    npmRegistry: endpoint.default(''),
    pythonIndex: endpoint.default(''),
    replacePublicSources: z.boolean().default(false),
    githubApi: endpoint.default(''),
    githubDownload: template('download').default(''),
    githubClone: template('clone').default(''),
    mcpRegistryMirror: endpoint.default(''),
  })
  .strict();
export type NetworkSettings = z.infer<typeof networkSettings>;

export const CHINA_MIRROR_OPTIONS = {
  npm: [
    { label: '阿里云 npmmirror（推荐）', value: 'https://registry.npmmirror.com' },
    { label: '腾讯云 npm 镜像', value: 'https://mirrors.cloud.tencent.com/npm/' },
    { label: '华为云 npm 镜像', value: 'https://repo.huaweicloud.com/repository/npm/' },
  ],
  python: [
    { label: '清华 TUNA（推荐）', value: 'https://pypi.tuna.tsinghua.edu.cn/simple/' },
    { label: '阿里云 PyPI 镜像', value: 'https://mirrors.aliyun.com/pypi/simple/' },
    { label: '中科大 USTC 镜像', value: 'https://pypi.mirrors.ustc.edu.cn/simple/' },
    { label: '腾讯云 PyPI 镜像', value: 'https://mirrors.cloud.tencent.com/pypi/simple/' },
  ],
  githubDownload: [
    { label: 'gh-proxy.com（推荐）', value: 'https://gh-proxy.com/{url}' },
    { label: 'ghfast.top', value: 'https://ghfast.top/{url}' },
  ],
  githubClone: [
    { label: 'gh-proxy.com Git 加速', value: 'https://gh-proxy.com/https://github.com/{owner}/{repo}.git' },
    { label: 'ghfast.top Git 加速', value: 'https://ghfast.top/https://github.com/{owner}/{repo}.git' },
  ],
} as const;

export const CHINA_RECOMMENDED_MIRRORS: Pick<
  NetworkSettings,
  'npmRegistry' | 'pythonIndex' | 'replacePublicSources' | 'githubDownload' | 'githubClone'
> = {
  npmRegistry: 'https://registry.npmmirror.com',
  pythonIndex: 'https://pypi.tuna.tsinghua.edu.cn/simple/',
  replacePublicSources: true,
  githubDownload: 'https://gh-proxy.com/{url}',
  githubClone: 'https://gh-proxy.com/https://github.com/{owner}/{repo}.git',
};
export const networkSecretNames = [
  'httpProxyAuth',
  'httpsProxyAuth',
  'githubApiToken',
  'githubDownloadToken',
  'githubCloneToken',
] as const;
export type NetworkSecrets = Partial<Record<(typeof networkSecretNames)[number], string>>;
export type NetworkConfig = NetworkSettings & { secrets: NetworkSecrets };
const secretEdit = z.discriminatedUnion('action', [
  z.object({ action: z.literal('keep') }).strict(),
  z.object({ action: z.literal('clear') }).strict(),
  z
    .object({
      action: z.literal('replace'),
      value: z
        .string()
        .min(1)
        .refine((v) => !/[\r\n]/.test(v), '凭证不能包含换行'),
    })
    .strict(),
]);
export const networkSave = z
  .object({
    revision: z.number().int().nonnegative(),
    settings: networkSettings,
    secrets: z.partialRecord(z.enum(networkSecretNames), secretEdit).default({}),
  })
  .strict();
export type NetworkView = {
  revision: number;
  settings: NetworkSettings;
  secrets: Record<(typeof networkSecretNames)[number], boolean>;
};
