import { useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { ChevronDown, SlidersHorizontal } from 'lucide-react';
import { nameNeedsToolPrefix, parseArgumentLines } from '@platform/contracts';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/ui/collapsible.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { SelectItem } from '../../components/ui/select.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { CheckChoice } from '../../components/shared/CheckChoice.js';
import { Field, Form, value } from '../../components/shared/Controls.js';
import { api, json, type Device } from '../../lib/api.js';
import { useMe } from '../../lib/me.js';
import { parseJsonObject } from './jsonField.js';
import { ArgumentsField } from './ArgumentsField.js';
import { connectNow, type ConnectOutcome } from './connectNow.js';
import { ToolPrefixField } from './ToolPrefixField.js';
import { KeyValueEditor, readKeyValues } from './KeyValueEditor.js';
import { SshStdioRiskBanner } from './SshStdioRiskBanner.js';

const idOf = (value: unknown) =>
  value && typeof value === 'object' && 'id' in value && typeof value.id === 'string'
    ? value.id
    : undefined;

const IDLE_PRESETS = [
  { label: '5 分钟', seconds: '300' },
  { label: '15 分钟', seconds: '900' },
  { label: '关闭', seconds: '' },
] as const;

export function ConnectionForm({
  devices,
  onSaved,
  onConnected,
  initialDeviceId,
  save,
}: {
  devices: Device[];
  onSaved?: (result: unknown) => void;
  /** Set to save and connect in one step; the outcome says whether connecting worked. */
  onConnected?: (outcome: ConnectOutcome) => void;
  initialDeviceId?: string;
  save?: (config: Record<string, unknown>) => Promise<unknown>;
}) {
  const [adapter, setAdapter] = useState(initialDeviceId ? 'device' : 'direct');
  const [transport, setTransport] = useState(initialDeviceId ? 'stdio' : 'http');
  const [mode, setMode] = useState('existing');
  const [sshRiskAck, setSshRiskAck] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [identityMode, setIdentityMode] = useState<'shared' | 'independent'>('shared');
  const [pinToolDefinitions, setPinToolDefinitions] = useState(false);
  const [idleTimeoutSec, setIdleTimeoutSec] = useState('');
  const [secondarySummary, setSecondarySummary] = useState({
    toolPrefix: '',
    cwd: '',
    hasHeaders: false,
    hasEnv: false,
    hasExtraJson: false,
  });
  const advancedRef = useRef<HTMLDivElement>(null);
  // What the tool-prefix suggestion is based on, kept in sync while the user types.
  const [draft, setDraft] = useState({ name: '', url: '', command: '', args: '' });
  // Platform-host stdio is admin-only behind PLATFORM_STDIO_ENABLED; ssh-stdio is admin-only.
  const me = useMe().data;
  const isAdmin = me?.role === 'admin';
  const hostStdio = Boolean(me?.hostStdio);
  const stdioAllowed = adapter === 'device' || hostStdio;
  const activeDevices = devices.filter((device) => !device.revoked);
  const isSshStdio = adapter === 'direct' && transport === 'ssh-stdio';
  const isStdioLike = transport === 'stdio' || isSshStdio;
  const needsCommand = isStdioLike || (adapter === 'device' && mode === 'managed');

  const syncSecondarySummary = () => {
    requestAnimationFrame(() => {
      const root = advancedRef.current;
      if (!root) return;
      const read = (selector: string) =>
        (root.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null)?.value ?? '';
      const rawJson = read('textarea[name="advanced"]').trim();
      const hasExtraJson = Boolean(rawJson && rawJson !== '{}');
      setSecondarySummary({
        toolPrefix: read('input[name="toolPrefix"]').trim(),
        cwd: read('input[name="cwd"]').trim(),
        hasHeaders: Boolean(read('input[name="headers"]').trim()),
        hasEnv: Boolean(read('input[name="env"]').trim()),
        hasExtraJson,
      });
    });
  };

  const activeOverrides: string[] = [];
  if (secondarySummary.toolPrefix) activeOverrides.push(`前缀 ${secondarySummary.toolPrefix}`);
  if (identityMode === 'independent') activeOverrides.push('独立身份');
  if (idleTimeoutSec.trim()) activeOverrides.push(`闲置 ${idleTimeoutSec.trim()}s 休眠`);
  if (pinToolDefinitions) activeOverrides.push('防篡改锁定');
  if (needsCommand && secondarySummary.cwd) activeOverrides.push('自定义目录');
  if (!isStdioLike && secondarySummary.hasHeaders) activeOverrides.push('请求头');
  if (needsCommand && secondarySummary.hasEnv) activeOverrides.push('环境变量');
  if (secondarySummary.hasExtraJson) activeOverrides.push('高级 JSON');
  const needsPrefixHint = !secondarySummary.toolPrefix && nameNeedsToolPrefix(draft.name);

  async function submit(data: FormData) {
    if (isSshStdio && !sshRiskAck)
      throw new Error('请先勾选确认已阅读并了解 SSH 密钥远端命令模式的安全风险');
    const extra = parseJsonObject(value(data, 'advanced'), '高级配置');
    const env = needsCommand ? readKeyValues(data, 'env') : undefined;
    const headers = !isStdioLike ? readKeyValues(data, 'headers') : undefined;
    const sshKnownHost = isSshStdio ? value(data, 'sshKnownHost').trim() : '';
    const sshTrustFirstUse = isSshStdio && data.has('sshTrustFirstUse');
    if (isSshStdio && !sshKnownHost && !sshTrustFirstUse)
      throw new Error('请填写远端主机公钥指纹（known_hosts），或勾选首次连接自动信任（TOFU）');
    const sshPortRaw = isSshStdio ? Number(value(data, 'sshPort') || '22') : 22;
    const idleRaw = value(data, 'idleTimeoutSec').trim();
    let idleTimeoutMs: number | undefined;
    if (idleRaw) {
      const parsed = Number(idleRaw);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error('空闲休眠时间必须是大于等于 1 的秒数');
      }
      idleTimeoutMs = Math.round(parsed * 1000);
    }
    const extraLifecycle =
      extra.lifecycle && typeof extra.lifecycle === 'object' && !Array.isArray(extra.lifecycle)
        ? (extra.lifecycle as Record<string, unknown>)
        : undefined;
    const cwd = needsCommand ? value(data, 'cwd').trim() : '';
    const config = {
      ...extra,
      // Rows win over the same key pasted into the JSON field.
      ...(env ? { env: { ...(extra.env as object), ...env } } : {}),
      ...(headers ? { headers: { ...(extra.headers as object), ...headers } } : {}),
      name: value(data, 'name'),
      toolPrefix: value(data, 'toolPrefix') || undefined,
      adapter,
      transport,
      mode: isStdioLike ? 'managed' : mode,
      deviceId: adapter === 'device' ? value(data, 'deviceId') : undefined,
      url: !isStdioLike ? value(data, 'url') : undefined,
      command: needsCommand ? value(data, 'command') || undefined : undefined,
      args: needsCommand ? parseArgumentLines(value(data, 'args')) : [],
      ...(cwd ? { cwd } : {}),
      ...(isSshStdio
        ? {
            ssh: {
              host: value(data, 'sshHost').trim(),
              port: Number.isFinite(sshPortRaw) ? sshPortRaw : 22,
              username: value(data, 'sshUsername').trim(),
              privateKey: value(data, 'sshPrivateKey'),
              ...(sshKnownHost ? { knownHost: sshKnownHost } : {}),
              trustFirstUse: sshTrustFirstUse,
            },
          }
        : {}),
      identityMode,
      pinToolDefinitions: data.has('pinToolDefinitions'),
      ...(idleTimeoutMs !== undefined
        ? {
            lifecycle: {
              startup: 'eager',
              shutdownGraceMs: 5000,
              ...extraLifecycle,
              idleTimeoutMs,
            },
          }
        : {}),
    };
    const created = save
      ? await save(config)
      : await api('/connections', { method: 'POST', body: json(config) });
    onSaved?.(created);
    const id = idOf(created);
    if (onConnected && id) onConnected(await connectNow(id));
  }

  return (
    <Form
      label={onConnected ? '保存并连接' : '保存连接'}
      submit={submit}
      onInvalid={(event) => {
        const input = event.target as HTMLInputElement;
        if (advancedOpen || !advancedRef.current?.contains(input)) return;
        event.preventDefault();
        setAdvancedOpen(true);
        requestAnimationFrame(() => {
          input.focus();
          input.reportValidity();
        });
      }}
    >
      <div
        className="form-grid"
        onChange={(event) => {
          const target = event.target as HTMLInputElement;
          if (target.name in draft) setDraft((old) => ({ ...old, [target.name]: target.value }));
        }}
      >
        <Field label="连接名称">
          <Input name="name" placeholder="例如：文档搜索" required />
        </Field>
        {initialDeviceId ? null : (
          <Field label="运行位置">
            <SelectControl
              value={adapter}
              onValueChange={(next) => {
                setAdapter(next);
                setTransport(next === 'device' ? 'stdio' : 'http');
                setMode('existing');
                setSshRiskAck(false);
              }}
            >
              <SelectItem value="direct">平台服务器</SelectItem>
              <SelectItem value="device">我的设备（设备连接器）</SelectItem>
              <SelectItem value="pi">Pi 桥接（高级，无需模型）</SelectItem>
            </SelectControl>
          </Field>
        )}
        {adapter === 'device' ? (
          activeDevices.length ? (
            <Field label="运行在哪台设备">
              <SelectControl
                name="deviceId"
                defaultValue={initialDeviceId ?? activeDevices[0]?.id}
                required
              >
                {activeDevices.map((device) => (
                  <SelectItem value={device.id} key={device.id}>
                    {device.name} · {device.online ? '在线' : '离线'}
                  </SelectItem>
                ))}
              </SelectControl>
            </Field>
          ) : (
            <p role="status" className="attention text-sm">
              还没有设备 · <Link to="/devices">添加设备</Link>
              ：在要运行命令的电脑上装好连接器后再回来。
            </p>
          )
        ) : null}
        {adapter === 'device' ? (
          <Field label="连接方式">
            <SelectControl
              value={transport === 'stdio' ? 'stdio' : mode === 'managed' ? 'managed' : 'existing'}
              onValueChange={(next) => {
                setTransport(next === 'stdio' ? 'stdio' : 'http');
                setMode(next === 'managed' ? 'managed' : 'existing');
              }}
            >
              <SelectItem value="stdio">运行本地命令（stdio）</SelectItem>
              <SelectItem value="existing">连接这台电脑上已有的 HTTP 服务</SelectItem>
              <SelectItem value="managed">启动命令并连接它提供的 HTTP 服务</SelectItem>
            </SelectControl>
          </Field>
        ) : (
          <Field
            label="连接方式"
            hint={
              adapter === 'direct' && isAdmin
                ? '远程地址：服务已在网上运行；SSH 密钥远端命令：仅管理员可用，由平台用专用 SSH 私钥连出执行远端命令（高风险）。'
                : '远程地址：服务已在网上运行；本地命令：由平台启动一个进程。'
            }
          >
            <SelectControl
              value={transport}
              onValueChange={(next) => {
                setTransport(next);
                setSshRiskAck(false);
              }}
            >
              <SelectItem value="http">远程地址（Streamable HTTP）</SelectItem>
              <SelectItem value="sse">远程地址（HTTP + SSE，旧版）</SelectItem>
              {stdioAllowed ? <SelectItem value="stdio">本地命令（stdio）</SelectItem> : null}
              {adapter === 'direct' && isAdmin ? (
                <SelectItem value="ssh-stdio">SSH 密钥远端命令（ssh-stdio · 高风险）</SelectItem>
              ) : null}
            </SelectControl>
          </Field>
        )}
        {isSshStdio ? (
          <>
            <SshStdioRiskBanner />
            <Field label="SSH 主机" hint="目标 Linux / SSH 服务器内网 IP 或域名，切勿以 - 开头">
              <Input name="sshHost" placeholder="例如：10.0.0.15" required autoComplete="off" />
            </Field>
            <Field label="SSH 端口">
              <Input name="sshPort" type="number" min={1} max={65535} defaultValue={22} required />
            </Field>
            <Field label="SSH 用户名" hint="请使用受限专用低权限账号，严禁使用 root">
              <Input name="sshUsername" placeholder="例如：mcp_runner" required autoComplete="off" />
            </Field>
            <div className="sm:col-span-2">
              <Field
                label="SSH 私钥（PEM / OpenSSH 格式）"
                hint="加密存储于平台数据库，保存后不可再查看，导出配置时自动脱敏为 secretRef。"
              >
                <Textarea
                  name="sshPrivateKey"
                  rows={5}
                  spellCheck={false}
                  placeholder="粘贴专用 SSH 私钥全文（支持 OpenSSH / PEM 私钥）"
                  required
                />
              </Field>
            </div>
            <div className="sm:col-span-2">
              <Field
                label="远端主机公钥指纹（known_hosts，强烈推荐）"
                hint="在目标机或跳板机运行 ssh-keyscan -p <端口> <主机> 获取单行公钥；留空时必须显式勾选下方「首次自动信任」。"
              >
                <Input
                  name="sshKnownHost"
                  placeholder="例如：10.0.0.15 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA..."
                  autoComplete="off"
                />
              </Field>
            </div>
            <div className="sm:col-span-2">
              <CheckChoice name="sshTrustFirstUse" value="true">
                未填写 known_hosts 时，首次连接自动信任主机指纹（TOFU，仅限可信内网，公网存在中间人风险）
              </CheckChoice>
            </div>
          </>
        ) : null}
        {!isStdioLike ? (
          <Field
            label="MCP 地址"
            hint={
              adapter === 'device'
                ? '从那台电脑访问的地址，例如 http://127.0.0.1:3000/mcp'
                : undefined
            }
          >
            <Input name="url" type="url" placeholder="https://mcp.example.com/mcp" required />
          </Field>
        ) : null}
        {needsCommand ? (
          <>
            <Field
              label="启动命令"
              hint={
                isSshStdio
                  ? '命令通过 SSH 在目标远端主机上运行；该主机必须已安装对应程序。'
                  : adapter === 'device'
                    ? '命令在所选设备上运行；该设备必须已安装程序。'
                    : '命令在平台服务器上运行；Docker 部署时在 server 容器内运行，程序需预先安装。'
              }
            >
              <Input name="command" placeholder="npx / uvx / 可执行文件路径" required />
            </Field>
            {adapter !== 'device' && transport === 'stdio' ? (
              <SandboxNote sandbox={me?.stdioSandbox} />
            ) : null}
            <ArgumentsField />
          </>
        ) : null}
      </div>

      {isSshStdio ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3">
          <CheckChoice
            name="sshRiskAck"
            value="true"
            checked={sshRiskAck}
            onCheckedChange={setSshRiskAck}
          >
            <strong>我已阅读并了解上述安全风险</strong>
            ，确认使用受限专用低权限账号与专用 SSH 密钥接入目标主机
          </CheckChoice>
        </div>
      ) : null}

      <Collapsible
        open={advancedOpen}
        onOpenChange={setAdvancedOpen}
        className="rounded-lg border border-border/80 bg-muted/15 px-3.5 py-2.5"
      >
        <CollapsibleTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              className="group flex h-auto w-full flex-wrap items-center justify-between gap-2 px-0 py-1 text-left"
            />
          }
        >
          <span className="inline-flex items-center gap-2 text-sm font-medium text-foreground">
            <ChevronDown
              className="size-4 -rotate-90 text-muted-foreground transition-transform group-data-panel-open:rotate-0"
              aria-hidden="true"
            />
            <SlidersHorizontal className="size-3.5 text-muted-foreground" aria-hidden="true" />
            高级设置
          </span>
          <span className="flex flex-wrap items-center gap-1.5">
            {activeOverrides.length > 0 ? (
              <Badge variant="secondary" className="font-normal">
                {activeOverrides.length} 项自定义 ·{' '}
                {activeOverrides.slice(0, 2).join('、')}
                {activeOverrides.length > 2 ? '…' : ''}
              </Badge>
            ) : (
              <Badge variant="outline" className="font-normal text-muted-foreground">
                默认配置
              </Badge>
            )}
            {needsPrefixHint ? (
              <Badge variant="outline" className="border-amber-500/40 font-normal text-amber-700 dark:text-amber-300">
                建议设英文前缀
              </Badge>
            ) : null}
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent keepMounted className="pt-4 data-closed:hidden">
          <div
            ref={advancedRef}
            className="grid gap-4"
            onChange={syncSecondarySummary}
            onClick={syncSecondarySummary}
          >
            <ToolPrefixField
              source={{
                name: draft.name,
                url: !isStdioLike ? draft.url : undefined,
                command: needsCommand ? draft.command : undefined,
                args: needsCommand ? parseArgumentLines(draft.args) : undefined,
              }}
            />

            <div className="form-grid">
              <Field
                label="上游身份隔离模式"
                hint="默认复用连接账号；多密钥或多用户独立凭据场景可选按调用凭证隔离。"
              >
                <SelectControl
                  name="identityMode"
                  value={identityMode}
                  onValueChange={(next) => setIdentityMode(next as 'shared' | 'independent')}
                >
                  <SelectItem value="shared">复用连接账号（默认）</SelectItem>
                  <SelectItem value="independent">按调用凭证独立授权</SelectItem>
                </SelectControl>
              </Field>
              <div className="space-y-1.5">
                <Field
                  label="空闲休眠时间（秒，可选）"
                  hint="Scale-to-Zero：无调用超过此时长自动休眠释放进程/内存，下次调用自动唤醒；留空保持常驻。"
                >
                  <Input
                    name="idleTimeoutSec"
                    type="number"
                    min={1}
                    placeholder="例如：300（留空不自动休眠）"
                    value={idleTimeoutSec}
                    onChange={(event) => setIdleTimeoutSec(event.target.value)}
                  />
                </Field>
                <div className="flex flex-wrap gap-1.5">
                  {IDLE_PRESETS.map((preset) => (
                    <Button
                      key={preset.label}
                      type="button"
                      size="xs"
                      variant={idleTimeoutSec === preset.seconds ? 'secondary' : 'outline'}
                      onClick={() => setIdleTimeoutSec(preset.seconds)}
                    >
                      {preset.label}
                    </Button>
                  ))}
                </div>
              </div>
            </div>

            {needsCommand ? (
              <Field label="工作目录（可选）">
                <Input
                  name="cwd"
                  placeholder={
                    isSshStdio ? '例如：/srv/mcp（留空使用远端默认目录）' : '留空使用默认工作目录'
                  }
                />
              </Field>
            ) : null}

            <CheckChoice
              name="pinToolDefinitions"
              value="true"
              checked={pinToolDefinitions}
              onCheckedChange={setPinToolDefinitions}
            >
              锁定工具定义（防 Rug-Pull 静默篡改：上游修改描述或参数后暂停调用，待人工复核确认）
            </CheckChoice>

            <div className="grid gap-4 border-t border-border/60 pt-4">
              {!isStdioLike ? (
                <KeyValueEditor
                  kind="headers"
                  name="headers"
                  hint="每次请求都会带上，例如 Authorization。值加密存储，保存后不再显示。"
                />
              ) : null}
              {needsCommand ? (
                <KeyValueEditor
                  kind="env"
                  name="env"
                  hint="传给启动的进程，例如 API_KEY。值加密存储，保存后不再显示。"
                />
              ) : null}
            </div>

            <Disclosure keepMounted title="开发者选项：其他连接字段（JSON）">
              <Field
                label="其他连接字段（JSON）"
                hint={
                  isStdioLike
                    ? '可选。例如额外配置字段；凭证加密存储。环境变量请用上方表单，这里也写了 env 的话会合并，同名以表单为准。'
                    : '可选。例如 oauth 预注册客户端；凭证加密存储。请求头和环境变量请用上方表单，这里也写了的话会合并，同名以表单为准。'
                }
              >
                <Textarea name="advanced" defaultValue="{}" rows={4} />
              </Field>
            </Disclosure>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </Form>
  );
}

/** Where a platform-host stdio command will run: unsandboxed, in bubblewrap, or refused. */
function SandboxNote({
  sandbox,
}: {
  sandbox?: NonNullable<ReturnType<typeof useMe>['data']>['stdioSandbox'];
}) {
  if (!sandbox) return null;
  if (sandbox.mode === 'off')
    return (
      <p className="text-sm text-muted-foreground" data-testid="stdio-sandbox">
        未启用沙箱（STDIO_SANDBOX=off）：命令以平台服务进程的权限运行，能读写服务能访问的文件。部署时可以开启
        bubblewrap 沙箱，见部署文档「stdio 沙箱」。
      </p>
    );
  if (sandbox.ready)
    return (
      <p className="text-sm text-muted-foreground" data-testid="stdio-sandbox">
        在 bubblewrap {sandbox.version} 沙箱里运行：根目录只读，看不到平台数据目录和密钥，HOME
        是这个连接私有的目录；网络照常。
      </p>
    );
  return (
    <p
      role="alert"
      data-testid="stdio-sandbox"
      className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-sm text-destructive"
    >
      已开启 stdio 沙箱，但现在不可用：{sandbox.error}。{sandbox.hint}
      。这类连接不会启动，也不会在沙箱外运行。
    </p>
  );
}
