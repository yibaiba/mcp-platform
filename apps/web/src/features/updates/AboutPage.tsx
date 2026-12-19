import type { ReactNode } from 'react';
import { PageHeader } from '../../components/shared/PageHeader.js';
import { useQuery } from '@tanstack/react-query';
import { safeHttpUrl } from '../../lib/url.js';
import { api, json } from '../../lib/api.js';
import { Action, Feedback, ListSkeleton } from '../../components/shared/Controls.js';
import { ClientDownloads } from '../devices/ClientDownloads.js';
import {
  SelfUpdatePanelBody,
  shortSchemaLabel,
  type VersionStatus,
} from './VersionBadge.js';

export type { VersionStatus };

function renderInlineMarkdown(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const pattern = /(\*\*[\s\S]+?\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) parts.push(text.slice(last, start));
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(<strong key={key++}>{renderInlineMarkdown(token.slice(2, -2))}</strong>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code key={key++} className="rounded bg-muted px-1 py-0.5 font-mono text-xs">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      const href = linkMatch ? safeHttpUrl(linkMatch[2]) : undefined;
      if (linkMatch && href) {
        parts.push(
          <a
            key={key++}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary hover:underline"
          >
            {linkMatch[1]}
          </a>,
        );
      } else {
        parts.push(linkMatch?.[1] ?? token);
      }
    }
    last = start + token.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function ReleaseNotesBody({ body }: { body?: string }) {
  if (!body?.trim()) {
    return <p className="text-sm text-muted-foreground">此版本没有发布说明。</p>;
  }
  const lines = body.replaceAll('\r\n', '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      i += 1;
      blocks.push(
        <pre
          key={key++}
          className="overflow-x-auto rounded-md border border-border bg-muted/50 p-3 font-mono text-xs leading-relaxed"
        >
          {codeLines.join('\n')}
        </pre>,
      );
      continue;
    }
    const heading = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (heading) {
      const level = heading[1]!.length;
      blocks.push(
        <div
          key={key++}
          className={level <= 2 ? 'pt-1 text-base font-semibold' : 'pt-1 text-sm font-semibold'}
        >
          {renderInlineMarkdown(heading[2]!)}
        </div>,
      );
      i += 1;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        const text = lines[i]!.replace(/^\s*[-*]\s+/, '');
        items.push(<li key={items.length}>{renderInlineMarkdown(text)}</li>);
        i += 1;
      }
      blocks.push(
        <ul key={key++} className="list-disc space-y-1 pl-5 text-sm leading-relaxed">
          {items}
        </ul>,
      );
      continue;
    }
    if (!line.trim()) {
      i += 1;
      continue;
    }
    blocks.push(
      <p key={key++} className="m-0 text-sm leading-relaxed">
        {renderInlineMarkdown(line)}
      </p>,
    );
    i += 1;
  }
  return <div className="space-y-2">{blocks}</div>;
}
const states: Record<string, string> = {
  no_release: '暂无稳定 Release',
  failed: '检查失败',
  rate_limited: 'GitHub 请求受到限流',
  available: '有新版本可用',
  up_to_date: '当前发行版本已是最新',
  development: '开发构建，不与发行版本判断先后',
};
export default function AboutPage() {
  const version = useQuery({
    queryKey: ['version'],
    queryFn: () => api<VersionStatus>('/version'),
  });
  const me = useQuery({ queryKey: ['me'], queryFn: () => api<{ role: string }>('/me') });
  const devices = useQuery({
    queryKey: ['devices'],
    queryFn: () => api<{ id: string; name: string; version: string | null }[]>('/devices'),
  });
  const info = version.data;
  return (
    <>
      <PageHeader title="关于与更新" />
      <Feedback error={version.error ?? me.error ?? devices.error} />
      {info ? (
        <section className="panel space-y-4 p-5 sm:p-6">
          <h2>
            {info.build.release ? info.build.version : `dev · ${info.build.commit.slice(0, 8)}`}
          </h2>
          <div className="update-summary" role="status">
            <strong>
              {info.stale
                ? '历史检查已过期'
                : info.result
                  ? (states[info.result.state] ?? info.result.state)
                  : '尚未检查更新'}
            </strong>
            {info.stale ? <p>网络配置已变化，请重新检查更新。</p> : null}
            <span>
              上次检查：
              {info.result?.checkedAt
                ? new Date(info.result.checkedAt).toLocaleString()
                : '尚无记录'}
            </span>
            <span>检查来源：GitHub Releases · yibaiba/mcp-platform</span>
            {info.schema ? (
              <span>
                数据库 Schema：{shortSchemaLabel(info.schema.current)}（{info.schema.appliedCount}/
                {info.schema.totalCount}
                {info.schema.schemaAhead
                  ? ' · 数据库领先于当前代码'
                  : info.schema.pendingCount > 0
                    ? ` · 待应用 ${info.schema.pendingCount} 项`
                    : ' · 已同步'}
                ）
              </span>
            ) : null}
          </div>
          <details className="technical-details">
            <summary>构建信息</summary>
            <p>
              提交：{info.build.commit}
              <br />
              构建时间：
              {info.build.builtAt ? new Date(info.build.builtAt).toLocaleString() : '尚未构建'}
              {info.schema ? (
                <>
                  <br />
                  当前数据库迁移：{info.schema.current ?? '未初始化'}（代码最新：
                  {info.schema.latestKnown ?? '无'}）
                </>
              ) : null}
            </p>
          </details>
          {info.result?.error ? <p role="alert">{info.result.error}</p> : null}
          {me.data?.role === 'admin' ? (
            <div className="space-y-4">
              <div className="flex flex-wrap gap-2">
                <Action
                  invalidate={[['version']]}
                  action={() =>
                    api('/admin/platform-update', {
                      method: 'PATCH',
                      body: json({ scheduled: !info.scheduled }),
                    })
                  }
                >
                  {info.scheduled ? '关闭每 24 小时检查' : '开启每 24 小时检查'}
                </Action>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/20 p-4">
                <SelfUpdatePanelBody info={info} />
              </div>
            </div>
          ) : (
            <p>管理员可以发起检查、配置定时检查或执行版本升级与回退。</p>
          )}
          <p className="text-sm text-muted-foreground">
            检查更新只读取 GitHub Releases；Docker 模式请在宿主机执行镜像升级命令，源码部署需显式开启 SELF_UPDATE_ENABLED=true 方可执行一键升级。
          </p>
          {info.result?.release ? (
            <article className="space-y-3">
              <h3>{info.result.release.tag_name}</h3>
              {info.result.previousStale ? <p>上次成功查询的发布说明，已过期。</p> : null}
              <p>
                {new Date(info.result.release.published_at).toLocaleString()}
                {safeHttpUrl(info.result.release.html_url) ? (
                  <>
                    {' '}·{' '}
                    <a
                      href={safeHttpUrl(info.result.release.html_url)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      查看 GitHub Release
                    </a>
                  </>
                ) : null}
              </p>
              <ReleaseNotesBody body={info.result.release.body} />
            </article>
          ) : null}
        </section>
      ) : version.isPending ? (
        <ListSkeleton rows={2} />
      ) : null}
      <section className="panel mt-4 space-y-4 p-5 sm:p-6">
        <h2>客户端下载</h2>
        <ClientDownloads />
      </section>
      <section className="panel mt-4 space-y-3 p-5 sm:p-6">
        <h2>设备连接器版本</h2>
        {devices.data?.length ? (
          devices.data.map((device) => (
            <p key={device.id}>
              {device.name} · {device.version ?? '尚未上报版本'}
            </p>
          ))
        ) : devices.isPending ? (
          <ListSkeleton rows={2} />
        ) : devices.isSuccess ? (
          <p>尚无设备版本记录。</p>
        ) : null}
      </section>
    </>
  );
}
