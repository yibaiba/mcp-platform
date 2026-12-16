import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CheckCircle2, Copy, ExternalLink, Laptop, Terminal } from 'lucide-react';
import { Input } from '../../components/ui/input.js';
import { Button } from '../../components/ui/button.js';
import { Tabs, TabsList, TabsPanel, TabsTab } from '../../components/ui/tabs.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { OriginNotice } from '../../components/shared/OriginNotice.js';
import { Code, date, Feedback, Field, Form, value } from '../../components/shared/Controls.js';
import { api, json, type Device } from '../../lib/api.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { toast } from '../../components/shared/Toast.js';
import { useMe } from '../../lib/me.js';
import { DeviceInstaller } from './DeviceInstaller.js';

const DESKTOP_RELEASES_URL = 'https://github.com/yibaiba/mcp-platform/releases/latest';

type PairingTicket = {
  code: string;
  expiresAt: string;
  name: string;
  baselineIds: Set<string>;
};

/** Steps for pairing a new computer; lives in the 「添加设备」 drawer. */
export function DevicePairing({
  devices = [],
  onManage,
  onDone,
}: {
  devices?: Device[];
  onManage?: (device: Device) => void;
  onDone?: () => void;
}) {
  const queryClient = useQueryClient();
  const platformOrigin = useMe().data?.platformOrigin;
  const [pairing, setPairing] = useState<PairingTicket>();
  const [mode, setMode] = useState<'desktop' | 'cli'>('desktop');
  const [copiedField, setCopiedField] = useState<'origin' | 'code'>();
  const [copyError, setCopyError] = useState<Error>();

  const polled = useQuery({
    queryKey: ['devices'],
    queryFn: () => api<Device[]>('/devices'),
    enabled: Boolean(pairing),
    refetchInterval: (query) => {
      if (!pairing) return false;
      const matched = findOnlineDevice(query.state.data ?? [], pairing);
      return matched ? false : 3000;
    },
  });

  const onlineDevice = pairing ? findOnlineDevice(polled.data ?? devices, pairing) : undefined;

  const onlineDeviceId = onlineDevice?.id;
  const onlineDeviceName = onlineDevice?.name;

  useEffect(() => {
    if (!onlineDeviceId || !onlineDeviceName) return;
    toast.success(`设备「${onlineDeviceName}」已配对并上线`);
    void queryClient.invalidateQueries({ queryKey: ['devices'] });
  }, [onlineDeviceId, onlineDeviceName, queryClient]);

  async function copyText(kind: 'origin' | 'code', text: string) {
    setCopiedField(undefined);
    setCopyError(undefined);
    try {
      await copyToClipboard(text);
      setCopiedField(kind);
      toast.success(kind === 'code' ? '配对码已复制' : '平台地址已复制');
    } catch (error) {
      setCopyError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  return (
    <div className="grid gap-4">
      {onlineDevice ? (
        <section
          role="status"
          className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-4 space-y-3"
        >
          <div className="flex items-start gap-2">
            <CheckCircle2
              size={18}
              aria-hidden="true"
              className="mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400"
            />
            <div className="space-y-1">
              <strong className="text-sm">「{onlineDevice.name}」已配对并上线</strong>
              <p className="m-0 text-xs text-muted-foreground">
                {[onlineDevice.os, onlineDevice.hostname, onlineDevice.version]
                  .filter(Boolean)
                  .join(' · ') || '连接器通道已建立'}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {onManage ? (
              <Button size="sm" onClick={() => onManage(onlineDevice)}>
                管理本机 MCP / Skills
              </Button>
            ) : null}
            {onDone ? (
              <Button size="sm" variant="outline" onClick={onDone}>
                完成
              </Button>
            ) : null}
          </div>
        </section>
      ) : null}

      <ol className="pairing-steps">
        <li>
          <h3>给电脑起个名字并生成配对码</h3>
          <Form
            label="生成一次性配对码"
            submit={async (data) => {
              const name = value(data, 'name');
              const ticket = await api<{ code: string; expiresAt: string }>('/devices/pairings', {
                method: 'POST',
                body: json({ name }),
              });
              setCopiedField(undefined);
              setPairing({
                ...ticket,
                name,
                baselineIds: new Set((polled.data ?? devices).map((item) => item.id)),
              });
            }}
          >
            <Field label="电脑名称">
              <Input name="name" required placeholder="例如：家里的 Mac" />
            </Field>
          </Form>
          {pairing ? (
            <div className="result">
              <p>在桌面端或终端提示时粘贴此配对码：</p>
              <Code value={pairing.code} />
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void copyText('code', pairing.code)}
                >
                  <Copy size={14} aria-hidden="true" />
                  复制配对码
                </Button>
                {copiedField === 'code' ? (
                  <span role="status" className="text-xs text-primary">
                    已复制配对码
                  </span>
                ) : !onlineDevice ? (
                  <span role="status" className="text-xs text-muted-foreground">
                    正在等待设备上线…
                  </span>
                ) : null}
              </div>
              <small>有效期至 {date(pairing.expiresAt)}，仅可使用一次。</small>
            </div>
          ) : null}
        </li>
        <li>
          <h3>选择接入方式</h3>
          <Tabs
            value={mode}
            onValueChange={(next) => setMode(next as 'desktop' | 'cli')}
            className="mt-2"
          >
            <TabsList>
              <TabsTab value="desktop">
                <Laptop size={14} aria-hidden="true" />
                原生桌面端（推荐）
              </TabsTab>
              <TabsTab value="cli">
                <Terminal size={14} aria-hidden="true" />
                终端 CLI
              </TabsTab>
            </TabsList>
            <TabsPanel value="desktop" className="mt-3 space-y-3">
              <p className="m-0 text-sm">
                纯 Go 原生跨平台应用（无 Electron），支持离线扫描与管理本机
                MCP/Skills，配对后常驻系统托盘自动重连。
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  render={
                    <a href={DESKTOP_RELEASES_URL} target="_blank" rel="noreferrer">
                      <ExternalLink size={14} aria-hidden="true" />
                      下载桌面端安装包（macOS / Windows / Linux）
                    </a>
                  }
                />
              </div>
              <OriginNotice platformOrigin={platformOrigin} />
              <div className="space-y-1">
                <div className="text-xs font-medium text-muted-foreground">
                  在桌面端「设备连接」中填入平台地址：
                </div>
                <Code value={platformOrigin || '正在读取平台对外地址…'} />
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!platformOrigin}
                    onClick={() => platformOrigin && void copyText('origin', platformOrigin)}
                  >
                    <Copy size={14} aria-hidden="true" />
                    复制平台地址
                  </Button>
                  {copiedField === 'origin' ? (
                    <span role="status" className="text-xs text-primary">
                      已复制平台地址
                    </span>
                  ) : null}
                </div>
              </div>
              <Feedback error={copyError ?? null} />
              <small>
                打开桌面端进入「设备连接」，粘贴上方平台地址与第 1 步生成的配对码即可完成连接；详见{' '}
                <code>docs/connector-desktop.md</code>。
              </small>
            </TabsPanel>
            <TabsPanel value="cli" className="mt-3">
              <DeviceInstaller />
              <small>以后再运行同一条命令无需重新配对。</small>
            </TabsPanel>
          </Tabs>
        </li>
        <li>
          <h3>添加本机工具并授权</h3>
          <p>
            设备在线后，在列表中点「添加本机工具」或「管理本机 MCP / Skills」；再到{' '}
            <Link to="/profiles">Agent</Link> 勾选权限。
          </p>
          <Disclosure title="文件、浏览器、桌面工具需要准备什么？">
            <p>
              同一台电脑可以分别添加文件和终端、浏览器、桌面三类 MCP。连接器只负责启动和转发
              MCP，不内置安装这些工具；命令、依赖或系统权限失败会直接显示错误。
            </p>
            <p>
              桌面 MCP 需要登录的图形会话；macOS
              需授予辅助功能和屏幕录制权限。浏览器是否复用登录状态由该工具配置决定。
            </p>
            <p>设备在线只代表通道已接通，工具是否可用以实际调用结果为准。</p>
          </Disclosure>
        </li>
      </ol>
    </div>
  );
}

function findOnlineDevice(list: readonly Device[], pairing: PairingTicket): Device | undefined {
  return list.find(
    (device) =>
      !device.revoked &&
      device.online &&
      (!pairing.baselineIds.has(device.id) || device.name === pairing.name),
  );
}
