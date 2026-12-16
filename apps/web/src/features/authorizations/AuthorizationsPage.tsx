import { PageHeader } from '../../components/shared/PageHeader.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { Card } from '../../components/ui/card.js';
import { Input } from '../../components/ui/input.js';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, json, type Connection, type Profile } from '../../lib/api.js';
import {
  Action,
  date,
  Empty,
  Feedback,
  Field,
  Form,
  ListSkeleton,
  value,
} from '../../components/shared/Controls.js';
import { toast } from '../../components/shared/Toast.js';
import { ConnectionResult } from '../connections/ConnectionResult.js';
import { AuthorizationButton } from '../connections/AuthorizationButton.js';
export default function AuthorizationsPage() {
  const connections = useQuery({
    queryKey: ['connections'],
    queryFn: () => api<Connection[]>('/connections'),
  });
  const profiles = useQuery({
    queryKey: ['profiles'],
    queryFn: () => api<Profile[]>('/profiles'),
  });
  const grants = useQuery({
    queryKey: ['oauth-grants'],
    queryFn: () =>
      api<{ id: string; profileId: string; revoked: boolean; expiresAt: string }[]>(
        '/oauth/grants',
      ),
  });
  const [result, setResult] = useState<unknown>();
  const oauthConnections =
    connections.data?.filter(
      (c) =>
        c.source !== 'library' &&
        c.source !== 'openapi' &&
        c.source !== 'sftp' &&
        c.transport !== 'stdio' &&
        c.transport !== 'ssh-stdio' &&
        Boolean(c.url),
    ) ?? [];
  const profileNames = new Map(profiles.data?.map((profile) => [profile.id, profile.name]));
  return (
    <>
      <PageHeader title="连接" />
      <Feedback error={connections.error ?? grants.error ?? profiles.error} />
      <Card className="panel">
        <div className="panel-heading">
          <h2>上游 MCP 授权</h2>
        </div>
        {connections.isPending ? <ListSkeleton rows={2} /> : null}
        {oauthConnections.map((connection) => (
          <div className="connection-row" key={connection.id}>
            <h3>{connection.name}</h3>
            <small>
              {connection.adapter === 'pi'
                ? '由 Pi 适配器持有凭证'
                : connection.adapter === 'device'
                  ? '通过设备连接器代理上游 OAuth'
                  : '由平台官方 MCP SDK 持有凭证'}
            </small>
            <div className="row-actions">
              <Action
                invalidate={false}
                action={async () => setResult(await api(`/connections/${connection.id}/oauth`))}
              >
                查看授权状态
              </Action>
              <AuthorizationButton
                endpoint={`/connections/${connection.id}/oauth`}
                onResult={setResult}
              />
              <Action
                danger
                confirmation={{
                  title: `删除「${connection.name}」的平台凭证？`,
                  description: '需要重新授权后才能继续调用。',
                  confirmLabel: '删除',
                }}
                action={async () => {
                  setResult(
                    await api(`/connections/${connection.id}/oauth`, { method: 'DELETE' }),
                  );
                  toast.success(`已删除「${connection.name}」的平台凭证`);
                }}
              >
                删除平台凭证
              </Action>
            </div>
            <Disclosure title="手动完成授权（仅自动回调不可用时）">
              <Form
                label="提交完整回调地址"
                submit={async (data) => {
                  setResult(
                    await api(`/connections/${connection.id}/oauth/complete`, {
                      method: 'POST',
                      body: json({ redirectUrl: value(data, 'redirectUrl') }),
                    }),
                  );
                  toast.success(`已完成「${connection.name}」授权回调`);
                }}
              >
                <Field
                  label="完整回调 URL"
                  hint="包含 code 和 state；常规流程会自动接收回调，无需填写"
                >
                  <Input name="redirectUrl" type="url" required />
                </Field>
              </Form>
            </Disclosure>
          </div>
        ))}
        {connections.isSuccess && !oauthConnections.length ? (
          <Empty>
            {connections.data.length
              ? '当前没有需要上游 OAuth 授权的远程 HTTP 连接。'
              : '先添加一个连接。'}
          </Empty>
        ) : null}
      </Card>
      {result ? (
        <Card className="panel padded">
          <h2>授权响应</h2>
          <ConnectionResult result={result} />
        </Card>
      ) : null}
      <Card className="panel">
        <div className="panel-heading">
          <h2>Agent OAuth 授权</h2>
        </div>
        {grants.isPending ? <ListSkeleton rows={2} /> : null}
        {grants.data?.length ? (
          grants.data.map((grant) => (
            <div className="row" key={grant.id}>
              <div className="grow">
                <strong>{profileNames.get(grant.profileId) ?? 'Agent'}</strong>
                <small>
                  <code>{grant.profileId.slice(0, 8)}…</code> ·{' '}
                  {grant.revoked ? '已撤销' : `访问令牌过期时间：${date(grant.expiresAt)}`}
                </small>
              </div>
              {!grant.revoked ? (
                <Action
                  danger
                  confirmation={{
                    title: '撤销该 Agent 的访问？',
                    description: '使用此授权的外部 Agent 会立即失去访问。',
                    confirmLabel: '撤销',
                  }}
                  action={async () => {
                    await api(`/oauth/grants/${grant.id}`, { method: 'DELETE' });
                    toast.success('已撤销外部 Agent OAuth 授权');
                  }}
                >
                  撤销访问
                </Action>
              ) : null}
            </div>
          ))
        ) : grants.isSuccess ? (
          <Empty>尚无外部 Agent OAuth 授权。</Empty>
        ) : null}
      </Card>
    </>
  );
}
