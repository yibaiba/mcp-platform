import { PageHeader } from '../../components/shared/PageHeader.js';
import { Card } from '../../components/ui/card.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { Input } from '../../components/ui/input.js';
import { SelectItem } from '../../components/ui/select.js';
import { useState } from 'react';
import { FolderOpen, Search, Upload } from 'lucide-react';
import { Button } from '../../components/ui/button.js';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '../../components/ui/sheet.js';

import { useQuery } from '@tanstack/react-query';
import { api, json, type Artifact, type Device } from '../../lib/api.js';
import { sha256Hex } from '../../lib/sha256.js';
import { toast } from '../../components/shared/Toast.js';
import {
  Action,
  Code,
  date,
  Empty,
  Feedback,
  Field,
  Form,
  ListSkeleton,
  value,
} from '../../components/shared/Controls.js';

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
export default function ArtifactsPage() {
  const artifacts = useQuery({
    queryKey: ['artifacts'],
    queryFn: () => api<Artifact[]>('/artifacts'),
  });
  const devices = useQuery({ queryKey: ['devices'], queryFn: () => api<Device[]>('/devices') });
  const [result, setResult] = useState<unknown>();
  const [direction, setDirection] = useState('receive');
  const [drawer, setDrawer] = useState<'upload' | 'transfer'>();
  const [search, setSearch] = useState('');
  const open = (next: 'upload' | 'transfer') => {
    setResult(undefined);
    setDrawer(next);
  };
  return (
    <>
      <PageHeader
        title="文件与产物"
        info="使用文件 ID 传递文件，上传与接收均校验 SHA-256。"
        actions={
          <>
            <Button variant="outline" onClick={() => open('transfer')}>
              设备间交接
            </Button>
            <Button onClick={() => open('upload')}>
              <Upload aria-hidden="true" />
              上传文件
            </Button>
          </>
        }
      />
      <Feedback error={artifacts.error ?? devices.error} />
      {artifacts.data?.length ? (
        <div className="connection-filters" role="search" aria-label="搜索文件">
          <div className="search-field">
            <Search size={14} aria-hidden="true" />
            <Input
              type="search"
              aria-label="搜索文件"
              value={search}
              placeholder="搜索文件名或文件 ID"
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        </div>
      ) : null}
      <Card className="panel">
        {artifacts.isPending ? <ListSkeleton /> : null}
        {(() => {
          const query = search.trim().toLocaleLowerCase();
          const filtered =
            artifacts.data?.filter((artifact) =>
              query ? `${artifact.name} ${artifact.id}`.toLocaleLowerCase().includes(query) : true,
            ) ?? [];
          if (!artifacts.data?.length) {
            return artifacts.isSuccess ? (
              <Empty
                icon={FolderOpen}
                title="还没有文件"
                action={
                  <Button variant="outline" onClick={() => open('upload')}>
                    上传文件
                  </Button>
                }
              />
            ) : null;
          }
          if (!filtered.length) {
            return (
              <Empty
                variant="filtered"
                icon={FolderOpen}
                title="没有匹配的文件"
                action={
                  <Button variant="outline" size="sm" onClick={() => setSearch('')}>
                    清除搜索
                  </Button>
                }
              />
            );
          }
          return filtered.map((artifact) => (
            <div className="row" key={artifact.id}>
              <div className="grow">
                <strong>{artifact.name}</strong>
                <small>
                  {formatBytes(artifact.size)} · {date(artifact.createdAt)}
                </small>
                <code className="break-all text-subtle-foreground">{artifact.id}</code>
              </div>
              <Button
                variant="ghost"
                size="sm"
                render={
                  <a href={`/api/v1/artifacts/${artifact.id}/content`} download={artifact.name} />
                }
              >
                下载
              </Button>
              <Action
                danger
                variant="ghost"
                confirmation={{
                  title: `删除文件「${artifact.name}」？`,
                  description: '将删除磁盘文件并撤销相关 Agent 对此文件的访问权限，此操作不可撤销。',
                  confirmLabel: '确认删除',
                }}
                action={async () => {
                  await api(`/artifacts/${artifact.id}`, { method: 'DELETE' });
                  toast.success(`已删除文件「${artifact.name}」`);
                }}
              >
                删除
              </Action>
            </div>
          ));
        })()}
      </Card>
      <Sheet
        open={Boolean(drawer)}
        onOpenChange={(next) => {
          if (!next) setDrawer(undefined);
        }}
      >
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{drawer === 'transfer' ? '设备间交接' : '上传文件'}</SheetTitle>
            <SheetDescription>
              {drawer === 'transfer'
                ? '本地目录名称需匹配 connector.json 中的 artifactRoots。'
                : '上传前在浏览器计算 SHA-256 并由平台校验。'}
            </SheetDescription>
          </SheetHeader>
          {drawer === 'upload' ? (
            <Form
              label="校验并上传"
              submit={async (data) => {
                const file = data.get('file');
                if (!(file instanceof File)) throw new Error('请选择文件');
                const sha256 = await sha256Hex(await file.arrayBuffer());
                setResult(
                  await api('/artifacts', {
                    method: 'POST',
                    body: file,
                    headers: {
                      'X-File-Name': encodeURIComponent(file.name),
                      'X-Content-SHA256': sha256,
                    },
                  }),
                );
                toast.success(`文件「${file.name}」已上传`);
              }}
            >
              <Field label="文件">
                <Input type="file" name="file" required />
              </Field>
            </Form>
          ) : null}
          {drawer === 'transfer' ? (
            <Form
              label="开始传输"
              submit={async (data) => {
                setResult(
                  await api('/artifacts/transfers', {
                    method: 'POST',
                    body: json({
                      deviceId: value(data, 'deviceId'),
                      direction,
                      artifactId: direction === 'receive' ? value(data, 'artifactId') : undefined,
                      root: value(data, 'root'),
                      path: value(data, 'path'),
                    }),
                  }),
                );
                toast.success('文件传输任务已提交');
              }}
            >
              <Field label="传输方向">
                <SelectControl value={direction} onValueChange={setDirection}>
                  <SelectItem value="receive">设备接收平台文件</SelectItem>
                  <SelectItem value="send">设备上传本地文件</SelectItem>
                </SelectControl>
              </Field>
              <Field label="目标设备">
                <SelectControl name="deviceId" required>
                  <SelectItem value="">选择设备</SelectItem>
                  {devices.data
                    ?.filter((d) => !d.revoked)
                    .map((d) => (
                      <SelectItem key={d.id} value={d.id}>
                        {d.name}
                      </SelectItem>
                    ))}
                </SelectControl>
              </Field>
              {direction === 'receive' ? (
                <Field label="文件">
                  <SelectControl name="artifactId" required>
                    <SelectItem value="">选择文件</SelectItem>
                    {artifacts.data?.map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        {a.name} · {a.id.slice(0, 8)}
                      </SelectItem>
                    ))}
                  </SelectControl>
                </Field>
              ) : null}
              <Field label="本地目录名称" hint="必须匹配 connector.json 中的 artifactRoots">
                <Input name="root" defaultValue="workspace" required />
              </Field>
              <Field label="目录内相对路径">
                <Input name="path" placeholder="output/result.png" required />
              </Field>
            </Form>
          ) : null}
          {result ? <Code value={result} /> : null}
        </SheetContent>
      </Sheet>
    </>
  );
}
