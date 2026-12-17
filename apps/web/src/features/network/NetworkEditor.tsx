import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import './network.css';
import { useEffect, useState } from 'react';
import { RotateCcw, Sparkles, Zap } from 'lucide-react';
import {
  CHINA_MIRROR_OPTIONS,
  CHINA_RECOMMENDED_MIRRORS,
  networkSave,
  type NetworkView,
  type NetworkSettings,
} from '@platform/contracts';
import { Field, Feedback } from '../../components/shared/Controls.js';
import { Input } from '../../components/ui/input.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { CheckChoice } from '../../components/shared/CheckChoice.js';

const fields: [keyof Omit<NetworkSettings, 'replacePublicSources'>, string, string][] = [
  ['httpProxy', 'HTTP 代理', 'http://127.0.0.1:7890'],
  ['httpsProxy', 'HTTPS 请求代理', '留空使用 HTTP 代理'],
  ['noProxy', 'NO_PROXY', 'localhost,127.0.0.1,[::1],.example.com:443'],
  ['npmRegistry', 'npm 公共镜像（加速 npx / npm MCP）', '留空使用原声明或官方 npmjs.org'],
  ['pythonIndex', 'Python 公共索引（加速 uvx / pip MCP）', 'https://pypi.tuna.tsinghua.edu.cn/simple/'],
  ['githubDownload', 'GitHub 文件与 Skills 下载模板', 'https://gh-proxy.com/{url} 或 {encodedUrl}'],
  ['githubClone', 'GitHub Git 克隆模板（固定 SHA Skill 导入）', 'https://gh-proxy.com/https://github.com/{owner}/{repo}.git'],
  ['githubApi', 'GitHub API 反代基地址（可选）', '留空直连 api.github.com，可填自建反代如 https://gh-api.example.com'],
  ['mcpRegistryMirror', 'MCP 官方 Registry 镜像地址（可选）', '留空直连 registry.modelcontextprotocol.io，可填自建反代'],
];

const QUICK_OPTIONS: Partial<
  Record<keyof NetworkSettings, readonly { label: string; value: string }[]>
> = {
  npmRegistry: CHINA_MIRROR_OPTIONS.npm,
  pythonIndex: CHINA_MIRROR_OPTIONS.python,
  githubDownload: CHINA_MIRROR_OPTIONS.githubDownload,
  githubClone: CHINA_MIRROR_OPTIONS.githubClone,
};

type SecretName = keyof NetworkView['secrets'];
const secretFields: Partial<Record<keyof NetworkSettings, { name: SecretName; label: string }>> = {
  httpProxy: { name: 'httpProxyAuth', label: 'HTTP 代理账号:密码' },
  httpsProxy: { name: 'httpsProxyAuth', label: 'HTTPS 代理账号:密码' },
  githubApi: { name: 'githubApiToken', label: 'GitHub API 独立令牌' },
  githubDownload: { name: 'githubDownloadToken', label: 'GitHub 下载独立令牌' },
  githubClone: { name: 'githubCloneToken', label: 'GitHub Git 独立令牌' },
};

const CHECK_LABELS: Record<string, string> = {
  api: 'GitHub API（市场目录扫描）',
  download: 'GitHub 文件 / Skills 下载',
  git: 'GitHub Git 克隆',
  npm: 'npm 镜像（MCP 安装）',
  python: 'Python / uvx 镜像（MCP 安装）',
  mcpRegistry: 'MCP Registry 镜像',
};

type Check = { kind: string; url: string; ok: boolean; detail: string };

