import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { PageHeader } from '../../components/shared/PageHeader.js';
import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import type { RegistryServer, RegistryInputField, MarketSelection } from '@platform/contracts';
import { api, json, type Device } from '../../lib/api.js';
import { useMe } from '../../lib/me.js';
import { toast } from '../../components/shared/Toast.js';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '../../components/ui/sheet.js';
import {
  Action,
  Code,
  Empty,
  Feedback,
  Field,
  Form,
  ListSkeleton,
  value,
} from '../../components/shared/Controls.js';
type Page = { servers: { server: RegistryServer }[]; metadata: { nextCursor?: string } };
type Choice = {
  distribution: 'package' | 'remote';
  index: number;
  label: string;
  unsupported?: string;
  fields: (RegistryInputField & { key: string })[];
};
type Detail = { server: RegistryServer; choices: Choice[] };
export default function MarketPage() {
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const listing = useQuery({
    queryKey: ['market', search, cursor],
    queryFn: () => {
      const query = new URLSearchParams();
      if (search) query.set('search', search);
      if (cursor) query.set('cursor', cursor);
      return api<Page>(`/market/servers?${query}`);
    },
  });
  return (
    <Sheet
      open={Boolean(selected)}
      onOpenChange={(open) => {
        if (!open) setSelected(undefined);
      }}
    >
      <PageHeader title="连接" />
      <Card className="panel padded">
        <Form
          label="搜索"
          invalidate={false}
          submit={async () => {
            setSearch(draft.trim());
            setCursor(undefined);
          }}
        >
          <Field label="服务名称" hint="官方搜索要求至少三个字符；留空浏览服务。">
            <Input
              name="search"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="filesystem"
            />
          </Field>
        </Form>
        {search || draft ? (
          <div className="mt-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setDraft('');
                setSearch('');
                setCursor(undefined);
              }}
            >
              清除搜索条件
            </Button>
          </div>
        ) : null}
      </Card>
      <Feedback error={listing.error} />
      <SheetContent size="wide">
        {selected ? <MarketDetail key={selected} name={selected} /> : null}
      </SheetContent>
      <Card className="panel padded">
        <h2>搜索结果</h2>
        {listing.isPending ? <ListSkeleton rows={4} /> : null}
        {listing.data?.servers.length === 0 ? (
          <Empty>没有匹配的服务。</Empty>
        ) : (
          listing.data?.servers.map(({ server }) => (
            <div className="connection-row" key={`${server.name}:${server.version}`}>
              <h3>{server.title ?? server.name}</h3>
              <small>
                {server.name} · {server.version}
              </small>
              <p>{server.description}</p>
              <div className="mt-2">
                <SheetTrigger
                  render={<Button variant="outline" size="sm" />}
                  onClick={() => setSelected(server.name)}
                >
                  详情与安装
                </SheetTrigger>
              </div>
            </div>
          ))
        )}
        {listing.data?.metadata.nextCursor || cursor ? (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {listing.data?.metadata.nextCursor ? (
              <Button onClick={() => setCursor(listing.data!.metadata.nextCursor)}>下一页</Button>
            ) : null}
            {cursor ? (
              <Button variant="outline" onClick={() => setCursor(undefined)}>
                返回首页
              </Button>
            ) : null}
          </div>
        ) : null}
      </Card>
    </Sheet>
  );
}
function MarketDetail({ name }: { name: string }) {
  const [version, setVersion] = useState('latest');
  const detail = useQuery({
    queryKey: ['market-detail', name, version],
    queryFn: () => api<Detail>(`/market/server?${new URLSearchParams({ name, version })}`),
  });
  const versions = useQuery({
    queryKey: ['market-versions', name],
    queryFn: () => api<Page>(`/market/versions?${new URLSearchParams({ name })}`),
  });
  return (
    <>
      <SheetHeader>
        <SheetTitle>{detail.data?.server.title ?? name}</SheetTitle>
        <SheetDescription>选择服务版本和运行方式，预览配置后安装。</SheetDescription>
      </SheetHeader>
      {detail.isPending ? <p role="status">正在加载服务详情…</p> : null}
      <Feedback error={detail.error ?? versions.error} />
      <Field label="服务版本">
        <SelectControl value={version} onValueChange={setVersion}>
          <SelectItem value="latest">
            最新版本（{detail.data?.server.version ?? '加载中'}）
          </SelectItem>
          {versions.data?.servers.map(({ server }) => (
            <SelectItem key={server.version} value={server.version}>
              {server.version}
            </SelectItem>
          ))}
        </SelectControl>
      </Field>
      <p>{detail.data?.server.description}</p>
      {detail.data?.server.websiteUrl ? (
        <a href={detail.data.server.websiteUrl} target="_blank" rel="noreferrer">
          服务网站
        </a>
      ) : null}
      {detail.data ? (
        <Installation key={`${name}:${detail.data.server.version}`} detail={detail.data} />
      ) : null}
    </>
  );
}
function Installation({ detail }: { detail: Detail }) {
  const [choiceIndex, setChoiceIndex] = useState(0);
  const [adapter, setAdapter] = useState<MarketSelection['adapter']>('direct');
  const [deviceId, setDeviceId] = useState<string>();
  const [preview, setPreview] = useState<{
    config: unknown;
    previewHash: string;
    installationSource?: { package?: { source: string }; reason?: string };
  }>();
  const [selection, setSelection] = useState<MarketSelection>();
  const [installed, setInstalled] = useState<{ connectionId: string; status: string }>();
  const devices = useQuery({ queryKey: ['devices'], queryFn: () => api<Device[]>('/devices') });
  const hostStdio = Boolean(useMe().data?.hostStdio);
  const activeDevices = (devices.data ?? []).filter((device) => !device.revoked);
  const choice = detail.choices[choiceIndex];
  if (!choice) return <p>此版本没有可用的包或远程地址；请查看服务网站的配置说明。</p>;
  const hostAllowed = choice.distribution !== 'package' || hostStdio;
  const effectiveAdapter: MarketSelection['adapter'] = hostAllowed ? adapter : 'device';
  const effectiveDeviceId =
    activeDevices.find((device) => device.id === deviceId)?.id ?? activeDevices[0]?.id ?? '';
  return (
    <>
      <Feedback error={devices.error} />
      <Field label="连接方式">
        <SelectControl
          value={String(choiceIndex)}
          onValueChange={(value) => {
            setChoiceIndex(Number(value));
            setPreview(undefined);
          }}
        >
          {detail.choices.map((choice, index) => (
            <SelectItem key={index} value={String(index)}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectControl>
      </Field>
      {choice.unsupported ? (
        <p role="status">{choice.unsupported}</p>
      ) : (
        <div>
          <Form
            key={choiceIndex}
            label="预览安装配置"
            invalidate={false}
            onChange={() => setPreview(undefined)}
            submit={async (data) => {
              const values = Object.fromEntries(
                choice.fields.flatMap((field) => {
                  const text = value(data, field.key);
                  if (text === '' && !field.isRequired) return [];
                  return [
                    [
                      field.key,
                      field.isRepeated ? text.split('\n').filter((line) => line !== '') : text,
                    ],
                  ];
                }),
              );
              const input: MarketSelection = {
                serverName: detail.server.name,
                version: detail.server.version,
                distribution: choice.distribution,
                index: choice.index,
                adapter: effectiveAdapter,
                name: value(data, 'connectionName'),
                deviceId: effectiveAdapter === 'device' ? value(data, 'deviceId') : undefined,
                executable: value(data, 'executable') || undefined,
                values,
              };
              setPreview(await api('/market/preview', { method: 'POST', body: json(input) }));
              setSelection(input);
              setInstalled(undefined);
            }}
          >
            <Field label="连接名称">
              <Input
                name="connectionName"
                required
                defaultValue={detail.server.title ?? detail.server.name}
              />
            </Field>
            <Field
              label="运行位置"
              hint={
                hostAllowed
                  ? undefined
                  : '本地包需在已配对设备上运行（管理员启用 PLATFORM_STDIO_ENABLED 后可直接运行在平台）。'
              }
            >
              <SelectControl
                value={effectiveAdapter}
                onValueChange={(value) => {
                  setAdapter(value as MarketSelection['adapter']);
                  setPreview(undefined);
                }}
              >
                {hostAllowed ? <SelectItem value="direct">平台 · Direct</SelectItem> : null}
                {hostAllowed ? <SelectItem value="pi">平台 · Pi 桥接</SelectItem> : null}
                <SelectItem value="device">我的设备</SelectItem>
              </SelectControl>
            </Field>
            {effectiveAdapter === 'device' ? (
              activeDevices.length ? (
                <Field label="目标设备">
                  <SelectControl
                    name="deviceId"
                    required
                    value={effectiveDeviceId}
                    onValueChange={setDeviceId}
                  >
                    {activeDevices.map((device) => (
                      <SelectItem key={device.id} value={device.id}>
                        {device.name} · {device.online ? '在线' : '离线'}
                      </SelectItem>
                    ))}
                  </SelectControl>
                </Field>
              ) : (
                <p role="status" className="attention text-sm">
                  还没有可用设备 · <Link to="/devices">添加设备</Link>
                  ：先在目标电脑安装连接器并配对。
                </p>
              )
            ) : null}
            {choice.distribution === 'package' ? (
              <Field
                label="包内可执行程序"
                hint="可留空使用包默认入口；入口名不同于包名时请明确填写。"
              >
                <Input name="executable" />
              </Field>
            ) : null}
            {choice.fields.map((field) => (
              <Field
                key={field.key}
                label={field.name ?? field.valueHint ?? field.key}
                hint={`${field.description ?? ''}${field.isRepeated ? ' 每行一个值。' : ''}`}
              >
                {field.choices ? (
                  <SelectControl
                    name={field.key}
                    defaultValue={field.default ?? ''}
                    required={field.isRequired}
                  >
                    <SelectItem value="">请选择</SelectItem>
                    {field.choices.map((value) => (
                      <SelectItem key={value} value={value}>
                        {value}
                      </SelectItem>
                    ))}
                  </SelectControl>
                ) : field.isRepeated ? (
                  <Textarea
                    name={field.key}
                    required={field.isRequired}
                    defaultValue={field.default}
                  />
                ) : (
                  <Input
                    name={field.key}
                    type={field.isSecret ? 'password' : 'text'}
                    autoComplete="off"
                    required={field.isRequired}
                    defaultValue={field.isSecret ? undefined : field.default}
                  />
                )}
              </Field>
            ))}
          </Form>
        </div>
      )}
      {preview && selection ? (
        <>
          <h3>执行预览</h3>
          <p>
            安装版本：{selection.version}
            。下载或启动失败会保留连接诊断；只有真实发现成功才显示已连接。
          </p>
          {preview.installationSource ? (
            <p style={{ overflowWrap: 'anywhere' }}>
              最终安装源：
              {preview.installationSource.package?.source ??
                preview.installationSource.reason ??
                '无法识别唯一来源'}
            </p>
          ) : null}
          <Code value={preview.config} />
          <Action
            action={async () => {
              const res = await api<{ connectionId: string; status: string }>('/market/install', {
                method: 'POST',
                body: json({ ...selection, previewHash: preview.previewHash }),
              });
              setInstalled(res);
              toast.success(`已安装「${selection.name}」`);
            }}
          >
            安装并连接
          </Action>
        </>
      ) : null}
      {installed ? (
        <p role="status">
          已连接 · <a href="/connections">查看连接和工具</a>
        </p>
      ) : null}
    </>
  );
}
