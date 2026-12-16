import { PageHeader } from '../../components/shared/PageHeader.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { Card } from '../../components/ui/card.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { Input } from '../../components/ui/input.js';
import { Button } from '../../components/ui/button.js';
import { useState } from 'react';
import { BookOpen, Search, Upload } from 'lucide-react';
import { toast } from '../../components/shared/Toast.js';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '../../components/ui/sheet.js';

import { useQuery } from '@tanstack/react-query';
import { api, json, type Skill, type Profile, type Device } from '../../lib/api.js';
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
export default function SkillsPage() {
  const skills = useQuery({ queryKey: ['skills'], queryFn: () => api<Skill[]>('/skills') });
  const profiles = useQuery({ queryKey: ['profiles'], queryFn: () => api<Profile[]>('/profiles') });
  const devices = useQuery({ queryKey: ['devices'], queryFn: () => api<Device[]>('/devices') });
  const [selected, setSelected] = useState<Skill>();
  const [result, setResult] = useState<unknown>();
  const [drawer, setDrawer] = useState<'import' | 'install'>();
  const [search, setSearch] = useState('');
  const open = (next: 'import' | 'install', skill?: Skill) => {
    setResult(undefined);
    if (skill) setSelected(skill);
    setDrawer(next);
  };
  return (
    <>
      <PageHeader
        title="Agent"
        actions={
          <Button onClick={() => open('import')}>
            <Upload aria-hidden="true" />
            导入 Skill
          </Button>
        }
      />
      <Feedback error={skills.error ?? profiles.error ?? devices.error} />
      {skills.data?.length ? (
        <div className="connection-filters" role="search" aria-label="搜索 Skill">
          <div className="search-field">
            <Search size={14} aria-hidden="true" />
            <Input
              type="search"
              aria-label="搜索 Skill"
              value={search}
              placeholder="搜索 Skill 名称或摘要"
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        </div>
      ) : null}
      <Card className="panel">
        {skills.isPending ? <ListSkeleton /> : null}
        {(() => {
          const query = search.trim().toLocaleLowerCase();
          const filtered =
            skills.data?.filter((skill) =>
              query ? `${skill.name} ${skill.digest}`.toLocaleLowerCase().includes(query) : true,
            ) ?? [];
          if (!skills.data?.length) {
            return skills.isSuccess ? (
              <Empty
                icon={BookOpen}
                title="还没有 Skill"
                action={
                  <Button variant="outline" onClick={() => open('import')}>
                    导入 Skill
                  </Button>
                }
              >
                导入 ZIP 或 Git 固定版本，再安装到设备或通过 Skills over MCP 暴露给 Agent。
              </Empty>
            ) : null;
          }
          if (!filtered.length) {
            return (
              <Empty
                variant="filtered"
                icon={BookOpen}
                title="没有匹配的 Skill"
                action={
                  <Button variant="outline" size="sm" onClick={() => setSearch('')}>
                    清除搜索
                  </Button>
                }
              />
            );
          }
          return filtered.map((skill) => (
            <div className="row" key={skill.id}>
              <div className="grow">
                <strong>{skill.name}</strong>
                <small>
                  {skill.digest.slice(0, 12)} · {date(skill.createdAt)} ·{' '}
                  {skill.dependencies.length} 个依赖
                </small>
              </div>
              <Button
                variant="ghost"
                size="sm"
                render={<a href={`/api/v1/skills/${skill.id}/export`} download={`${skill.name}.zip`} />}
              >
                导出包
              </Button>
              <Button variant="outline" size="sm" onClick={() => open('install', skill)}>
                安装到设备
              </Button>
              <Action
                danger
                variant="ghost"
                confirmation={{
                  title: `删除 Skill「${skill.name}」？`,
                  description: '会同时从已引用该版本的 Agent 中解除授权，不影响已安装到本机的文件。',
                  confirmLabel: '确认删除',
                }}
                action={async () => {
                  await api(`/skills/${skill.id}`, { method: 'DELETE' });
                  toast.success(`已删除 Skill「${skill.name}」`);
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
            <SheetTitle>{drawer === 'install' ? '安装或回滚版本' : '导入 Skill'}</SheetTitle>
            <SheetDescription>
              {drawer === 'install'
                ? '本地文件被修改时保留原文件并报告冲突；安装后重新加载客户端。'
                : '导入不会执行包内脚本。'}
            </SheetDescription>
          </SheetHeader>
          {drawer === 'import' ? (
            <div className="grid gap-4">
              <Form
                label="导入 ZIP"
                submit={async (data) => {
                  const file = data.get('package');
                  if (!(file instanceof File)) throw new Error('请选择 ZIP 文件');
                  setResult(
                    await api('/skills/zip', {
                      method: 'POST',
                      body: file,
                      headers: { 'Content-Type': 'application/zip' },
                    }),
                  );
                }}
              >
                <Field label="ZIP 文件" hint="根目录包含 SKILL.md；导入不会执行脚本">
                  <Input name="package" type="file" accept=".zip" required />
                </Field>
              </Form>
              <Disclosure title="从 Git 固定版本导入">
                <Form
                  label="导入 Git 版本"
                  submit={async (data) =>
                    setResult(
                      await api('/skills/git', {
                        method: 'POST',
                        body: json({
                          url: value(data, 'url'),
                          revision: value(data, 'revision'),
                          path: value(data, 'path'),
                          dependencies: value(data, 'dependencies')
                            .split(',')
                            .map((v) => v.trim())
                            .filter(Boolean),
                        }),
                      }),
                    )
                  }
                >
                  <Field label="HTTPS 仓库地址">
                    <Input name="url" type="url" required />
                  </Field>
                  <Field label="Commit SHA（40 位）">
                    <Input name="revision" pattern="[a-f0-9]{40}" required />
                  </Field>
                  <Field label="Skill 子目录">
                    <Input name="path" placeholder="skills/example" />
                  </Field>
                  <Field label="MCP 工具依赖 ID（逗号分隔）">
                    <Input name="dependencies" />
                  </Field>
                </Form>
              </Disclosure>
            </div>
          ) : null}
          {drawer === 'install' ? (
            <div className="grid gap-4">
              <Form
                label="安装所选版本"
                submit={async (data) =>
                  setResult(
                    await api(`/skills/${value(data, 'versionId')}/install`, {
                      method: 'POST',
                      body: json({
                        profileId: value(data, 'profileId'),
                        deviceId: value(data, 'deviceId'),
                        target: value(data, 'target'),
                      }),
                    }),
                  )
                }
              >
                <Field label="版本">
                  <SelectControl
                    name="versionId"
                    required
                    value={selected?.id ?? ''}
                    onValueChange={(id) => setSelected(skills.data?.find((s) => s.id === id))}
                  >
                    <SelectItem value="">选择版本</SelectItem>
                    {skills.data?.map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        {s.name} · {s.digest.slice(0, 10)}
                      </SelectItem>
                    ))}
                  </SelectControl>
                </Field>
                <Field label="Agent">
                  <SelectControl name="profileId" required>
                    <SelectItem value="">选择配置</SelectItem>
                    {profiles.data?.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectControl>
                </Field>
                <Field label="安装设备">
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
                <Field
                  label="设备本地 Skill 根目录名称"
                  hint="在 connector.json 的 skillRoots 中配置，例如 claude-user"
                >
                  <Input name="target" defaultValue="claude-user" required />
                </Field>
              </Form>
            </div>
          ) : null}
          {result ? <Code value={result} /> : null}
        </SheetContent>
      </Sheet>
    </>
  );
}
