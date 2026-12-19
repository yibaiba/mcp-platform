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
                <Action action={() => api('/admin/platform-update?force=true', { method: 'POST' })}>
                  立即检查平台更新
                </Action>
                <Action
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
              <pre className="whitespace-pre-wrap break-words font-sans text-sm">
                {info.result.release.body || '此版本没有发布说明。'}
              </pre>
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
