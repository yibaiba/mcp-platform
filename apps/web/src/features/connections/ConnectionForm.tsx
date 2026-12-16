import { Disclosure } from '../../components/shared/Disclosure.js';
import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { SelectItem } from '../../components/ui/select.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { CheckChoice } from '../../components/shared/CheckChoice.js';
import { Field, Form, value } from '../../components/shared/Controls.js';
import { api, json, type Device } from '../../lib/api.js';
import { useMe } from '../../lib/me.js';
import { parseArgumentLines } from '@platform/contracts';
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
      ...(isSshStdio && value(data, 'cwd').trim() ? { cwd: value(data, 'cwd').trim() } : {}),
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
      pinToolDefinitions: data.has('pinToolDefinitions'),
    };
    const created = save
      ? await save(config)
      : await api('/connections', { method: 'POST', body: json(config) });
    onSaved?.(created);
    const id = idOf(created);
    if (onConnected && id) onConnected(await connectNow(id));
  }
  return (
    <Form label={onConnected ? '保存并连接' : '保存连接'} submit={submit}>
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
            <Field label="远端工作目录（可选）">
              <Input name="cwd" placeholder="例如：/srv/mcp（留空使用远端默认目录）" />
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
      <ToolPrefixField
        source={{
          name: draft.name,
          url: !isStdioLike ? draft.url : undefined,
          command: needsCommand ? draft.command : undefined,
          args: needsCommand ? parseArgumentLines(draft.args) : undefined,
        }}
      />
      <CheckChoice name="pinToolDefinitions" value="true">
        锁定工具定义（防 Rug-Pull 静默篡改：上游修改描述或参数后暂停调用，待人工复核确认）
      </CheckChoice>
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
      <Disclosure
        keepMounted
        title={isStdioLike ? '环境变量' : needsCommand ? '请求头与环境变量' : '请求头'}
      >
        <div className="grid gap-4">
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
      </Disclosure>
      <Disclosure keepMounted title="高级：其他连接字段（JSON）">
        <Field
          label="其他连接字段（JSON）"
          hint={
            isStdioLike
              ? '可选。例如 cwd 指定执行目录；凭证加密存储。环境变量请用上方表单，这里也写了 env 的话会合并，同名以表单为准。'
              : '可选。例如 oauth 预注册客户端、cwd；凭证加密存储。请求头和环境变量请用上方表单，这里也写了的话会合并，同名以表单为准。'
          }
        >
          <Textarea name="advanced" defaultValue="{}" rows={4} />
        </Field>
      </Disclosure>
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
