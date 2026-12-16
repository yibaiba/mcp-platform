import { PackageUpdate } from '../updates/PackageUpdate.js';
import { useRef, useState } from 'react';
import type { Connection } from '../../lib/api.js';
import { api, json } from '../../lib/api.js';
import { Feedback, Field, Form, Status, value } from '../../components/shared/Controls.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { CheckChoice } from '../../components/shared/CheckChoice.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { AdvancedConnectionSettings } from './AdvancedConnectionSettings.js';
import { useQuery } from '@tanstack/react-query';
import { formatArgumentLines, parseArgumentLines } from '@platform/contracts';
import type { Device } from '../../lib/api.js';
import { ArgumentsField } from './ArgumentsField.js';
import { connectNow, type ConnectOutcome } from './connectNow.js';
import { connectionLocation, connectionNextStep } from './connectionHints.js';
import { parseJsonObject } from './jsonField.js';
import { ToolPrefixField } from './ToolPrefixField.js';
import { KeyValueEditor, readKeyValues } from './KeyValueEditor.js';
import { SshStdioRiskBanner } from './SshStdioRiskBanner.js';
import { SftpRiskBanner } from './SftpRiskBanner.js';
export function ConnectionSettings({
  connection,
  onSaved,
  onDirtyChange,
  lastAttempt,
}: {
  connection: Connection;
  /** Called after saving; the outcome tells whether connecting right after worked. */
  onSaved: (outcome: ConnectOutcome) => void;
  onDirtyChange: (dirty: boolean) => void;
  /** The previous "保存并连接" in this editor failed to connect; shown with its next step. */
  lastAttempt?: ConnectOutcome;
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [name, setName] = useState(connection.name);
  const advanced = useRef<HTMLDivElement>(null);
  const devices = useQuery({ queryKey: ['devices'], queryFn: () => api<Device[]>('/devices') });
  const deviceById = new Map(devices.data?.map((device) => [device.id, device]));
  const deviceManaged = Boolean(connection.deviceResourceId);
  const isSshStdio = connection.transport === 'ssh-stdio';
  const isSftp = connection.source === 'sftp';
  const usesUrl =
    !deviceManaged &&
    connection.transport !== 'stdio' &&
    !isSshStdio &&
    !isSftp &&
    connection.source !== 'openapi';
  const usesCommand =
    !deviceManaged &&
    !isSftp &&
    (connection.transport === 'stdio' ||
      isSshStdio ||
      (connection.adapter === 'device' && connection.mode === 'managed'));
  // Stored keys with masked values; the editors mount only once they are known, and send
  // nothing unless edited, so a failed load cannot change the stored maps.
  const keyValues = useQuery({
    queryKey: ['connection-key-values', connection.id, connection.revision],
    queryFn: () =>
      api<{ env: Record<string, string>; headers: Record<string, string> }>(
        `/connections/${connection.id}/key-values`,
      ),
    enabled: usesUrl || usesCommand,
    staleTime: 0,
  });
  const initialArgs = formatArgumentLines(connection.args ?? []);
  return (
    <>
      <section className="space-y-2" aria-label="当前连接状态">
        <Status
          value={connection.deviceOffline ? 'error' : connection.status}
          label={
            connection.deviceOffline
              ? '设备离线'
              : connection.status === 'waiting_authorization'
                ? '等待账号授权'
                : undefined
          }
        />
        <p className="break-all text-sm text-muted-foreground">
          {connectionLocation(connection, deviceById)}
        </p>
        {deviceManaged ? (
          <p className="text-xs text-muted-foreground">
            此连接由设备本地配置同步；启动命令、地址与凭证请在对应设备的「管理本机 MCP /
            Skills」中维护。
          </p>
        ) : null}
        {lastAttempt?.error ? (
          <div role="alert" className="attention stacked text-sm">
            <p className="m-0 font-medium">已保存，但没有连上</p>
            <p className="m-0 break-words">{lastAttempt.error.message}</p>
            <p className="m-0">
              {connectionNextStep(connection, lastAttempt.error.message, lastAttempt.error.code)}
            </p>
          </div>
        ) : (
          <Feedback error={connection.error ? new Error(connection.error) : null} />
        )}
      </section>
      <Form
        label="保存并连接"
        onDirtyChange={onDirtyChange}
        onInvalid={(event) => {
          const input = event.target as HTMLInputElement;
          if (advancedOpen || !advanced.current?.contains(input)) return;
          event.preventDefault();
          setAdvancedOpen(true);
          requestAnimationFrame(() => {
            input.focus();
            input.reportValidity();
          });
        }}
        submit={async (data) => {
          const extra = parseJsonObject(value(data, 'patch'), '其他连接字段');
          const target: Record<string, unknown> = {};
          // Only send what changed: the shown URL has its query string stripped.
          if (usesUrl && value(data, 'url') !== (connection.url ?? ''))
            target.url = value(data, 'url');
          if (usesCommand) {
            if (value(data, 'command') !== (connection.command ?? ''))
              target.command = value(data, 'command');
            if (value(data, 'args').trim() !== initialArgs.trim())
              target.args = parseArgumentLines(value(data, 'args'));
            if (value(data, 'cwd') && value(data, 'cwd') !== (connection.cwd ?? ''))
              target.cwd = value(data, 'cwd');
          }
          if (isSshStdio) {
            const knownHost = value(data, 'sshKnownHost').trim();
            const trustFirstUse = data.has('sshTrustFirstUse');
            if (!knownHost && !trustFirstUse)
              throw new Error('请填写远端主机公钥指纹（known_hosts），或勾选首次连接自动信任（TOFU）');
            const newPrivateKey = value(data, 'sshPrivateKey').trim();
            target.ssh = {
              host: value(data, 'sshHost').trim(),
              port: Number(value(data, 'sshPort') || '22'),
              username: value(data, 'sshUsername').trim(),
              ...(newPrivateKey ? { privateKey: newPrivateKey } : {}),
              ...(knownHost ? { knownHost } : {}),
              trustFirstUse,
            };
          }
          if (isSftp) {
            const knownHost = value(data, 'sftpKnownHost').trim();
            const trustFirstUse = data.has('sftpTrustFirstUse');
            if (!knownHost && !trustFirstUse)
              throw new Error('请填写远端主机公钥指纹（known_hosts），或勾选首次连接自动信任（TOFU）');
            const newPrivateKey = value(data, 'sftpPrivateKey').trim();
            const maxMb = Number(value(data, 'sftpMaxMb') || '50');
            target.sftp = {
              host: value(data, 'sftpHost').trim(),
              port: Number(value(data, 'sftpPort') || '22'),
              username: value(data, 'sftpUsername').trim(),
              ...(newPrivateKey ? { privateKey: newPrivateKey } : {}),
              ...(knownHost ? { knownHost } : {}),
              trustFirstUse,
              rootDir: value(data, 'sftpRootDir').trim(),
              readOnly: data.has('sftpReadOnly'),
              maxFileBytes: Math.round(
                Math.max(1, Math.min(500, Number.isFinite(maxMb) ? maxMb : 50)) * 1024 * 1024,
              ),
            };
          }
          // Untouched editors send nothing, so the stored maps stay exactly as they were.
          const env = usesCommand ? readKeyValues(data, 'env') : undefined;
          const headers = usesUrl ? readKeyValues(data, 'headers') : undefined;
          if (env) target.env = env;
          if (headers) target.headers = headers;
          await api(`/connections/${connection.id}`, {
            method: 'PATCH',
            body: json({
              ...extra,
              ...target,
              name: value(data, 'name'),
              // Empty clears it; the server then goes back to the name-derived prefix.
              toolPrefix: value(data, 'toolPrefix'),
              revision: connection.revision,
              connectTimeoutMs: Number(value(data, 'connectTimeout')) * 1000,
              requestOptions: {
                timeoutMs: Number(value(data, 'requestTimeout')) * 1000,
                resetTimeoutOnProgress: data.has('renew'),
                maxTotalTimeoutMs: value(data, 'totalTimeout')
                  ? Number(value(data, 'totalTimeout')) * 1000
                  : undefined,
              },
              identityMode: value(data, 'identityMode'),
              pinToolDefinitions: data.has('pinToolDefinitions'),
              forwardHeaders: value(data, 'forwardHeaders')
                .split(',')
                .map((v) => v.trim())
                .filter(Boolean),
              lifecycle: {
                startup: value(data, 'startup'),
                idleTimeoutMs: value(data, 'idle') ? Number(value(data, 'idle')) * 1000 : undefined,
                shutdownGraceMs: Number(value(data, 'grace')) * 1000,
              },
              health: {
                enabled: data.has('health'),
                intervalMs: Number(value(data, 'interval')) * 1000,
                timeoutMs: Number(value(data, 'timeout')) * 1000,
                recover: data.has('recover'),
                initialIntervalMs: Number(value(data, 'recoverInitial')) * 1000,
                maxIntervalMs: Number(value(data, 'recoverMax')) * 1000,
              },
            }),
          });
          onSaved(await connectNow(connection.id));
        }}
      >
        <Field label="连接名称">
          <Input
            name="name"
            defaultValue={connection.name}
            required
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <ToolPrefixField
          connectionId={connection.id}
          initial={connection.toolPrefix}
          source={{
            name,
            url: connection.url,
            command: connection.command,
            args: connection.args,
          }}
        />
        {usesUrl ? (
          <Field
            label="MCP 地址"
            hint={
              connection.urlHasQuery
                ? '原地址里的查询参数已隐藏；不改这一栏会原样保留，改了会用新地址整体替换。'
                : connection.adapter === 'device'
                  ? '从那台电脑访问的地址。'
                  : undefined
            }
          >
            <Input name="url" type="url" defaultValue={connection.url} required />
          </Field>
        ) : null}
        {isSshStdio ? (
          <>
            <SshStdioRiskBanner compact />
            <Field label="SSH 主机">
              <Input name="sshHost" defaultValue={connection.ssh?.host} required autoComplete="off" />
            </Field>
            <Field label="SSH 端口">
              <Input
                name="sshPort"
                type="number"
                min={1}
                max={65535}
                defaultValue={connection.ssh?.port ?? 22}
                required
              />
            </Field>
            <Field label="SSH 用户名">
              <Input
                name="sshUsername"
                defaultValue={connection.ssh?.username}
                required
                autoComplete="off"
              />
            </Field>
            <Field
              label="替换 SSH 私钥（可选）"
              hint={
                connection.ssh?.hasPrivateKey
                  ? '已加密保存 SSH 私钥（不再明文回显）；留空保留原私钥，填写新私钥将整体替换。'
                  : '请填写 PEM / OpenSSH 私钥。'
              }
            >
              <Textarea
                name="sshPrivateKey"
                rows={4}
                spellCheck={false}
                placeholder="留空保留已加密保存的原 SSH 私钥"
              />
            </Field>
            <Field
              label="远端主机公钥指纹（known_hosts）"
              hint="留空时必须勾选下方「首次连接自动信任（TOFU）」。"
            >
              <Input
                name="sshKnownHost"
                defaultValue={connection.ssh?.knownHost ?? ''}
                placeholder="例如：10.0.0.15 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA..."
                autoComplete="off"
              />
            </Field>
            <CheckChoice
              name="sshTrustFirstUse"
              value="true"
              defaultChecked={connection.ssh?.trustFirstUse}
            >
              未填写 known_hosts 时，首次连接自动信任主机指纹（TOFU，不推荐用于公网）
            </CheckChoice>
          </>
        ) : null}
        {isSftp ? (
          <>
            <SftpRiskBanner compact />
            <Field label="允许访问的根目录白名单（rootDir）">
              <Input
                name="sftpRootDir"
                defaultValue={connection.sftp?.rootDir}
                required
                autoComplete="off"
              />
            </Field>
            <Field label="SSH 主机">
              <Input
                name="sftpHost"
                defaultValue={connection.sftp?.host}
                required
                autoComplete="off"
              />
            </Field>
            <Field label="SSH 端口">
              <Input
                name="sftpPort"
                type="number"
                min={1}
                max={65535}
                defaultValue={connection.sftp?.port ?? 22}
                required
              />
            </Field>
            <Field label="SSH 用户名">
              <Input
                name="sftpUsername"
                defaultValue={connection.sftp?.username}
                required
                autoComplete="off"
              />
            </Field>
            <Field label="单文件传输上限（MB）">
              <Input
                name="sftpMaxMb"
                type="number"
                min={1}
                max={500}
                defaultValue={Math.round((connection.sftp?.maxFileBytes ?? 50 * 1024 * 1024) / (1024 * 1024))}
                required
              />
            </Field>
            <Field
              label="替换 SSH 私钥（可选）"
              hint={
                connection.sftp?.hasPrivateKey
                  ? '已加密保存 SSH 私钥（不再明文回显）；留空保留原私钥，填写新私钥将整体替换。'
                  : '请填写 PEM / OpenSSH 私钥。'
              }
            >
              <Textarea
                name="sftpPrivateKey"
                rows={4}
                spellCheck={false}
                placeholder="留空保留已加密保存的原 SSH 私钥"
              />
            </Field>
            <Field
              label="远端主机公钥指纹（known_hosts）"
              hint="留空时必须勾选下方「首次连接自动信任（TOFU）」。"
            >
              <Input
                name="sftpKnownHost"
                defaultValue={connection.sftp?.knownHost ?? ''}
                placeholder="例如：10.0.0.20 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA..."
                autoComplete="off"
              />
            </Field>
            <CheckChoice
              name="sftpTrustFirstUse"
              value="true"
              defaultChecked={connection.sftp?.trustFirstUse}
            >
              未填写 known_hosts 时，首次连接自动信任主机指纹（TOFU，仅限可信内网）
            </CheckChoice>
            <CheckChoice
              name="sftpReadOnly"
              value="true"
              defaultChecked={connection.sftp?.readOnly ?? true}
            >
              只读模式（勾选时仅开放 4 个只读工具；取消勾选后开放上传、建目录、重命名与删除单文件）
            </CheckChoice>
          </>
        ) : null}
        {usesCommand ? (
          <>
            <Field
              label="启动命令"
              hint={
                isSshStdio
                  ? '命令通过 SSH 在目标远端主机上运行；该主机必须已安装对应程序。'
                  : connection.adapter === 'device'
                    ? '命令在所选设备上运行；该设备必须已安装程序。'
                    : '命令在平台服务器上运行。'
              }
            >
              <Input name="command" defaultValue={connection.command} required />
            </Field>
            <ArgumentsField args={connection.args} />
            <Field label="工作目录（可选）">
              <Input name="cwd" defaultValue={connection.cwd} placeholder="留空使用默认目录" />
            </Field>
          </>
        ) : null}
        {usesUrl || usesCommand ? (
          <Disclosure keepMounted title={keyValueTitle(keyValues.data, usesUrl, usesCommand)}>
            {keyValues.data ? (
              <div className="grid gap-4">
                {usesUrl ? (
                  <KeyValueEditor
                    kind="headers"
                    name="headers"
                    initial={keyValues.data.headers}
                    hint="已保存的值不会显示；不改就保留原值，点「替换值」可以重新填写。"
                  />
                ) : null}
                {isSftp ? (
          <>
            <SftpRiskBanner compact />
            <Field label="允许访问的根目录白名单（rootDir）">
              <Input
                name="sftpRootDir"
                defaultValue={connection.sftp?.rootDir}
                required
                autoComplete="off"
              />
            </Field>
            <Field label="SSH 主机">
              <Input
                name="sftpHost"
                defaultValue={connection.sftp?.host}
                required
                autoComplete="off"
              />
            </Field>
            <Field label="SSH 端口">
              <Input
                name="sftpPort"
                type="number"
                min={1}
                max={65535}
                defaultValue={connection.sftp?.port ?? 22}
                required
              />
            </Field>
            <Field label="SSH 用户名">
              <Input
                name="sftpUsername"
                defaultValue={connection.sftp?.username}
                required
                autoComplete="off"
              />
            </Field>
            <Field label="单文件传输上限（MB）">
              <Input
                name="sftpMaxMb"
                type="number"
                min={1}
                max={500}
                defaultValue={Math.round((connection.sftp?.maxFileBytes ?? 50 * 1024 * 1024) / (1024 * 1024))}
                required
              />
            </Field>
            <Field
              label="替换 SSH 私钥（可选）"
              hint={
                connection.sftp?.hasPrivateKey
                  ? '已加密保存 SSH 私钥（不再明文回显）；留空保留原私钥，填写新私钥将整体替换。'
                  : '请填写 PEM / OpenSSH 私钥。'
              }
            >
              <Textarea
                name="sftpPrivateKey"
                rows={4}
                spellCheck={false}
                placeholder="留空保留已加密保存的原 SSH 私钥"
              />
            </Field>
            <Field
              label="远端主机公钥指纹（known_hosts）"
              hint="留空时必须勾选下方「首次连接自动信任（TOFU）」。"
            >
              <Input
                name="sftpKnownHost"
                defaultValue={connection.sftp?.knownHost ?? ''}
                placeholder="例如：10.0.0.20 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA..."
                autoComplete="off"
              />
            </Field>
            <CheckChoice
              name="sftpTrustFirstUse"
              value="true"
              defaultChecked={connection.sftp?.trustFirstUse}
            >
              未填写 known_hosts 时，首次连接自动信任主机指纹（TOFU，仅限可信内网）
            </CheckChoice>
            <CheckChoice
              name="sftpReadOnly"
              value="true"
              defaultChecked={connection.sftp?.readOnly ?? true}
            >
              只读模式（勾选时仅开放 4 个只读工具；取消勾选后开放上传、建目录、重命名与删除单文件）
            </CheckChoice>
          </>
        ) : null}
        {usesCommand ? (
                  <KeyValueEditor
                    kind="env"
                    name="env"
                    initial={keyValues.data.env}
                    hint="已保存的值不会显示；不改就保留原值，点「替换值」可以重新填写。"
                  />
                ) : null}
              </div>
            ) : (
              <>
                {/* Same empty fields the editors submit when untouched, so the form's
                    unsaved-changes snapshot does not change when the keys arrive. */}
                {usesUrl ? <input type="hidden" name="headers" value="" /> : null}
                {usesCommand ? <input type="hidden" name="env" value="" /> : null}
                {keyValues.error ? (
                  <Feedback error={keyValues.error} />
                ) : (
                  <p role="status" className="text-sm text-muted-foreground">
                    正在读取已保存的项…
                  </p>
                )}
              </>
            )}
          </Disclosure>
        ) : null}
        <Field label="上游身份">
          <SelectControl name="identityMode" defaultValue={connection.identityMode ?? 'shared'}>
            <SelectItem value="shared">继续使用连接账号</SelectItem>
            <SelectItem value="independent">
              每个接入密钥 / OAuth grant / Pi 配置独立授权
            </SelectItem>
          </SelectControl>
        </Field>
        <CheckChoice
          name="pinToolDefinitions"
          value="true"
          defaultChecked={connection.pinToolDefinitions}
        >
          锁定工具定义（防 Rug-Pull 静默篡改：上游修改描述或参数后暂停调用，待人工复核确认）
        </CheckChoice>
        <Disclosure keepMounted title="高级设置" open={advancedOpen} onOpenChange={setAdvancedOpen}>
          <div ref={advanced}>
            <AdvancedConnectionSettings connection={connection} />
          </div>
        </Disclosure>
      </Form>
      <Disclosure title="包版本与更新">
        <PackageUpdate id={connection.id} />
      </Disclosure>
    </>
  );
}

function keyValueTitle(
  data: { env: Record<string, string>; headers: Record<string, string> } | undefined,
  headers: boolean,
  env: boolean,
) {
  const count = (record?: Record<string, string>) =>
    data ? ` ${Object.keys(record ?? {}).length} 项` : '';
  return [headers ? `请求头${count(data?.headers)}` : '', env ? `环境变量${count(data?.env)}` : '']
    .filter(Boolean)
    .join(' · ');
}
