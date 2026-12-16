import { useState } from 'react';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { CheckChoice } from '../../components/shared/CheckChoice.js';
import { Field, Form, value } from '../../components/shared/Controls.js';
import { api, json } from '../../lib/api.js';
import { connectNow, type ConnectOutcome } from './connectNow.js';
import { ToolPrefixField } from './ToolPrefixField.js';
import { SftpRiskBanner } from './SftpRiskBanner.js';

export function SftpForm({ onConnected }: { onConnected: (outcome: ConnectOutcome) => void }) {
  const [name, setName] = useState('');
  const [readOnly, setReadOnly] = useState(true);
  const [riskAck, setRiskAck] = useState(false);

  async function submit(data: FormData) {
    if (!riskAck)
      throw new Error('请先勾选确认已阅读并了解内置 SSH/SFTP 文件传输连接的安全说明');
    const knownHost = value(data, 'sftpKnownHost').trim();
    const trustFirstUse = data.has('sftpTrustFirstUse');
    if (!knownHost && !trustFirstUse)
      throw new Error('请填写远端主机公钥指纹（known_hosts），或勾选首次连接自动信任（TOFU）');
    const port = Number(value(data, 'sftpPort') || '22');
    const maxMb = Number(value(data, 'sftpMaxMb') || '50');
    const maxFileBytes = Math.round(Math.max(1, Math.min(500, Number.isFinite(maxMb) ? maxMb : 50)) * 1024 * 1024);

    const created = await api<{ id: string }>('/connections', {
      method: 'POST',
      body: json({
        name: value(data, 'name'),
        toolPrefix: value(data, 'toolPrefix') || undefined,
        source: 'sftp',
        adapter: 'direct',
        transport: 'http',
        mode: 'existing',
        sftp: {
          host: value(data, 'sftpHost').trim(),
          port: Number.isFinite(port) ? port : 22,
          username: value(data, 'sftpUsername').trim(),
          privateKey: value(data, 'sftpPrivateKey'),
          ...(knownHost ? { knownHost } : {}),
          trustFirstUse,
          rootDir: value(data, 'sftpRootDir').trim(),
          readOnly,
          maxFileBytes,
        },
      }),
    });
    onConnected(await connectNow(created.id));
  }

  return (
    <Form label="保存并连接" submit={submit}>
      <div className="form-grid">
        <SftpRiskBanner />
        <Field label="连接名称">
          <Input
            name="name"
            placeholder="例如：生产日志只读 / 内网文件仓"
            required
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field label="允许访问的根目录白名单（rootDir）" hint="必须是绝对路径（以 / 开头），Agent 无法访问此目录之外的任何文件">
          <Input name="sftpRootDir" placeholder="例如：/srv/shared" required autoComplete="off" />
        </Field>
        <Field label="SSH 主机" hint="目标 Linux / SSH 服务器内网 IP 或域名">
          <Input name="sftpHost" placeholder="例如：10.0.0.20" required autoComplete="off" />
        </Field>
        <Field label="SSH 端口">
          <Input name="sftpPort" type="number" min={1} max={65535} defaultValue={22} required />
        </Field>
        <Field label="SSH 用户名" hint="请使用受限专用低权限账号，严禁使用 root">
          <Input name="sftpUsername" placeholder="例如：sftp_user" required autoComplete="off" />
        </Field>
        <Field label="单文件传输上限（MB）" hint="范围 1–500 MB；下载自动进入平台产物库">
          <Input name="sftpMaxMb" type="number" min={1} max={500} defaultValue={50} required />
        </Field>
        <div className="sm:col-span-2">
          <Field
            label="SSH 私钥（PEM / OpenSSH 格式）"
            hint="加密存储于平台数据库，保存后不可再查看，批量导出自动替换为 secretRef。"
          >
            <Textarea
              name="sftpPrivateKey"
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
            hint="可通过 ssh-keyscan -p <端口> <主机> 获取单行公钥；留空时必须显式勾选下方「首次自动信任」。"
          >
            <Input
              name="sftpKnownHost"
              placeholder="例如：10.0.0.20 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA..."
              autoComplete="off"
            />
          </Field>
        </div>
        <div className="sm:col-span-2">
          <CheckChoice name="sftpTrustFirstUse" value="true">
            未填写 known_hosts 时，首次连接自动信任主机指纹（TOFU，仅限可信内网）
          </CheckChoice>
        </div>
        <div className="sm:col-span-2">
          <CheckChoice
            name="sftpReadOnly"
            value="true"
            checked={readOnly}
            onCheckedChange={setReadOnly}
          >
            <strong>只读模式（推荐）</strong>
            ：仅开放 4 个只读工具（列目录、查信息、读文本、下载到产物库）；取消勾选后额外开放上传、建目录、重命名与删除单文件
          </CheckChoice>
        </div>
      </div>
      <ToolPrefixField source={{ name }} />
      <div className="rounded-md border border-amber-500/40 bg-amber-500/5 p-3">
        <CheckChoice
          name="sftpRiskAck"
          value="true"
          checked={riskAck}
          onCheckedChange={setRiskAck}
        >
          <strong>我已阅读并了解上述安全说明</strong>
          ，确认使用专用受限 SSH 密钥并限定根目录白名单接入
        </CheckChoice>
      </div>
    </Form>
  );
}