export function NetworkEditor({
  initial,
  save,
  check,
  local = false,
  onDirtyChange,
}: {
  initial: NetworkView;
  save: (value: unknown) => Promise<NetworkView>;
  check: () => Promise<Check[]>;
  local?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [current, setCurrent] = useState(initial);
  const [settings, setSettings] = useState<NetworkSettings>(() => ({
    ...initial.settings,
    mcpRegistryMirror: initial.settings.mcpRegistryMirror ?? '',
  }));
  const [edits, setEdits] = useState<
    Partial<Record<SecretName, { action: 'keep' | 'replace' | 'clear'; value?: string }>>
  >({});
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [results, setResults] = useState<Check[]>([]);

  const sections = [
    {
      title: 'npm / Python 国内镜像源（加速 MCP 服务安装与更新）',
      description:
        '配置后，npx / npm 与 uvx / pip 类型的 MCP 服务安装与版本检查将自动走国内镜像，私有包源及其凭证始终保留。',
      keys: ['npmRegistry', 'pythonIndex'],
    },
    {
      title: 'GitHub 与市场加速（同时加速 Skills 与 MCP 市场）',
      description:
        '同时加速 Anthropic / Cursor 开源 Skill 市场扫描、GitHub 链接一键导入、Cursor MCP 插件市场与 Git 克隆；第三方端点不会自动收到原 GitHub 认证信息。',
      keys: local
        ? ['githubDownload', 'githubClone', 'githubApi']
        : ['githubDownload', 'githubClone', 'githubApi', 'mcpRegistryMirror'],
    },
    {
      title: '通用代理（可选）',
      description: '平台请求及新建子进程使用以下代理。NO_PROXY 中的地址直接连接。',
      keys: ['httpProxy', 'httpsProxy', 'noProxy'],
    },
  ];

  const clearFeedback = () => {
    setNotice('');
    setError(null);
  };
  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice('');
    try {
      await action();
    } catch (error) {
      setError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      setBusy(false);
    }
  };

  const baselineSettings: NetworkSettings = {
    ...current.settings,
    mcpRegistryMirror: current.settings.mcpRegistryMirror ?? '',
  };
  const dirty =
    JSON.stringify(settings) !== JSON.stringify(baselineSettings) ||
    Object.values(edits).some((edit) => edit.action !== 'keep');
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  const applyChinaPreset = () => {
    clearFeedback();
    setSettings((prev) => ({
      ...prev,
      ...CHINA_RECOMMENDED_MIRRORS,
    }));
    setNotice('已填入国内推荐镜像（阿里云 npmmirror + 清华 TUNA PyPI + gh-proxy GitHub 加速），点击底部「保存网络设置」生效。');
  };

  const resetMirrors = () => {
    clearFeedback();
    setSettings((prev) => ({
      ...prev,
      npmRegistry: '',
      pythonIndex: '',
      replacePublicSources: false,
      githubApi: '',
      githubDownload: '',
      githubClone: '',
      mcpRegistryMirror: '',
    }));
    setNotice('已清空镜像设置（保留代理配置），点击底部「保存网络设置」恢复直连官方源。');
  };

  const preview = (template: string) =>
    template
      .replaceAll(
        '{url}',
        'https://raw.githubusercontent.com/anthropics/skills/main/skills/pdf/SKILL.md',
      )
      .replaceAll(
        '{encodedUrl}',
        encodeURIComponent(
          'https://raw.githubusercontent.com/anthropics/skills/main/skills/pdf/SKILL.md',
        ),
      )
      .replaceAll('{owner}', 'anthropics')
      .replaceAll('{repo}', 'skills');

  const activeMirrors = [
    settings.npmRegistry ? 'npm' : null,
    settings.pythonIndex ? 'PyPI' : null,
    settings.githubDownload || settings.githubApi || settings.githubClone ? 'GitHub' : null,
    !local && settings.mcpRegistryMirror ? 'MCP Registry' : null,
  ].filter(Boolean) as string[];

  return (
    <form
      className="form network-editor"
      onChange={clearFeedback}
      onSubmit={(event) => {
        event.preventDefault();
        void act(async () => {
          const parsed = networkSave.parse({ revision: current.revision, settings, secrets: edits });
          const payload = local
            ? {
                ...parsed,
                settings: (({ mcpRegistryMirror: _omit, ...rest }) => rest)(parsed.settings),
              }
            : parsed;
          const saved = await save(payload);
          setCurrent(saved);
          setSettings({
            ...saved.settings,
            mcpRegistryMirror: saved.settings.mcpRegistryMirror ?? '',
          });
          setEdits({});
          setResults([]);
          setNotice(
            local
              ? '已保存。平台通道请断开后重新连接；新请求和新进程使用新设置，已有 MCP 进程保持运行。'
              : '已保存。后续 MCP 市场、Skill 市场拉取与新建子进程即时生效；已有 MCP 与任务保持运行。',
          );
        });
      }}
    >
      {/* 1-Click China Mirror Acceleration Preset Card */}
      <div className="rounded-lg border border-primary/30 bg-primary/5 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Zap size={16} className="text-primary" aria-hidden="true" />
              <strong className="text-sm">国内镜像源一键加速（同时作用于 MCP 与 Skills）</strong>
              {activeMirrors.length > 0 ? (
                <Badge variant="default" className="text-[10px]">
                  已配置：{activeMirrors.join(' · ')}
                </Badge>
              ) : (
                <Badge variant="secondary" className="text-[10px]">
                  当前直连官方源
                </Badge>
              )}
            </div>
            <p className="m-0 mt-1 text-xs text-muted-foreground">
              一键配置阿里云 npmmirror、清华 TUNA PyPI 与 GitHub 文件/克隆加速，同时提速 npx/uvx MCP 安装与 GitHub Skill / 插件市场拉取。
              {local ? '（仅作用于本机设备，凭证不上传平台）' : '（作用于平台服务端；客户端本机可在桌面端单独配置）'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={busy} onClick={applyChinaPreset}>
              <Sparkles size={14} aria-hidden="true" />
              一键填入国内推荐镜像
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || activeMirrors.length === 0}
              onClick={resetMirrors}
            >
              <RotateCcw size={13} aria-hidden="true" />
              恢复直连官方源
            </Button>
          </div>
        </div>
      </div>

      {sections.map((section) => (
        <section className="network-section" key={section.title}>
          <h3>{section.title}</h3>
          <p className="text-muted-foreground">{section.description}</p>
          <div className="form-grid">
            {fields
              .filter(([key]) => section.keys.includes(key))
              .map(([key, label, hint]) => {
                const secret = secretFields[key];
                const presets = QUICK_OPTIONS[key];
                return (
                  <div className="network-setting" key={key}>
                    <Field label={label} hint={hint}>
                      <Input
                        disabled={busy}
                        value={settings[key]}
                        autoComplete="off"
                        onChange={(event) =>
                          setSettings({ ...settings, [key]: event.target.value })
                        }
                      />
                    </Field>
                    {presets ? (
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {presets.map((opt) => {
                          const selected = settings[key] === opt.value;
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                clearFeedback();
                                setSettings({ ...settings, [key]: opt.value });
                              }}
                              className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                                selected
                                  ? 'border-primary bg-primary/15 font-medium text-foreground'
                                  : 'bg-background/60 text-muted-foreground hover:text-foreground'
                              }`}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                        {settings[key] ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              clearFeedback();
                              setSettings({ ...settings, [key]: '' });
                            }}
                            className="rounded-md border border-dashed px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                          >
                            清空
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                    {secret ? (
                      <NetworkSecret
                        name={secret.name}
                        label={secret.label}
                        busy={busy}
                        saved={current.secrets[secret.name]}
                        edit={edits[secret.name]}
                        onChange={(edit) => {
                          clearFeedback();
                          setEdits({ ...edits, [secret.name]: edit });
                        }}
                      />
                    ) : null}
                    {['githubDownload', 'githubClone'].includes(key) && settings[key] ? (
                      <p className="url-preview">
                        {key === 'githubDownload' ? 'Skill / 文件加速预览' : 'Git 克隆加速预览'}：
                        {preview(settings[key])}
                      </p>
                    ) : null}
                  </div>
                );
              })}
          </div>
          {section.keys.includes('npmRegistry') ? (
            <div className="network-source-toggle">
              <CheckChoice
                disabled={busy}
                checked={settings.replacePublicSources}
                onCheckedChange={(checked) => {
                  clearFeedback();
                  setSettings({ ...settings, replacePublicSources: checked });
                }}
              >
                将明确声明的官方公共源（registry.npmjs.org / pypi.org）自动替换为上述国内镜像（私有源保留）
              </CheckChoice>
            </div>
          ) : null}
        </section>
      ))}
      <Feedback error={error} />
      {notice ? <p role="status">{notice}</p> : null}
      <div className="network-save-bar">
        <p role="status" className="draft-state">
          {dirty ? '有未保存的网络与镜像设置' : '网络与镜像设置与已保存版本一致'}
        </p>
        <div className="actions">
          <Button type="submit" disabled={busy}>
            {busy ? '处理中…' : '保存网络设置'}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                setResults(await check());
              })
            }
          >
            检测镜像与网络连通性
          </Button>
        </div>
      </div>
      <div aria-live="polite" className="network-check-results">
        {results.map((result) => (
          <p className="rounded border p-3 text-xs" key={result.kind}>
            <strong>{CHECK_LABELS[result.kind] ?? result.kind}</strong>：
            {result.ok ? '连通正常' : '连接失败'} · {result.detail}
            <br />
            <code className="text-[11px] text-muted-foreground">{result.url}</code>
          </p>
        ))}
      </div>
    </form>
  );
}

type SecretEdit = { action: 'keep' | 'replace' | 'clear'; value?: string };
function NetworkSecret({
  name,
  label,
  saved,
  busy,
  edit,
  onChange,
}: {
  name: SecretName;
  label: string;
  saved: boolean;
  busy: boolean;
  edit?: SecretEdit;
  onChange: (edit: SecretEdit) => void;
}) {
  return (
    <div className="network-secret">
      <Field
        label={`${label}操作`}
        hint={saved ? '已保存，无法回读；可保留、更换或清除。' : '尚未设置'}
      >
        <SelectControl
          disabled={busy}
          value={edit?.action ?? 'keep'}
          onValueChange={(action) => onChange({ action: action as SecretEdit['action'] })}
        >
          <SelectItem value="keep">保留</SelectItem>
          <SelectItem value="replace">更换</SelectItem>
          <SelectItem value="clear">清除</SelectItem>
        </SelectControl>
      </Field>
      {edit?.action === 'replace' ? (
        <Field label={label}>
          <Input
            name={name}
            type="password"
            disabled={busy}
            autoComplete="new-password"
            value={edit.value ?? ''}
            required
            onChange={(event) => onChange({ action: 'replace', value: event.target.value })}
          />
        </Field>
      ) : null}
    </div>
  );
}
